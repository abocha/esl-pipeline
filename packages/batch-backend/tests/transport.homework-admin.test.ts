import Fastify from 'fastify';
import { afterAll, expect, it, vi } from 'vitest';

import { loadConfig } from '../src/config/env.js';
import * as runs from '../src/domain/homework-generations.js';
import * as users from '../src/domain/user-repository.js';
import { registerHomeworkRoutes } from '../src/transport/extended-routes/homework-routes.js';

const app = Fastify();
registerHomeworkRoutes(app, {
  config: loadConfig(),
  authenticate: async (request) => {
    if (request.headers.role)
      Object.assign(request, { user: { id: 'tester', role: request.headers.role } });
  },
});
afterAll(async () => {
  await app.close();
  vi.restoreAllMocks();
});

it('requires admin for history, quota and writes, including after role revocation', async () => {
  const user = vi
    .spyOn(users, 'getUserById')
    .mockResolvedValue({ role: 'user', isActive: true } as never);
  const save = vi.spyOn(runs, 'setHomeworkModel').mockResolvedValue();
  for (const url of ['/admin/homework', '/admin/homework/quota', '/admin/homework/model']) {
    const method = url.endsWith('/model') ? 'PUT' : 'GET';
    for (const role of [undefined, 'viewer', 'user', 'admin']) {
      const reply = await app.inject({
        method,
        url,
        headers: role ? { role } : {},
        ...(method === 'PUT' ? { payload: { model: 'gpt-6.1-sol' } } : {}),
      });
      expect(reply.statusCode).toBe(role ? 403 : 401);
    }
  }
  expect(save).not.toHaveBeenCalled();
  user.mockResolvedValue({ role: 'admin', isActive: true } as never);
  const change = (model: string) =>
    app.inject({
      method: 'PUT',
      url: '/admin/homework/model',
      headers: { role: 'admin' },
      payload: { model },
    });
  expect((await change('gpt-5.6-terra')).statusCode).toBe(400);
  expect((await change('gpt-5.6-luna')).statusCode).toBe(200);
  expect((await change('gpt-6.1-sol')).statusCode).toBe(200);
  expect(save.mock.calls).toEqual([['gpt-5.6-luna'], ['gpt-6.1-sol']]);
});
