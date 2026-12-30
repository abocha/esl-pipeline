// Preloaded into the API: the real application code runs, and only the provider's HTTP boundary is
// synthetic. Every other non-loopback fetch is refused.
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

// biome-ignore lint/suspicious/noUndeclaredEnvVars: Set by the harness that preloads this file.
const dir = process.env['GENERATION_SMOKE_DIR'];

// The API normally listens on every interface; keep this one on loopback.
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (options, ...rest) {
  return listen.call(this, options?.port ? { ...options, host: '127.0.0.1' } : options, ...rest);
};

// Lose the browser's connection to our API. The API keeps working, as it would after a real outage.
// The fault is read when a request arrives and again when its answer leaves.
const faults = {
  offline: () => true,
  draft: ({ method, url }) => method === 'POST' && /^\/prompt-packages\/[^/]+\/draft$/u.test(url),
  link: ({ method, url }) =>
    method === 'PATCH' && /^\/assignment-sessions\/[^/]+\/recovery$/u.test(url),
};
const lost = (request) =>
  request.url !== '/health' &&
  faults[readFileSync(path.join(dir, 'fault'), 'utf8').trim()]?.(request);
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, request, response, ...rest) {
  if (event === 'request') {
    if (lost(request)) return request.socket.destroy();
    const writeHead = response.writeHead;
    response.writeHead = function (...args) {
      if (lost(request)) request.socket.destroy();
      return writeHead.apply(this, args);
    };
  }
  return emit.call(this, event, request, response, ...rest);
};

const realFetch = globalThis.fetch;
const failure = (status, code) =>
  Response.json({ error: { message: 'PROVIDER-TEXT-MUST-NOT-LEAK', code } }, { status });

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input));
  if (['127.0.0.1', 'localhost'].includes(url.hostname)) return realFetch(input, init);
  if (url.href !== 'https://api.openai.com/v1/responses')
    throw new Error('Generation smoke refuses external requests.');
  const { model } = JSON.parse(init.body);
  const mode = readFileSync(path.join(dir, 'mode'), 'utf8').trim();
  const [kind, delay = '1500'] = mode.split(':');
  const id = `resp_synthetic${randomUUID().slice(0, 8)}`;
  appendFileSync(path.join(dir, 'calls.log'), `${new Date().toISOString()} ${mode} ${id}\n`);
  // Number each result so a replaced draft is visible in the editor.
  const count = readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n').length;
  await new Promise((resolve) => setTimeout(resolve, Number(delay)));
  init.signal?.throwIfAborted();
  if (kind === 'rate') return failure(429, 'rate_limit_exceeded');
  if (kind === 'server') return failure(500, 'server_error');
  if (kind === 'rejected') return failure(400, 'invalid_request_error');
  const assignment = JSON.parse(readFileSync(path.join(dir, 'assignment.json'), 'utf8'));
  assignment.mission.goal = `Explain a product clearly. (AI call ${count})`;
  if (kind === 'invalid') assignment.practice = [];
  return Response.json({
    id,
    model,
    status: 'completed',
    usage: { input_tokens: 5100, output_tokens: 7300, total_tokens: 12400 },
    output: [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(assignment) }],
      },
    ],
  });
};
