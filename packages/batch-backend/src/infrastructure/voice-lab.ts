import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { z } from 'zod';

import type { TranscriptionStorage } from './transcription-storage.js';

// Auto's normal entrypoint also writes an HTML report. Call only its in-memory
// API. Audio stays on the worker, with no transcript or credentials in Python.
const bridge = String.raw`import contextlib, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]) / "Auto"))
from prepare import analyze, local
from policy import plan
with contextlib.redirect_stdout(sys.stderr):
    run = analyze(local(Path(sys.argv[2])))
    result = plan(run)
    result["unknown"] = [[a,b] for a,b,k in run["rows"] if k=="?"]
print(json.dumps(result, allow_nan=False))
`;

const seconds = z.number().finite().nonnegative();
const schema = z.object({
  schema: z.literal('auto-dialogue-v1'),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.literal('ok'),
  duration: seconds.positive(),
  unknown: z.array(z.tuple([seconds, seconds])).optional(),
  speech: z.array(z.tuple([seconds, seconds, z.string().regex(/^V[1-9]\d*$/)])),
  exclusions: z.array(
    z.object({
      start: seconds,
      end: seconds,
      reason: z.enum(['extra', 'uncertain']),
    }),
  ),
});
export type VoicePlan = z.infer<typeof schema>;

export function parseVoicePlan(value: unknown, sha256: string): VoicePlan {
  const parsed = schema.safeParse(value);
  if (!parsed.success || parsed.data.sha256 !== sha256)
    throw new Error('No matching local dialogue.');
  const plan = parsed.data;
  if (new Set(plan.speech.map((row) => row[2])).size !== 2)
    throw new Error('Ambiguous local dialogue.');
  // Both timelines must be ordered and mutually disjoint. In particular,
  // never give a word permission to cross an explicit veto.
  let last = 0;
  for (const [a, b] of plan.unknown ?? []) {
    if (a < last || a >= b || b > plan.duration + 0.0005)
      throw new Error('Invalid unknown voice intervals.');
    last = b;
  }
  last = 0;
  for (const { start, end } of plan.exclusions) {
    if (start < last || start >= end || end > plan.duration)
      throw new Error('Invalid local exclusions.');
    last = end;
  }
  last = 0;
  let index = 0;
  for (const [a, b] of plan.speech) {
    while (index < plan.exclusions.length && plan.exclusions[index]!.end <= a) index++;
    if (
      a < last ||
      a >= b ||
      b > plan.duration ||
      (plan.exclusions[index]?.start ?? Infinity) < b
    ) {
      throw new Error('Invalid local speech intervals.');
    }
    last = b;
  }
  return plan;
}

export async function analyzeLocalVoices(args: {
  directory: string;
  storage: TranscriptionStorage;
  uri: string;
  sha256: string;
  signal: AbortSignal;
}): Promise<VoicePlan> {
  const { directory, storage, uri, signal } = args;
  if (!isAbsolute(directory) || directory.startsWith('\\\\'))
    throw new Error('Expected a local lab directory.');
  const python = join(
    directory,
    '.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  );
  const analyze = async (file: string) => {
    const { stdout } = await promisify(execFile)(
      python,
      ['-I', '-B', '-X', 'utf8', '-c', bridge, directory, file],
      {
        cwd: directory,
        windowsHide: true,
        signal,
        timeout: 15 * 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
        },
      },
    );
    return parseVoicePlan(JSON.parse(stdout), args.sha256);
  };
  if (uri.startsWith('local://') && storage.getProviderSubmissionSource) {
    const source = await storage.getProviderSubmissionSource(uri);
    if (source.kind !== 'file') throw new Error('Expected local audio.');
    return analyze(source.path);
  }
  // The lab decodes twice. Stream remote immutable audio to a private scratch
  // file rather than handing Python an object URL or buffering the whole file.
  const scratch = await mkdtemp(join(tmpdir(), 'esl-voices-'));
  try {
    const file = join(scratch, 'audio');
    await pipeline(
      await storage.getStream(uri, signal),
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    return await analyze(file);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
