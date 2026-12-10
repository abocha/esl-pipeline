import { execFileSync } from 'node:child_process';

const [image, expectedVersion] = process.argv.slice(2);
if (!image || !expectedVersion) {
  throw new Error('Usage: node scripts/check/verify-backend-image-version.mjs <image> <version>');
}

execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '--network=none',
    '--env=PG_ENABLED=false',
    '--env=REDIS_ENABLED=false',
    '--env=BATCH_BACKEND_ENABLE_EXTENDED_API=false',
    '--entrypoint=node',
    image,
    '--input-type=module',
    '--eval',
    `
      import assert from 'node:assert/strict';
      import { createHttpServer } from './dist/transport/http-server.js';

      const expectedVersion = process.argv[1];
      const app = await createHttpServer();
      try {
        const response = await app.inject({ method: 'GET', url: '/meta/version' });
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().repoVersion, expectedVersion, 'Backend repository version');
        console.log('Verified GET /meta/version: ' + expectedVersion);
      } finally {
        await app.close();
      }
    `,
    expectedVersion,
  ],
  { stdio: 'inherit' },
);
