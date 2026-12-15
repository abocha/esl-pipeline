import './support/bootstrap-pg-test-env.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';

import { portalStore } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { FilesystemTranscriptionStorage } from '../src/infrastructure/transcription-storage.js';
import { registerStudentPortal } from '../src/transport/student-portal-routes.js';
import { seedPortalPair } from './support/student-portal-fixture.js';

it('isolates two signed-in learners, including archived history, and rejects revocation during a direct read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'portal-'));
  const app = Fastify();
  try {
    vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
    vi.stubEnv('FILESYSTEM_UPLOAD_DIR', directory);
    const [a, b] = await seedPortalPair(directory);
    await app.register(cookie);
    const host = 'learner.example.test';
    registerStudentPortal(
      app,
      {
        authorizationUrl: (state) => '/signin?state=' + state,
        verify: async (code) => (code === 'a' ? a : b).identity,
      },
      host,
      async () => {},
    );
    const visit = (path: string, session = '') =>
      app.inject({ url: '/student/' + path, headers: { host, cookie: session } });
    const signIn = async (code: string) => {
      const start = await visit('auth/google');
      const state = start.headers.location?.split('=')[1];
      const result = await visit(
        'auth/google/callback?state=' + state + '&code=' + code,
        String(start.headers['set-cookie']).split(';')[0],
      );
      const session = result.cookies.find((c) => c.name === '__Host-esl_student');
      return session ? session.name + '=' + session.value : null;
    };
    const alice = await signIn('a'),
      boris = await signIn('b');
    if (!alice || !boris) throw Error('Login failed');
    const direct = (id: string) => 'lessons/' + id + '/transcript';
    for (const [own, other, session] of [
      [a, b, alice],
      [b, a, boris],
    ] as const) {
      const home = await visit('home?studentId=' + other.student, session);
      expect(home.statusCode).toBe(200);
      expect(home.body).not.toMatch(/PRIVATE|@example|storageUri/);
      expect(home.body).not.toContain(other.lesson);
      expect(home.body).not.toContain(other.homework);
      expect(home.json()).toEqual({
        balance: own.credits,
        payments: [
          {
            amountMinor: own.amount,
            currency: 'USD',
            date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
          },
        ],
        lessons: [
          expect.objectContaining({ id: own.upcoming, status: 'scheduled', homework: [] }),
          expect.objectContaining({
            id: own.lesson,
            status: 'completed',
            homework: [own.homework],
          }),
          expect.objectContaining({ status: 'canceled', homework: [] }),
        ],
      });
      expect((await visit(direct(own.lesson), session)).json()).toEqual({ text: own.text });
      for (const id of [other.lesson, own.hidden, own.upcoming]) {
        expect((await visit(direct(id), session)).statusCode).toBe(404);
      }
    }
    expect((await visit(direct(a.lesson))).statusCode).toBe(401);
    // An opt-in pilot URL must not be returned by the regular homework reader.
    const pilotUrl = a.homework.replace(
      'homework.eslpipeline.com/',
      'learner.eslpipeline.com/worksheet/',
    );
    await withPgClient((db) =>
      db.query('UPDATE jobs SET html_url=$1 WHERE student_id=$2 AND html_url=$3', [
        pilotUrl,
        a.student,
        a.homework,
      ]),
    );
    expect((await visit('home', alice)).body).not.toContain(pilotUrl);
    const pilot = await portalStore.readHome(alice.slice(alice.indexOf('=') + 1), 'closed-pilot');
    expect(pilot?.lessons.flatMap((lesson) => lesson.homework)).toEqual([pilotUrl]);

    const open = FilesystemTranscriptionStorage.prototype.getStream;
    vi.spyOn(FilesystemTranscriptionStorage.prototype, 'getStream').mockImplementationOnce(
      async function (this: FilesystemTranscriptionStorage, uri: string) {
        await withPgClient((db) =>
          db.query('UPDATE student_portal_enrollments SET revoked_at=now() WHERE student_id=$1', [
            b.student,
          ]),
        );
        return open.call(this, uri);
      },
    );
    expect((await visit(direct(b.lesson), boris)).statusCode).toBe(404);
    expect((await visit('home', boris)).statusCode).toBe(401);
    expect(await signIn('b')).toBeNull();
    expect((await visit(direct(a.lesson), alice)).json()).toEqual({ text: a.text });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await app.close();
    await closePgPool();
    await rm(directory, { recursive: true, force: true });
  }
});
