import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

const dockerfiles = new Map([
  ['backend', read('packages/batch-backend/Dockerfile')],
  ['frontend', read('packages/batch-frontend/Dockerfile')],
  ['bot', read('packages/telegram-ops-bot/Dockerfile')],
]);
const workspace = read('pnpm-workspace.yaml');
const backendPackage = JSON.parse(read('packages/batch-backend/package.json'));
const compose = read('docker-compose.prod.yml').replaceAll('\r\n', '\n');
const orchestratorPackage = JSON.parse(read('packages/orchestrator/package.json'));
const nodeVersion = read('.nvmrc').trim();

const composeService = (serviceName) => {
  const heading = `\n  ${serviceName}:\n`;
  const start = compose.indexOf(heading);
  assert.notEqual(start, -1, `${serviceName}: service exists`);
  const bodyStart = start + heading.length;
  const nextService = /\n  \S[^\n]*:\n/u.exec(compose.slice(bodyStart));
  const end = nextService ? bodyStart + nextService.index : undefined;
  return compose.slice(start, end);
};

test('host credentials never enter the Docker build context', () => {
  const ignored = read('.dockerignore').split(/\r?\n/u);
  for (const entry of ['.env', '.env.*', '.secrets', '.secrets-acoustic']) {
    assert.ok(ignored.includes(entry), entry);
  }
  // A later exception could bring an ignored path back.
  assert.deepEqual(
    ignored.filter((line) => line.startsWith('!')),
    [],
  );
});

test('production application Node stages share the pinned Debian 13 slim base', () => {
  const nodeBase = /^FROM (node:([\d.]+)-trixie-slim@sha256:[\da-f]{64}) AS build$/mu;
  const sharedBase = nodeBase.exec(dockerfiles.get('backend'))?.[1];
  assert.ok(sharedBase);
  for (const [name, dockerfile] of dockerfiles) {
    const build = nodeBase.exec(dockerfile);
    assert.equal(build?.[1], sharedBase, name);
    assert.equal(build?.[2], nodeVersion, name);
    assert.doesNotMatch(dockerfile, /FROM node:[^\n]*alpine/u, name);
    assert.doesNotMatch(dockerfile, /corepack prepare|pnpm@10/u, name);
    assert.match(dockerfile, /corepack enable/u, name);
  }

  for (const name of ['backend', 'bot']) {
    assert.ok(
      dockerfiles.get(name).split(/\r?\n/u).includes(`FROM ${sharedBase} AS runtime`),
      name,
    );
  }
});

test('production builders fetch from the lockfile before copying package sources', () => {
  for (const [name, dockerfile] of dockerfiles) {
    const fetchIndex = dockerfile.indexOf('pnpm fetch --frozen-lockfile');
    const packageCopyIndex = dockerfile.indexOf('COPY packages ./packages');
    assert.notEqual(fetchIndex, -1, `${name}: fetch`);
    assert.notEqual(packageCopyIndex, -1, `${name}: package copy`);
    assert.ok(fetchIndex < packageCopyIndex, `${name}: fetch precedes package source copy`);
    if (name === 'backend') {
      assert.doesNotMatch(
        dockerfile,
        /--mount=type=cache,id=pnpm-store,target=\/app\/\.pnpm-store\/v11/u,
        name,
      );
    } else {
      assert.match(
        dockerfile,
        /--mount=type=cache,id=pnpm-store,target=\/app\/\.pnpm-store\/v11/u,
        name,
      );
    }
    assert.match(dockerfile, /install --offline --frozen-lockfile/u, name);
  }
});

test('runtime-specific system dependencies remain explicit', () => {
  const backend = dockerfiles.get('backend');
  const bot = dockerfiles.get('bot');
  assert.match(backend, /apt-get install -y --no-install-recommends/u);
  for (const dependency of ['ca-certificates', 'curl', 'ffmpeg']) {
    assert.match(backend, new RegExp(`\\b${dependency}\\b`, 'u'));
  }
  assert.match(bot, /ca-certificates/u);
  assert.doesNotMatch(backend, /\bapk add\b/u);
  assert.doesNotMatch(bot, /\bapk add\b/u);
});

test('workspace deployment uses injected packages synchronized after build', () => {
  assert.match(workspace, /^injectWorkspacePackages: true$/mu);
  assert.match(workspace, /^syncInjectedDepsAfterScripts:\r?\n  - build$/mu);
});

test('production deploys use dedicated lockfiles instead of legacy mode', () => {
  for (const name of ['backend', 'bot']) {
    const dockerfile = dockerfiles.get(name);
    assert.match(dockerfile, /deploy --prod \/app\/deployed/u, name);
    assert.doesNotMatch(dockerfile, /deploy --legacy/u, name);
  }
});

test('backend offline deploy uses layer-persisted fetched artifacts', () => {
  const backend = dockerfiles.get('backend');
  assert.match(backend, /RUN pnpm fetch --frozen-lockfile/u);
  assert.match(backend, /^RUN --network=none find /mu);
  assert.match(backend, /install --offline --frozen-lockfile/u);
  assert.match(
    backend,
    /pnpm --store-dir=\/app\/\.pnpm-store\/v11 --offline --trust-lockfile --frozen-lockfile --filter [^\n]+ deploy --prod \/app\/deployed/u,
  );
  assert.doesNotMatch(backend, /--mount=type=cache,id=pnpm-store,target=\/app\/\.pnpm-store\/v11/u);
});

test('bot portable deployment reuses its cached store without persisting it', () => {
  const bot = dockerfiles.get('bot');
  assert.match(
    bot,
    /RUN --network=none --mount=type=cache,id=pnpm-store,target=\/app\/\.pnpm-store\/v11 \\\n    pnpm -r [^\n]+ run build/u,
    'bot: deploy store cache mount',
  );
  assert.match(
    bot,
    /pnpm --store-dir=\/app\/\.pnpm-store\/v11 --offline --trust-lockfile --frozen-lockfile --filter [^\n]+ deploy --prod \/app\/deployed/u,
  );
  assert.doesNotMatch(bot, /rm -rf \/app\/deployed\/\.pnpm-store/u);
});

test('backend deployment includes only runtime-owned package files', () => {
  assert.deepEqual(backendPackage.files, ['dist', 'migrations', 'schema.sql']);
});

test('backend runtime image copies the runtime-owned prompt asset tree', () => {
  assert.match(
    dockerfiles.get('backend'),
    /COPY --chown=node:node packages\/batch-backend\/prompt-assets \.\/packages\/batch-backend\/prompt-assets/u,
  );
  assert.doesNotMatch(dockerfiles.get('backend'), /docs\/prompt-gallery/u);
});

test('production infrastructure stays on controlled official image lines', () => {
  assert.match(
    dockerfiles.get('frontend'),
    /^FROM nginx:1\.31\.11-alpine3\.24-slim@sha256:[\da-f]{64} AS runtime$/mu,
  );
  assert.match(
    composeService('caddy-edge'),
    /^    image: caddy:2\.11\.9-alpine@sha256:[a-f0-9]{64}$/mu,
  );
  assert.match(composeService('postgres'), /^    image: postgres:18\.7-alpine3\.24$/mu);
  const redisService = composeService('redis');
  assert.match(redisService, /^    image: redis:8\.10\.5-alpine3\.23$/mu);
  assert.match(redisService, /^      - redis_data:\/data$/mu);
  assert.match(redisService, /^      - '127\.0\.0\.1:6379:6379'$/mu);
  for (const argument of [
    'redis-server',
    '--save',
    '--appendonly',
    'yes',
    '--appendfsync',
    'everysec',
    '--maxmemory-policy',
    'noeviction',
    '--latency-monitor-threshold',
    '100',
  ]) {
    assert.match(redisService, new RegExp(`^        '${argument}',$`, 'mu'));
  }
});

test('Bake resolves exactly the release images selected for publication', (t) => {
  if (!process.env.CI && spawnSync('docker', ['buildx', 'version']).status !== 0) {
    return t.skip('Docker Buildx unavailable');
  }
  const registry = '000000000000.dkr.ecr.ap-southeast-1.amazonaws.com';
  const sha = 'a'.repeat(40);
  const version = 'v1.2.3';
  for (const [reuseFrontend, reuseBot, optional] of [
    [true, true, []],
    [false, true, ['batch-frontend']],
    [true, false, ['telegram-ops-bot']],
    [false, false, ['batch-frontend', 'telegram-ops-bot']],
  ]) {
    const { target } = JSON.parse(
      execFileSync(
        'docker',
        ['buildx', 'bake', '-f', 'docker-bake.release.hcl', '--print', '--push', 'release'],
        {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ECR_REGISTRY: registry,
            RELEASE_SHA: sha,
            RELEASE_TAG: version,
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_REPOSITORY: 'example/repo',
            REUSE_BATCH_FRONTEND: String(reuseFrontend),
            REUSE_TELEGRAM_OPS_BOT: String(reuseBot),
          },
        },
      ),
    );
    assert.deepEqual(Object.keys(target).sort(), ['batch-backend', ...optional]);
    for (const [name, image] of Object.entries(target)) {
      assert.equal(image.context, '.');
      assert.equal(image.dockerfile, `packages/${name}/Dockerfile`);
      assert.deepEqual(image.platforms, ['linux/amd64']);
      assert.equal(image.pull, true);
      assert.deepEqual(image.output, [{ type: 'image', push: 'true' }]);
      assert.deepEqual(image['cache-from'], [{ type: 'gha', scope: name }]);
      assert.equal(image['cache-to'], undefined);
      assert.deepEqual(image.attest, [
        { type: 'provenance', disabled: true },
        { type: 'sbom', disabled: true },
      ]);
      assert.deepEqual(
        image.tags,
        [sha, version].map((tag) => `${registry}/esl-pipeline/${name}:${tag}`),
      );
      assert.deepEqual(image.labels, {
        'org.opencontainers.image.revision': sha,
        'org.opencontainers.image.version': version,
        'org.opencontainers.image.source': 'https://github.com/example/repo',
      });
    }
  }
});

test('library-only orchestrator has no standalone image surface', () => {
  assert.equal(existsSync(new URL('packages/orchestrator/Dockerfile', root)), false);
  assert.equal(orchestratorPackage.scripts['docker:build'], undefined);
  assert.equal(orchestratorPackage.scripts['docker:run'], undefined);
});
