// TEMPORARY (ESL-166): used only by .github/workflows/esl-166-unit-bench.yml. Never merge.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const SCRIPT = 'test:unit:prebuilt';
const FRONTEND = 'packages/batch-frontend';
const outDir = path.resolve('tmp/esl-166-bench');
const capped = ['-r', '--no-sort', '--stream', '--workspace-concurrency=2'];
const all = ['--filter', './packages/*'];

// `cap` is asserted against observed overlap. The baseline is a copy of the ci.yml command, so its
// overlap is only reported.
const ARMS = {
  baseline: {
    flags: ['-r', '--parallel', '--workspace-concurrency=2', ...all],
    workers: 1,
    owns: () => true,
  },
  capped: { flags: [...capped, ...all], workers: 1, cap: 2, owns: () => true },
  frontend_w2: frontendArm(2),
  frontend_w3: frontendArm(3),
  rest: {
    flags: [...capped, ...all, '--filter', '!@esl-pipeline/batch-frontend'],
    workers: 2,
    cap: 2,
    owns: (dir) => dir !== FRONTEND,
  },
};

function frontendArm(workers) {
  return {
    flags: ['-r', '--stream', '--filter', '@esl-pipeline/batch-frontend'],
    workers,
    cap: 1,
    owns: (dir) => dir === FRONTEND,
  };
}

// Packages that declare unit tests must also declare the prebuilt script; --if-present hides gaps.
function expectedPackages(owns) {
  const dirs = [];
  for (const name of readdirSync('packages').sort()) {
    const manifest = path.join('packages', name, 'package.json');
    if (!existsSync(manifest)) continue;
    const scripts = JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {};
    if (scripts['test:unit'] && !scripts[SCRIPT]) throw new Error(`${name} has no ${SCRIPT}`);
    if (scripts[SCRIPT]) dirs.push(`packages/${name}`);
  }
  return dirs.filter(owns);
}

export function peakOverlap(intervals) {
  const events = intervals.flatMap(({ start, end }) => [
    [start, 1],
    [end, -1],
  ]);
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0;
  let peak = 0;
  for (const [, delta] of events) {
    active += delta;
    peak = Math.max(peak, active);
  }
  return peak;
}

export function createLogParser(onlyPackage) {
  const packages = new Map();
  return {
    packages,
    push(rawLine, at) {
      const line = stripVTControlCharacters(rawLine);
      const prefixed = /^(packages\/[\w-]+) test:unit:prebuilt[:$](.*)$/u.exec(line);
      const dir = prefixed?.[1] ?? onlyPackage;
      if (!dir) return;
      const text = prefixed?.[2] ?? line;
      const entry = packages.get(dir) ?? { start: at, end: at };
      entry.end = at;
      const summary = /^\s*(Test Files|Tests)\s+(.*)\((\d+)\)\s*$/u.exec(text);
      if (summary) {
        entry[summary[1] === 'Tests' ? 'tests' : 'files'] = {
          total: Number(summary[3]),
          passed: Number(/(\d+) passed/u.exec(summary[2])?.[1] ?? 0),
        };
      }
      packages.set(dir, entry);
    },
  };
}

// Forked Vitest workers: a node child of a package's top-level node process, by /proc.
function sampleForks(samples) {
  const packagesRoot = path.resolve('packages');
  const processes = new Map();
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/u.test(pid)) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (path.dirname(cwd) !== packagesRoot) continue;
      if (path.basename(readlinkSync(`/proc/${pid}/exe`)) !== 'node') continue;
      processes.set(pid, { cwd, ppid: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] });
    } catch {
      // Exited between readdir and read, or owned by another user.
    }
  }
  const counts = new Map();
  for (const { cwd, ppid } of processes.values()) {
    const parent = processes.get(ppid);
    if (parent?.cwd !== cwd || processes.has(parent.ppid)) continue;
    const dir = `packages/${path.basename(cwd)}`;
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  for (const [dir, count] of counts) samples.set(dir, [...(samples.get(dir) ?? []), count]);
}

function forkStats(values) {
  if (!values) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) };
}

const seconds = (ms) => Math.round(ms / 100) / 10;

async function runArm(name) {
  const arm = ARMS[name];
  if (!arm) throw new Error(`unknown arm: ${name}`);
  const expected = expectedPackages(arm.owns);
  mkdirSync(outDir, { recursive: true });
  const timeFile = path.join(outDir, 'time.txt');
  const args = [...arm.flags, '--if-present', 'run', SCRIPT, `--maxWorkers=${arm.workers}`];
  console.log(`[bench] pnpm ${args.join(' ')}`);

  const parser = createLogParser(expected.length === 1 ? expected[0] : null);
  const log = createWriteStream(path.join(outDir, 'output.log'));
  const forks = new Map();
  const started = Date.now();
  const child = spawn('/usr/bin/time', ['-v', '-o', timeFile, 'pnpm', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onLine = (line) => {
    const at = Date.now() - started;
    parser.push(line, at);
    log.write(`${at}\t${line}\n`);
    console.log(line);
  };
  createInterface({ input: child.stdout }).on('line', onLine);
  createInterface({ input: child.stderr }).on('line', onLine);
  const sampler = setInterval(() => sampleForks(forks), 1000);
  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
  const finished = Date.now();
  clearInterval(sampler);
  log.end();

  const seen = [...parser.packages.entries()];
  // 250 ms tolerance: one package's last line may trail the next package's first line.
  const peakPackages = peakOverlap(
    seen.map(([, { start, end }]) => ({ start, end: Math.max(start, end - 250) })),
  );
  const problems = [];
  if (exitCode !== 0) problems.push(`tests exited ${exitCode}`);
  for (const dir of expected) {
    const entry = parser.packages.get(dir);
    if (!entry?.files?.total || !entry?.tests?.total) problems.push(`${dir}: no test summary`);
  }
  for (const [dir] of seen) if (!expected.includes(dir)) problems.push(`${dir}: unexpected`);
  if (arm.cap && peakPackages > arm.cap) {
    problems.push(`cap ${arm.cap} not honored: ${peakPackages} packages overlapped`);
  }

  const usage = existsSync(timeFile) ? readFileSync(timeFile, 'utf8') : '';
  const jobStart = Number(process.env.BENCH_JOB_START);
  const result = {
    arm: name,
    tree: execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim(),
    pnpm: execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim(),
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cores: os.cpus().length,
    cpuPercent: Number(/Percent of CPU this job got: (\d+)%/u.exec(usage)?.[1] ?? 0),
    testSeconds: seconds(finished - started),
    jobSeconds: jobStart ? seconds(finished - jobStart) : null,
    maxWorkers: arm.workers,
    peakPackages,
    problems,
    packages: Object.fromEntries(
      seen.map(([dir, { start, end, files, tests }]) => [
        dir,
        { start: seconds(start), end: seconds(end), files, tests, forks: forkStats(forks.get(dir)) },
      ]),
    ),
  };
  writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${JSON.stringify(result)}\n`);
  }
  for (const problem of problems) console.error(`[bench] ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
}

export function compareResults(raw) {
  const results = {};
  const problems = [];
  for (const name of Object.keys(ARMS)) {
    if (!raw[name]) {
      problems.push(`${name}: no result`);
      continue;
    }
    results[name] = JSON.parse(raw[name]);
    problems.push(...results[name].problems.map((problem) => `${name}: ${problem}`));
  }
  const baseline = results.baseline;
  const counts = ({ files, tests } = {}) => JSON.stringify([files, tests]);
  for (const [name, result] of Object.entries(results)) {
    if (!baseline || name === 'baseline') continue;
    if (result.tree !== baseline.tree) problems.push(`${name}: different source tree`);
    for (const dir of Object.keys(baseline.packages).filter(ARMS[name].owns)) {
      if (counts(result.packages[dir]) !== counts(baseline.packages[dir])) {
        problems.push(`${name}: ${dir} test counts differ from baseline`);
      }
    }
  }

  const forks = (result, dir) => {
    const stats = result.packages[dir]?.forks;
    return stats ? `${stats.median} (max ${stats.max})` : '-';
  };
  const rows = Object.values(results).map((result) => {
    const entries = Object.values(result.packages);
    const total = (key) => entries.reduce((sum, entry) => sum + (entry[key]?.total ?? 0), 0);
    return [
      result.arm,
      result.testSeconds,
      result.jobSeconds,
      result.peakPackages,
      result.maxWorkers,
      forks(result, FRONTEND),
      forks(result, 'packages/batch-backend'),
      `${result.cpuPercent}%`,
      `${entries.length} / ${total('files')} / ${total('tests')}`,
      `${result.cpu} x${result.cores}`,
    ];
  });
  const header = [
    'arm',
    'tests, s',
    'job to end of tests, s',
    'peak packages',
    '--maxWorkers',
    'frontend forks, median',
    'backend forks, median',
    'CPU',
    'packages / files / tests',
    'runner',
  ];
  const table = [header, header.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`);
  const split = ['frontend_w2', 'frontend_w3']
    .filter((name) => results[name] && results.rest)
    .map((name) => {
      const slower = Math.max(results[name].jobSeconds, results.rest.jobSeconds);
      return `- ${name} + rest: slower job reaches end of tests at ${slower}s`;
    });
  const verdict = problems.length > 0 ? problems.map((problem) => `- ${problem}`) : ['- none'];
  const markdown = [...table, '', ...split, '', '**Problems**', '', ...verdict, ''].join('\n');
  return { markdown, problems };
}

// Settles the flag semantics with real binaries: how many of 4 packages overlap at a cap of 2?
function runProbe() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'esl-166-probe-'));
  const events = path.join(root, 'events.txt');
  writeFileSync(path.join(root, 'package.json'), '{"name":"probe-root","private":true}\n');
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
  writeFileSync(
    path.join(root, 'probe.cjs'),
    `const { appendFileSync } = require('node:fs');
const mark = (kind) => appendFileSync(process.env.PROBE_EVENTS, kind + ' ' + Date.now() + '\\n');
mark('start');
setTimeout(() => mark('end'), 1500);
`,
  );
  for (const name of ['p1', 'p2', 'p3', 'p4']) {
    mkdirSync(path.join(root, 'packages', name), { recursive: true });
    writeFileSync(
      path.join(root, 'packages', name, 'package.json'),
      JSON.stringify({ name, private: true, scripts: { probe: 'node ../../probe.cjs' } }),
    );
  }

  const current = ['pnpm'];
  const previous = ['npx', '--yes', 'pnpm@11.28.12'];
  const parallel = ['-r', '--parallel', '--workspace-concurrency=2'];
  const env = { ...process.env, PROBE_EVENTS: events, pnpm_config_verify_deps_before_run: 'false' };
  const lines = ['| pnpm | flags | peak of 4 packages |', '| --- | --- | --- |'];
  for (const [command, flags] of [
    [current, parallel],
    [current, capped],
    [previous, parallel],
  ]) {
    const [bin, ...prefix] = command;
    const run = (args) =>
      spawnSync(bin, [...prefix, ...args], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
    const version = run(['--version']).stdout?.trim();
    rmSync(events, { force: true });
    const result = run([...flags, ...all, 'run', 'probe']);
    const marks = existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : [];
    const times = (kind) =>
      marks.filter((mark) => mark.startsWith(kind)).map((mark) => Number(mark.split(' ')[1]));
    const [starts, ends] = [times('start'), times('end')];
    const complete = result.status === 0 && starts.length === 4 && ends.length === 4;
    if (!complete) {
      console.error(`${result.stdout}\n${result.stderr}`);
      process.exitCode = 1;
    }
    // Pairing does not affect the peak: only the ordered start/end events matter.
    const peak = complete ? peakOverlap(starts.map((start, i) => ({ start, end: ends[i] }))) : '?';
    lines.push(`| ${version} | \`${flags.join(' ')}\` | ${complete ? peak : 'probe failed'} |`);
  }
  rmSync(root, { recursive: true, force: true });
  report(`${lines.join('\n')}\n`);
}

function report(markdown) {
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, name] = process.argv.slice(2);
  if (mode === 'run') await runArm(name);
  else if (mode === 'probe') runProbe();
  else if (mode === 'compare') {
    const { markdown, problems } = compareResults(JSON.parse(process.env.BENCH_RESULTS));
    report(markdown);
    if (problems.length > 0) process.exitCode = 1;
  } else throw new Error('usage: esl-166-unit-bench.mjs run <arm> | probe | compare');
}
