// Standalone loopback dev server. No backend proxy, production entry or external providers.
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const at = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  date.setUTCHours(23, 30, 0, 0);
  return date.toISOString();
};
const next = { id: '00000000-0000-4000-8000-000000000001', startsAt: at(2), duration: 50 };
const home = {
  lessons: [
    { ...next, durationMinutes: 50, status: 'scheduled', homework: [] },
    {
      id: 'past',
      startsAt: at(-2),
      durationMinutes: 50,
      status: 'completed',
      homework: ['/worksheet'],
    },
  ],
  materials: [
    {
      id: 'words',
      title: 'Preview vocabulary',
      format: 'txt',
      category: 'practice',
      url: null,
      createdAt: at(-2),
      lessonIds: ['past'],
    },
  ],
  balance: 3,
  payments: [{ date: '2026-04-02', amountMinor: 12000, currency: 'EUR' }],
};
const account = {
  verified: true,
  linked: true,
  telegram: true,
  messages: false,
  canMessage: true,
  homework: false,
  schedule: true,
  homeworkAvailable: true,
  scheduleAvailable: true,
};
let pairing = { state: 'idle' };
let signedOut = false;
const pairingId = 'a'.repeat(64);
function preview(req, res, nextMiddleware) {
  const path = req.url.split('?')[0];
  const json = (body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const text = (body) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(body);
  };
  if (path === '/worksheet') return text('Practice using these words in a sentence.');
  if (path === '/bot') {
    pairing = { state: 'confirm', pairing: pairingId, account: '@preview_learner' };
    return text('Synthetic Start received. Return to Settings to review the account.');
  }
  if (!path.startsWith('/api/')) return nextMiddleware();
  if (path === '/api/student/auth/options') return json({ email: false, telegram: false });
  if (signedOut) return json({}, 401);
  switch (`${req.method} ${path}`) {
    case 'GET /api/student/home':
      return setTimeout(() => json(home), 250);
    case 'GET /api/student/lessons/past/transcript':
      return json({ text: 'How was your journey?' });
    case 'GET /api/student/materials/words/file':
      return text('journey · luggage · destination');
    case 'GET /api/student/booking':
      return json({
        slots: [at(3), at(4)],
        lessons: [next],
        pending: [],
        duration: 50,
        notice: 12,
        move: 12,
        cancel: 12,
        lateCharge: true,
        noShowCharge: false,
      });
    case 'POST /api/student/booking':
      return json({ state: 'pending' }, 202);
    case 'GET /api/student/account':
      return json(account);
    case 'GET /api/student/auth/telegram/pairing':
      return json(pairing);
    case 'POST /api/student/auth/telegram/pairing':
      pairing = { state: 'pending' };
      return json({ url: '/bot' });
    case 'POST /api/student/auth/telegram/pairing/confirm':
      account.messages = pairing.state === 'confirm';
      return json({}, account.messages ? 204 : 409);
    case 'POST /api/student/logout':
      signedOut = true;
      return json({}, 204);
    default:
      return json({}, 404);
  }
}

const server = await createServer({
  configFile: false,
  server: { host: '127.0.0.1', port: 5174, strictPort: true },
  plugins: [
    react(),
    {
      name: 'isolated-learner-preview',
      configureServer(server) {
        server.middlewares.use(preview);
      },
      transformIndexHtml: {
        order: 'pre',
        handler: () => `<!doctype html><html lang="ru"><head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
          <meta name="theme-color" content="#f4f6f8">
          <meta name="mobile-web-app-capable" content="yes">
          <meta name="apple-mobile-web-app-capable" content="yes">
          <meta name="apple-mobile-web-app-status-bar-style" content="default">
          <meta name="apple-mobile-web-app-title" content="ESL Pipeline">
          <link rel="manifest" href="/portal.webmanifest">
          <link rel="icon" type="image/svg+xml" href="/favicon.svg">
          <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
          <title>ESL Pipeline</title>
          </head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
      },
    },
  ],
});
await server.listen();
console.log('Synthetic learner portal: http://127.0.0.1:5174/portal');
