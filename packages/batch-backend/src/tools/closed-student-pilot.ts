// Standalone synthetic pilot only. Never mount the preview chooser or teacher application here.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify, { type preHandlerHookHandler } from 'fastify';

import { HOMEWORK_SHARE_TOKEN } from '@esl-pipeline/orchestrator';

import { portalStore, portalTokenHash } from '../domain/student-portal-store.js';
import { withPgClient, withSanitizedPgLogging } from '../infrastructure/db.js';
import { registerConfiguredStudentPortal } from '../transport/student-portal-routes.js';

const host = 'learner.eslpipeline.com';
const port = process.env.CLOSED_PILOT_PRECHECK === 'true' ? 43143 : 43141;
const target = new URL(process.env.PG_CONNECTION_STRING ?? '');
if (
  target.protocol !== 'postgresql:' ||
  target.hostname !== '127.0.0.1' ||
  target.port !== '55429' ||
  target.pathname !== '/portal129_closed_test' ||
  target.username !== 'portal129_closed' ||
  target.search ||
  target.hash ||
  process.env.PG_ENABLED !== 'true' ||
  process.env.STUDENT_PORTAL_ENABLED !== 'true' ||
  process.env.STORAGE_PROVIDER !== 'filesystem' ||
  !process.env.FILESYSTEM_UPLOAD_DIR ||
  process.env.STUDENT_GOOGLE_REDIRECT_URI !==
    'https://' + host + '/api/student/auth/google/callback'
) {
  throw new Error(
    'Closed pilot requires its dedicated local database, storage and learner callback',
  );
}

// Enrollments are provisioned separately. Restarting must never create or restore access.
await withPgClient(async (db) => {
  const { rows } = await db.query(`SELECT current_database() AS db, current_user AS role,
  EXISTS(SELECT 1 FROM student_portal_enrollments e JOIN workspaces w ON w.id=e.workspace_id
    WHERE e.revoked_at IS NULL AND w.name IS DISTINCT FROM 'Portal fixture') AS unexpected`);
  if (
    rows[0].db !== 'portal129_closed_test' ||
    rows[0].role !== 'portal129_closed' ||
    rows[0].unexpected
  )
    throw new Error('Unexpected pilot database or enrollment');
});

const dist = join(import.meta.dirname, '../../../batch-frontend/dist');
const index = await readFile(join(dist, 'index.html'), 'utf8');
const assets = Array.from(
  index.matchAll(/(?:src|href)="(\/assets\/index-[\w-]+\.(?:css|js))"/g),
  (m) => m[1],
);
if (
  assets.length !== 2 ||
  !assets.some((a) => a?.endsWith('.js')) ||
  !assets.some((a) => a?.endsWith('.css'))
)
  throw new Error('Expected built learner JS and CSS');
const app = Fastify({ logger: false, bodyLimit: 1024 });
app.addHook('onRequest', async (req, reply) => {
  reply
    .header('Cache-Control', 'private, no-store')
    .header('Referrer-Policy', 'no-referrer')
    .header('X-Robots-Tag', 'noindex, nofollow')
    .header('X-Content-Type-Options', 'nosniff')
    .header(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
  if (req.headers.host !== host || req.headers['x-forwarded-proto'] !== 'https')
    return reply.code(404).send();
});
app.setNotFoundHandler(async (_, reply) => reply.code(404).send());
app.setErrorHandler(async (_error, _req, reply) => reply.code(500).send());
await app.register(cookie);
const assetsDirectory = join(dist, 'assets');
for (const entry of await readdir(assetsDirectory, { withFileTypes: true })) {
  const ext = entry.name.split('.').at(-1);
  if (!entry.isFile() || !/^[\w.-]+$/.test(entry.name) || !ext) continue;
  const type =
    ext === 'js' || ext === 'mjs' ? 'text/javascript' : ext === 'css' ? 'text/css' : undefined;
  if (!type) continue;
  const bytes = await readFile(join(assetsDirectory, entry.name));
  app.get('/assets/' + entry.name, async (_, reply) => reply.type(type).send(bytes));
}
const shell = index
  .replace(/<link[^>]*fonts\.google[^>]*>/g, '')
  .replace(/<meta\s+name="description"[^>]*>/, '')
  .replace('strict-origin-when-cross-origin', 'no-referrer');
app.get('/', async (_, reply) => reply.redirect('/portal'));
for (const route of ['/portal', '/portal/lessons/:lessonId']) {
  app.get(route, async (_, reply) => reply.type('text/html').send(shell));
}
// Bound aggregate OAuth/storage work for this single-user pilot, independent of forwarded IPs.
let remaining = 60;
let reset = Date.now() + 60000;
const limitWork: preHandlerHookHandler = async (_req, reply) => {
  if (Date.now() >= reset) {
    remaining = 60;
    reset = Date.now() + 60000;
  }
  if (--remaining < 0) return reply.code(429).send();
};
// This single synthetic handout is the only unlisted content on the pilot.
// Never render stored job content or resolve request paths against private storage.
const sheet = await readFile(join(import.meta.dirname, 'closed-student-worksheet.html'), 'utf8');
const digest = portalTokenHash(sheet);
app.get<{ Params: { token: string } }>(
  '/worksheet/:token',
  { preHandler: limitWork },
  async (req, reply) => {
    if (!HOMEWORK_SHARE_TOKEN.test(req.params.token)) return reply.code(404).send();
    const published = await withSanitizedPgLogging(() =>
      withPgClient(async (db) =>
        db.query(
          `SELECT 1 FROM jobs WHERE html_url=$1 AND state='succeeded' AND publish_target='html'
       AND publication_sequence > 0 AND published_content_hash=$2
       AND assignment_artifact->>'contentHash'=$2 LIMIT 1`,
          ['https://' + host + '/worksheet/' + req.params.token, digest],
        ),
      ),
    );
    if (!published.rowCount) return reply.code(404).send();
    return reply
      .header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox",
      )
      .type('text/html')
      .send(sheet);
  },
);
app.register(
  async (api) => {
    registerConfiguredStudentPortal(api, limitWork, {
      ...portalStore,
      readHome: (token) => portalStore.readHome(token, 'closed-pilot'),
    });
  },
  { prefix: '/api' },
);
await app.listen({ host: '127.0.0.1', port });
console.log('Closed learner pilot ready');
