// The product UI on fictional data, with no backend. `serve` runs it locally, `build` makes a
// static copy. Both ignore .env files and any configured backend address.
import { spawnSync } from 'node:child_process';
import { copyFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const [command = 'serve', target = 'dist-sandbox'] = process.argv.slice(2);
if (!['serve', 'build'].includes(command)) throw Error('Use `serve` or `build [folder]`.');

const libraries = spawnSync(
  'pnpm --filter "@esl-pipeline/batch-frontend^..." --workspace-concurrency=1 run build',
  { cwd: root, shell: true, stdio: ['ignore', 'ignore', 'inherit'] },
);
if (libraries.status) process.exit(libraries.status);

for (const name of Object.keys(process.env))
  if (name.startsWith('VITE_') || name === 'BATCH_BACKEND_URL') delete process.env[name];
Object.assign(process.env, {
  // The sandbox gate stays closed in production builds, so a static copy is a development build.
  NODE_ENV: 'development',
  VITE_CALM_STUDIO_V2: 'true',
  VITE_BATCH_FRONTEND_SANDBOX: 'mock-auth',
  VITE_BATCH_FRONTEND_SANDBOX_SCENARIO: 'offline',
});
const vite = await import('vite');

if (command === 'serve') {
  // Its own port keeps the sandbox's browser storage apart from the ordinary dev server's.
  const port = Number(process.env.SANDBOX_PORT) || 5175;
  const server = await vite.createServer({
    root,
    envDir: false,
    server: { host: '127.0.0.1', port, strictPort: true },
  });
  await server.listen();
  console.log(`Offline sandbox: http://127.0.0.1:${port}/day (tutor), /portal (learner)`);
} else {
  const outDir = resolve(target);
  await vite.build({ root, envDir: false, build: { outDir, emptyOutDir: true, sourcemap: false } });
  await rm(resolve(outDir, 'learner.html'), { force: true });
  // Deep links need the same page: 404.html for simple hosts, _redirects for Pages-style hosts.
  await copyFile(resolve(outDir, 'index.html'), resolve(outDir, '404.html'));
  await writeFile(resolve(outDir, '_redirects'), '/* /index.html 200\n');
  console.log(`Offline sandbox: ${(await readdir(outDir)).length} entries in ${outDir}`);
}
