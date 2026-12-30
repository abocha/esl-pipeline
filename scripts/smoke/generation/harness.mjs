// Synthetic assignment-generation stack for browser acceptance. See README.md beside this file.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { root, smokeEnv } from '../product-smoke.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(root, 'tmp/generation-smoke');
const file = (name) => path.join(dir, name);
const ports = { web: 15176, api: 18176, pg: 55476, redis: 56476 };
const api = `http://127.0.0.1:${ports.api}`;
const web = `http://127.0.0.1:${ports.web}`;
const backend = ['--filter', '@esl-pipeline/batch-backend'];
const kinds = ['success', 'invalid', 'rate', 'server', 'rejected'];
const faults = ['none', 'offline', 'draft', 'link'];
const windows = process.platform === 'win32';

const env = {
  ...smokeEnv(process.env, undefined, 'synthetic-key-never-sent'),
  PG_PORT: String(ports.pg),
  PG_DATABASE: 'esl_generation_smoke',
  REDIS_PORT: String(ports.redis),
  BATCH_BACKEND_HTTP_PORT: String(ports.api),
  BATCH_BACKEND_URL: api,
  GEN_OPENAI_DAILY_REQUEST_BUDGET: '100',
  FILESYSTEM_UPLOAD_DIR: file('uploads'),
  GENERATION_SMOKE_DIR: dir,
};

function pgTool(name) {
  const bin = process.env['PG_BIN'] ?? (windows ? 'C:/Program Files/PostgreSQL/18/bin' : '');
  return bin ? path.join(bin, name) : name;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${path.basename(command)} failed (${result.status}): ${result.stderr ?? ''}`);
  return result.stdout;
}

// biome-ignore lint/suspicious/noUndeclaredEnvVars: pnpm sets this for the script it runs.
const pnpmPath = process.env['npm_execpath'];
// It is a script or, in newer releases, a native executable.
const [pnpmCommand, pnpmPrefix] = /\.[cm]?js$/u.test(pnpmPath ?? '')
  ? [process.execPath, [pnpmPath]]
  : [pnpmPath, []];
const pnpm = (args) => run(pnpmCommand, [...pnpmPrefix, ...args]);
const psql = (sql, database = env.PG_DATABASE) =>
  run(pgTool('psql'), [
    ...['-h', '127.0.0.1', '-p', String(ports.pg), '-U', 'esl', '-d', database],
    ...['-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql],
  ]).trim();

async function portFree(port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`Port ${port} is occupied. Nothing was started.`)));
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}

async function until(check, label) {
  for (let attempt = 0; attempt < 90; attempt++) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${label} did not start. See the logs in ${dir}.`);
}

function service(name, command, args, extra = {}) {
  const log = openSync(file(`${name}.log`), 'a');
  return spawn(command, args, {
    cwd: root,
    env: { ...env, ...extra },
    stdio: ['ignore', log, log],
    windowsHide: true,
    detached: !windows,
  });
}

let token;
async function call(method, route, body, expected = 200) {
  const response = await fetch(`${api}${route}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body && JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status !== expected)
    throw new Error(`${method} ${route}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** A synthetic tutor, learner, transcript and confirmed context: ready for the Create step. */
async function seed() {
  const email = 'generation-smoke@example.test';
  const password = randomBytes(12).toString('base64url');
  const invite = pnpm([
    ...backend,
    ...['exec', 'tsx', '--tsconfig', 'tsconfig.json', 'src/tools/alpha-invites.ts', 'create'],
    ...['--email', email, '--app-url', web],
  ]);
  const inviteToken = invite.match(/^Token: (\S+)$/mu)?.[1];
  await call('POST', '/auth/register', { email, password, inviteToken }, 201);
  psql(`UPDATE users SET role='admin' WHERE email='${email}'`);
  const login = await call('POST', '/auth/login', { email, password });
  token = login.accessToken ?? login.token ?? login.tokens?.accessToken;
  const student = await call(
    'POST',
    '/students',
    { student: 'Eval Persona One', starterProfile: { overallLevel: 'B1' } },
    201,
  );
  let session = await call('POST', '/assignment-sessions/confirm-student', {
    studentId: student.id,
    requestId: randomUUID(),
  });
  const source = await call(
    'POST',
    '/recordings/transcript-source',
    {
      studentId: student.id,
      text: 'Teacher: Tell me about the product.\nLearner: First we open it, then we show the demo.',
    },
    201,
  );
  const { recordingId, transcriptId } = source;
  const at = `/assignment-sessions/${session.id}`;
  ({ session } = await call('POST', `${at}/source-attachment`, {
    expectedRevision: session.revision,
    recordingId,
    transcriptId,
  }));
  ({ session } = await call('POST', `${at}/confirm`, {
    step: 'source',
    expectedRevision: session.revision,
    lessonId: null,
    recordingId,
    transcriptId,
    transcriptWorkingVersion: 1,
  }));
  const [revisionId, revisionHash] = psql(
    `SELECT id, content_hash FROM student_profile_revisions WHERE student_id='${student.id}' AND status='active'`,
  ).split('|');
  ({ session } = await call('POST', `${at}/confirm`, {
    step: 'context',
    expectedRevision: session.revision,
    teacherNotes: 'Practise a clear product demo.',
    profileRevisionId: revisionId || null,
    profileRevisionHash: revisionHash || null,
    continueWithoutAnalysis: true,
  }));
  return { email, password, session };
}

async function start() {
  if (!pnpmPath) throw new Error('Run this through: pnpm smoke:generation start');
  for (const port of Object.values(ports)) await portFree(port);
  mkdirSync(dir, { recursive: true });
  rmSync(file('stop'), { force: true });
  writeFileSync(file('fault'), 'none');
  const fresh = !existsSync(file('account.json'));
  const children = [];
  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    for (const child of children.reverse()) {
      if (child.exitCode !== null || !child.pid) continue;
      if (windows)
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
      else process.kill(-child.pid, 'SIGTERM');
    }
    redis('redis-cli', ['-p', String(ports.redis), 'shutdown', 'nosave']);
    spawnSync(pgTool('pg_ctl'), ['-D', file('pg'), '-m', 'fast', '-w', 'stop'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    rmSync(file('stop'), { force: true });
    rmSync(file('running'), { force: true });
    console.log('Generation smoke stopped. State is kept; use "reset" to delete it.');
    process.exit(code);
  };
  const timer = setInterval(() => existsSync(file('stop')) && void stop(), 300);
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  writeFileSync(file('running'), String(process.pid));
  try {
    if (fresh) {
      for (const name of ['pg', 'uploads', 'calls.log'])
        rmSync(file(name), { recursive: true, force: true });
      writeFileSync(file('calls.log'), '');
      writeFileSync(file('mode'), 'success:8000');
      run(pgTool('initdb'), [
        ...['-D', file('pg'), '-U', 'esl', '--auth=trust', '-E', 'UTF8', '--locale=C'],
      ]);
    }
    run(
      pgTool('pg_ctl'),
      [
        ...['-D', file('pg'), '-l', file('pg.log'), '-w'],
        ...['-o', `-p ${ports.pg} -c listen_addresses=127.0.0.1`, 'start'],
      ],
      { stdio: 'ignore' },
    );
    children.push(
      redisServer(['--port', String(ports.redis), '--bind', '127.0.0.1', '--save', '']),
    );
    if (fresh) {
      psql(`CREATE DATABASE ${env.PG_DATABASE}`, 'postgres');
      run(pgTool('psql'), [
        ...['-h', '127.0.0.1', '-p', String(ports.pg), '-U', 'esl', '-d', env.PG_DATABASE],
        ...['-v', 'ON_ERROR_STOP=1', '-q', '-f', 'packages/batch-backend/schema.sql'],
      ]);
      pnpm([
        ...['--filter', '@esl-pipeline/batch-backend^...'],
        ...['--filter', '@esl-pipeline/batch-frontend^...', 'build'],
      ]);
      pnpm([
        ...backend,
        ...['exec', 'tsx', '--tsconfig', 'tsconfig.json'],
        ...[
          '../../scripts/smoke/generation/fixture.ts',
          '../../tmp/generation-smoke/assignment.json',
        ],
      ]);
    }
    pnpm([...backend, 'db:migrate']);
    pnpm([...backend, 'prompt-assets:bootstrap']);
    children.push(
      service('api', pnpmCommand, [...pnpmPrefix, ...backend, 'dev:api'], {
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(here, 'provider-stub.mjs')).href}`,
      }),
      service('web', pnpmCommand, [
        ...pnpmPrefix,
        ...['--filter', '@esl-pipeline/batch-frontend', 'dev'],
        ...['--host', '127.0.0.1', '--port', String(ports.web), '--strictPort'],
      ]),
    );
    await until(async () => (await fetch(`${api}/health`)).ok, 'API');
    await until(async () => (await fetch(web)).ok, 'Frontend');
    if (fresh) {
      const { email, password, session } = await seed();
      writeFileSync(
        file('account.json'),
        JSON.stringify({ email, password, url: `${web}/?sessionId=${session.id}` }, null, 2),
      );
    }
    console.log(`READY (synthetic only)\n${readFileSync(file('account.json'), 'utf8')}`);
  } catch (error) {
    console.error(error.message);
    await stop(1);
  }
}

/** Use a local Redis when there is one; on Windows fall back to the default WSL distribution. */
function redis(tool, args, start = false) {
  const native = spawnSync(tool, ['--version'], { windowsHide: true }).status === 0;
  const [command, all] = native ? [tool, args] : ['wsl.exe', ['--', tool, ...args]];
  return start
    ? service('redis', command, all)
    : spawnSync(command, all, { stdio: 'ignore', windowsHide: true });
}
const redisServer = (args) => redis('redis-server', args, true);

const [command, value] = process.argv.slice(2);
if (command === 'start') await start();
else if (command === 'stop') {
  if (existsSync(file('running'))) writeFileSync(file('stop'), '');
  for (let i = 0; i < 100 && existsSync(file('running')); i++)
    await new Promise((resolve) => setTimeout(resolve, 300));
  console.log(existsSync(file('running')) ? 'Still running.' : 'Stopped.');
} else if (command === 'reset') {
  if (existsSync(file('running'))) throw new Error('Run "stop" first.');
  rmSync(dir, { recursive: true, force: true });
  console.log(`Removed ${dir}`);
} else if (command === 'mode') {
  if (!kinds.includes(value?.split(':')[0]))
    throw new Error(`Use ${kinds.join('|')}, optionally with a delay: invalid:3000`);
  writeFileSync(file('mode'), value);
} else if (command === 'fault') {
  if (!faults.includes(value)) throw new Error(`Use ${faults.join('|')}`);
  writeFileSync(file('fault'), value);
} else if (command === 'calls') process.stdout.write(readFileSync(file('calls.log'), 'utf8'));
else throw new Error('Use start|stop|reset|mode <kind[:ms]>|fault <name>|calls');
