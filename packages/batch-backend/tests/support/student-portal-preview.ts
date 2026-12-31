// Test-only loopback harness. Never imported by the API or a production build.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

import { saveMaterial } from '../../src/domain/student-materials.js';
import { withPgClient } from '../../src/infrastructure/db.js';
import { closeMigrationPool, runMigrations } from '../../src/infrastructure/migrations.js';
import { registerStudentPortal } from '../../src/transport/student-portal-routes.js';
import { renderNoticeExample } from './learner-notice-preview.js';
import { samplePdf, seedPortalPair } from './student-portal-fixture.js';

const db = new URL(process.env.BATCH_BACKEND_TEST_PG ?? '');
if (
  db.hostname !== '127.0.0.1' ||
  db.pathname !== '/portal129_demo_test' ||
  db.search ||
  !['postgres:', 'postgresql:'].includes(db.protocol)
)
  throw Error('Requires a dedicated loopback portal129_demo_test database');
const directory = await mkdtemp(join(tmpdir(), 'esl-portal-preview-'));
Object.assign(process.env, {
  PG_ENABLED: 'true',
  PG_CONNECTION_STRING: db.href,
  STORAGE_PROVIDER: 'filesystem',
  FILESYSTEM_UPLOAD_DIR: directory,
  STUDENT_HOMEWORK_EMAIL_ENABLED: 'true',
  STUDENT_BOOKING_NOTICES_ENABLED: 'true',
  STUDENT_PAYMENT_NOTICES_ENABLED: 'true',
  STUDENT_LESSON_REMINDERS_ENABLED: 'true',
  STUDENT_DETAILED_NOTICES_ENABLED: 'true',
  STUDENT_TELEGRAM_ENABLED: 'true',
  STUDENT_TELEGRAM_CLIENT_ID: '123',
  STUDENT_TELEGRAM_CLIENT_SECRET: 'synthetic',
  STUDENT_TELEGRAM_BOT_TOKEN: '123:synthetic',
});
// Settings are saved for real, but nothing may leave this machine.
globalThis.fetch = async () => {
  throw Error('No outside requests in the preview');
};
const dist = join(import.meta.dirname, '../../../batch-frontend/dist');
const index = (await readFile(join(dist, 'index.html'), 'utf8')).replace(
  /<link[^>]*fonts\.google[^>]*>/g,
  '',
);
const app = Fastify();
const host = '127.0.0.1',
  port = 43139,
  origin = 'http://' + host + ':' + port;
await runMigrations();
await closeMigrationPool();
const [anna, boris] = await seedPortalPair(directory);
// Both kept the older choices. Anna also has the bot connected, so she can choose a place.
await withPgClient(async (client) => {
  await client.query(
    `UPDATE student_portal_enrollments SET verified_email=email,code_verified_at=now(),
     homework_email_enabled=true,schedule_notifications=true WHERE student_id=ANY($1)`,
    [[anna.student, boris.student]],
  );
  await client.query(
    `UPDATE student_portal_enrollments SET telegram_subject=$1::uuid::text,telegram_chat_id=$2,
     telegram_messages=true WHERE student_id=$1`,
    [anna.student, Date.now()],
  );
});
for (const [title, category, text] of [
  ['Changing plans', 'reference', 'Could we meet on Friday instead? Does 10 am work for you?'],
  ['A different time', 'practice', 'Suggest two new times and ask which one works better.'],
] as const) {
  await saveMaterial(anna.student, anna.workspace, [anna.lesson], {
    title,
    category,
    format: 'pdf',
    content: Buffer.from(samplePdf(text)),
    url: null,
  });
}
await saveMaterial(anna.student, anna.workspace, [], {
  title: 'Useful phrases',
  category: 'other',
  format: 'txt',
  content: Buffer.from('Thanks for letting me know. See you then.'),
  url: null,
});
await saveMaterial(anna.student, anna.workspace, [anna.lesson], {
  title: 'Cambridge Dictionary',
  category: 'reference',
  format: 'link',
  url: 'https://dictionary.cambridge.org/',
  content: null,
});
await app.register(cookie);
app.addHook('onRequest', async (request, reply) => {
  if (request.host !== host + ':' + port) return reply.code(404).send();
  reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
  // Translate only this loopback preview's exact origin for the HTTPS origin check.
  if (
    [
      '/api/student/logout',
      '/api/student/account',
      '/api/student/account/notice-content',
      '/api/student/auth/telegram/remove',
    ].includes(request.url) &&
    request.headers.origin === origin
  )
    request.headers.origin = 'https://' + host;
});
app.register(
  async (api) => {
    registerStudentPortal(
      api,
      {
        authorizationUrl: (state) => '/profiles?state=' + state,
        verify: async (code) => {
          if (code !== 'anna' && code !== 'boris') throw Error();
          return (code === 'anna' ? anna : boris).identity;
        },
      },
      host,
      async () => {},
    );
  },
  { prefix: '/api' },
);
app.get('/profiles', async (req, reply) => {
  const state = new URL(req.url, origin).searchParams.get('state');
  if (!state || !/^[a-zA-Z0-9_-]{43}$/.test(state)) return reply.redirect('/portal');
  const callback = '/api/student/auth/google/callback?state=' + state + '&code=';
  return reply
    .type('text/html')
    .send(
      `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{max-width:32rem;margin:12vh auto;font:18px system-ui;padding:1rem;color:#163f63}a{display:block;margin:1rem 0;padding:1rem;background:#e6eff6;border-radius:12px;color:inherit}</style><h1>Тестовый вход</h1><p>Локальная имитация Google · вымышленные профили</p><a href="${callback}anna">Анна · 7 занятий</a><a href="${callback}boris">Борис · архив · 2 занятия</a></html>`,
    );
});
app.get<{ Params: { language: string; example: string } }>(
  '/notice-preview/:language/:example',
  async ({ params }, reply) => {
    const message = renderNoticeExample(params.language, params.example);
    if (!message) return reply.code(404).send();
    return reply
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .type('text/html')
      .send(message.email.html);
  },
);
app.get('/assets/:file', async (req, reply) => {
  const { file } = req.params as { file: string };
  if (!/^[\w.-]+\.(css|m?js)$/.test(file)) return reply.code(404).send();
  return reply
    .type(file.endsWith('.css') ? 'text/css' : 'text/javascript')
    .send(await readFile(join(dist, 'assets', file)));
});
app.get('/portal*', async (_, reply) =>
  reply.type('text/html').send(
    index.replace(
      '</body>',
      `
  <script>document.addEventListener('click',function(e){
    const link=e.target.closest('a');
    if(link && link.hostname==='homework.eslpipeline.com'){e.preventDefault();window.open('/worksheet'+link.pathname,'_blank','noopener');}
  });</script></body>`,
    ),
  ),
);
app.get('/worksheet/:token', async (req, reply) => {
  const { token } = req.params as { token: string };
  const sheet = [anna, boris].find(
    (l) => l.homework === 'https://homework.eslpipeline.com/' + token,
  );
  if (!sheet) return reply.code(404).send();
  return reply
    .type('text/html')
    .send(
      '<meta charset="utf-8"><main style="font:20px system-ui;max-width:35rem;margin:12vh auto"><small>Локальный пример опубликованного задания</small><h1>' +
        (sheet === anna ? 'Changing plans' : 'Travel stories') +
        '</h1><p>' +
        (sheet === anna
          ? 'Write three polite ways to reschedule a meeting.'
          : 'Describe your last trip using five past-tense verbs.') +
        '</p></main>',
    );
});
app.post('/revoke-boris', async (req, reply) => {
  if (req.headers.origin !== origin) return reply.code(403).send();
  await withPgClient((client) =>
    client.query('UPDATE student_portal_enrollments SET revoked_at=now() WHERE student_id=$1', [
      boris.student,
    ]),
  );
  return reply.code(204).send();
});
app.get('/check', async (_, reply) =>
  reply.type('text/html').send(
    `<meta charset="utf-8"><main style="font:18px system-ui;max-width:32rem;margin:12vh auto"><h1>Проверка доступа</h1><p><a href="/portal">Кабинет</a></p><p><a href="/portal/lessons/${anna.lesson}">Урок Анны</a></p><p><a href="/portal/lessons/${boris.lesson}">Урок Бориса</a></p><button id="revoke">Отозвать доступ Бориса до перезапуска стенда</button><p role="alert"></p></main>
<script>document.querySelector("#revoke").onclick=async()=>{
  const response=await fetch("/revoke-boris",{method:"POST"});
  if(response.ok)location.replace("/portal");
  else document.querySelector("[role=alert]").textContent="Не удалось отозвать доступ";
};</script>`,
  ),
);
await app.listen({ host, port });
console.log(origin + '/portal');
