import './support/bootstrap-pg-test-env.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';

import { loadConfig } from '../src/config/env.js';
import { portalStore } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { FilesystemTranscriptionStorage } from '../src/infrastructure/transcription-storage.js';
import { registerStudentRoutes } from '../src/transport/extended-routes/students-routes.js';
import { registerStudentPortal } from '../src/transport/student-portal-routes.js';
import { samplePdf, seedPortalPair } from './support/student-portal-fixture.js';

it('isolates two signed-in learners, including archived history, and rejects revocation during a direct read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'portal-'));
  const app = Fastify();
  try {
    vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
    vi.stubEnv('FILESYSTEM_UPLOAD_DIR', directory);
    const [a, b] = await seedPortalPair(directory);
    const teacher = await withPgClient(
      async (db) =>
        (
          await db.query(
            `INSERT INTO workspace_memberships(workspace_id,user_id,role)
       SELECT s.workspace_id,j.user_id,'owner' FROM students s JOIN jobs j ON j.student_id=s.id WHERE s.id=$1 LIMIT 1 RETURNING user_id`,
            [a.student],
          )
        ).rows[0].user_id,
    );
    // A second tutor of the same workspace, and one who only belongs to another workspace.
    const colleague = randomUUID(),
      outsider = randomUUID();
    await withPgClient(async (db) => {
      const elsewhere = randomUUID();
      await db.query("INSERT INTO workspaces (id,name) VALUES ($1,'Another tutor')", [elsewhere]);
      for (const [id, workspace] of [
        [colleague, a.workspace],
        [outsider, elsewhere],
      ]) {
        await db.query("INSERT INTO users (id,email,password_hash) VALUES ($1,$2,'disabled')", [
          id,
          id + '@example.test',
        ]);
        await db.query(
          "INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES ($1,$2,'owner')",
          [workspace, id],
        );
      }
    });
    const tokens: Record<string, string> = {
      'Bearer fixture': teacher,
      'Bearer colleague': colleague,
      'Bearer outsider': outsider,
    };
    registerStudentRoutes(app, {
      config: loadConfig(),
      authenticate: async (req, reply) => {
        const id = tokens[req.headers.authorization ?? ''];
        if (!id) {
          reply.code(401).send();
          return;
        }
        Object.assign(req, { user: { id } });
      },
    });
    await app.register(multipart);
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
        materials: [],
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
    const path = '/students/' + a.student + '/materials';
    const headers = { host, authorization: 'Bearer fixture' };
    const pdf = samplePdf('Could we meet on Friday?');
    const upload = async (
      title: string,
      category: string,
      lessonIds: string[],
      text = pdf,
      plain = false,
      key?: string,
    ) => {
      const form = new FormData();
      form.append('metadata', JSON.stringify({ title, category, lessonIds }));
      form.append(
        'file',
        new Blob([text], { type: plain ? 'text/plain' : 'application/pdf' }),
        plain ? 'words.txt' : 'fixture.pdf',
      );
      const encoded = new Response(form);
      return app.inject({
        method: 'POST',
        url: path,
        headers: {
          ...headers,
          'content-type': encoded.headers.get('content-type')!,
          ...(key && { 'idempotency-key': key }),
        },
        payload: Buffer.from(await encoded.arrayBuffer()),
      });
    };
    expect((await app.inject({ url: path, headers: { host, cookie: alice } })).statusCode).toBe(
      401,
    );
    expect((await upload('Foreign', 'reference', [a.lesson, b.lesson])).statusCode).toBe(404);
    expect((await upload('Hidden', 'practice', [a.hidden])).statusCode).toBe(404);
    expect((await upload('Wrong', 'other', [], '<html>')).statusCode).toBe(415);
    const memo = await upload('Reference', 'reference', [a.lesson]);
    expect(memo.statusCode).toBe(201);
    const fileKey = randomUUID();
    const practice = (bytes = pdf) =>
      upload('Optional practice', 'practice', [], bytes, false, fileKey);
    const [optional, simultaneous] = await Promise.all([practice(), practice()]);
    expect(optional.statusCode).toBe(201);
    expect(simultaneous.statusCode).toBe(201);
    expect(simultaneous.json()).toEqual(optional.json());
    expect((await practice(samplePdf('Different bytes'))).statusCode).toBe(409);
    const teacherView = (await app.inject({ url: path, headers })).json();
    expect(teacherView.materials).toHaveLength(2);
    expect(teacherView.lessons.map((l: { id: string }) => l.id)).not.toContain(a.hidden);
    const relink = (lessonIds: string[]) =>
      app.inject({
        method: 'PUT',
        url: path + '/' + optional.json().id + '/lessons',
        headers,
        payload: { lessonIds },
      });
    expect((await visit('home', alice)).json().materials[0].lessonIds).toEqual([]);
    expect((await relink([a.lesson, a.upcoming])).statusCode).toBe(200);
    expect((await practice()).json()).toEqual(optional.json());
    expect((await relink([b.lesson])).statusCode).toBe(404);
    const own = (await visit('home', alice)).json();
    expect(own.materials.map((m: { lessonIds: string[] }) => m.lessonIds)).toEqual([
      [a.upcoming, a.lesson],
      [a.lesson],
    ]);
    expect(own.lessons[1].homework).toEqual([a.homework]);
    expect((await visit('home', boris)).json().materials).toEqual([]);
    const linkKey = randomUUID();
    const link = (url: string, key: string = linkKey) =>
      app.inject({
        method: 'POST',
        url: path,
        headers: { ...headers, 'idempotency-key': key },
        payload: { title: 'Dictionary', category: 'reference', lessonIds: [a.lesson], url },
      });
    for (const bad of [
      'javascript:alert(1)',
      'http://example.org',
      'https://a:b@example.org',
      a.homework,
    ]) {
      expect((await link(bad)).statusCode).toBe(400);
    }
    const dictionary = 'https://dictionary.cambridge.org/';
    expect((await link(dictionary, 'invalid')).statusCode).toBe(400);
    const added = await link(dictionary);
    expect(added.statusCode).toBe(201);
    expect((await link(dictionary)).json()).toEqual(added.json());
    expect((await link('https://example.org/')).statusCode).toBe(409);
    expect((await visit('materials/' + added.json().id + '/file', alice)).statusCode).toBe(404);
    const words = await upload('Word list', 'other', [], 'hello world', true);
    expect(words.statusCode).toBe(201);
    const wordPath = 'materials/' + words.json().id + '/file';
    expect((await visit(wordPath, alice)).body).toBe('hello world');
    expect((await visit(wordPath, boris)).statusCode).toBe(404);
    const mixed = (await visit('home', alice)).json().materials;
    expect(mixed.map((m: { format: string }) => m.format)).toEqual(['txt', 'link', 'pdf', 'pdf']);
    expect(mixed[1]).toMatchObject({ url: dictionary, lessonIds: [a.lesson] });
    expect((await visit('home', boris)).json().materials).toEqual([]);
    const file = 'materials/' + memo.json().id + '/file';
    const result = await visit(file, alice);
    expect(result.body).toBe(pdf);
    expect(result.headers['cache-control']).toContain('no-store');
    expect(result.headers['content-disposition']).toContain('attachment');
    expect((await visit(file, boris)).statusCode).toBe(404);
    expect((await visit(file)).statusCode).toBe(401);

    // A key belongs to one tutor and one learner. It never returns someone else's material.
    const shared = randomUUID();
    const create = (student: string, title: string, authorization = 'Bearer fixture') =>
      app.inject({
        method: 'POST',
        url: '/students/' + student + '/materials',
        headers: { host, authorization, 'idempotency-key': shared },
        payload: { title, category: 'reference', lessonIds: [], url: dictionary },
      });
    const raced = await Promise.all(['One', 'Two', 'One', 'Two'].map((t) => create(a.student, t)));
    const won = raced.filter((r) => r.statusCode === 201);
    expect(raced.map((r) => r.statusCode).sort()).toEqual([201, 201, 409, 409]);
    expect(won[1]!.json()).toEqual(won[0]!.json());
    const second = randomUUID();
    await withPgClient((db) =>
      db.query("INSERT INTO students (id,workspace_id,student) VALUES ($1,$2,'Vera')", [
        second,
        a.workspace,
      ]),
    );
    const others = [
      await create(second, 'One'),
      await create(a.student, 'One', 'Bearer colleague'),
    ];
    expect(others.map((r) => r.statusCode)).toEqual([201, 201]);
    expect(new Set([won[0], ...others].map((r) => r!.json().id)).size).toBe(3);
    expect((await create(a.student, 'One', 'Bearer outsider')).statusCode).toBe(404);
    const stored = await withPgClient((db) =>
      db.query('SELECT 1 FROM student_materials WHERE create_key=$1', [shared]),
    );
    expect(stored.rowCount).toBe(3);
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
    await withPgClient((db) =>
      db.query('UPDATE student_portal_enrollments SET revoked_at=now() WHERE student_id=$1', [
        a.student,
      ]),
    );
    expect((await visit(file, alice)).statusCode).toBe(404);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await app.close();
    await closePgPool();
    await rm(directory, { recursive: true, force: true });
  }
});
