import { pathToFileURL } from 'node:url';

import { loadBatchBackendEnv } from '../bootstrap/env.js';
import { loadConfig } from '../config/env.js';
import {
  type AcousticAttempt,
  cancelAcousticAttempt,
  getAcousticAttempt,
  listOpenAcousticAttempts,
  releaseUnresolvedAcousticAttempt,
} from '../domain/acoustic-attempt-repository.js';
import { closePgPool } from '../infrastructure/db.js';

/**
 * Operator view of the acoustic attempt ledger. It changes the database only: the transcribe
 * worker asks Cloud Run to stop a cancelled execution and removes audio copies.
 */
const USAGE = `Usage: acoustic-attempts list
       acoustic-attempts cancel <attempt-id>
       acoustic-attempts release <attempt-id> --sender-is-stopped --no-execution-is-running`;

/**
 * The operator's statements: the worker process that sent this launch no longer exists, and the
 * execution list in Cloud Run was checked afterwards. The code can verify neither.
 */
const RELEASE_STATEMENTS = ['--no-execution-is-running', '--sender-is-stopped'];

export type AcousticToolCommand =
  | { action: 'list' }
  | { action: 'cancel' | 'release'; attemptId: string };

export function parseArgs(argv: string[]): AcousticToolCommand {
  const [action, attemptId, ...rest] = argv.filter((arg) => arg !== '--');
  if (action === 'list' && attemptId === undefined) return { action };
  if (attemptId && /^[0-9a-f]{40}$/.test(attemptId)) {
    if (action === 'cancel' && rest.length === 0) return { action, attemptId };
    if (action === 'release' && [...rest].sort().join() === RELEASE_STATEMENTS.join()) {
      return { action, attemptId };
    }
  }
  throw new Error(USAGE);
}

function describe(attempt: AcousticAttempt): string {
  return JSON.stringify({
    attemptId: attempt.id,
    runId: attempt.runId,
    attemptNumber: attempt.attemptNumber,
    job: attempt.target.job,
    dispatch: attempt.dispatch,
    dispatchReason: attempt.dispatchReason,
    dispatchedAt: attempt.dispatchedAt,
    launch: attempt.launch,
    execution: attempt.executionName,
    terminal: attempt.terminal,
    verdict: attempt.verdict,
    verdictReason: attempt.verdictReason,
    slotReleasedAt: attempt.slotReleasedAt,
    inputRemovedAt: attempt.inputRemovedAt,
  });
}

export async function runAcousticTool(command: AcousticToolCommand): Promise<string[]> {
  if (command.action === 'list') {
    const open = await listOpenAcousticAttempts(100);
    return open.map(({ attempt, runActive }) => `runActive=${runActive} ${describe(attempt)}`);
  }
  const before = await getAcousticAttempt(command.attemptId);
  if (!before) throw new Error('No such acoustic attempt.');
  if (command.action === 'release' && (before.dispatch !== 'authorized' || before.slotReleasedAt)) {
    throw new Error('Only a launch that still holds the GPU slot can be released.');
  }
  const after =
    command.action === 'cancel'
      ? await cancelAcousticAttempt(before.id, 'operator')
      : await releaseUnresolvedAcousticAttempt(before.id);
  if (command.action === 'release' && !after?.slotReleasedAt) {
    throw new Error(
      'Not released: a worker still owns the run, or its send started less than 30 minutes ago and has no recorded end.',
    );
  }
  return after ? [describe(after)] : [];
}

async function run(): Promise<void> {
  const command = parseArgs(process.argv.slice(2));
  loadBatchBackendEnv(import.meta.url, 'batch-backend-tool-acoustic-attempts');
  if (!loadConfig().pg.enabled) throw new Error('PG_ENABLED=true is required');
  for (const line of await runAcousticTool(command)) console.log(line);
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  void run()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(() => closePgPool());
}
