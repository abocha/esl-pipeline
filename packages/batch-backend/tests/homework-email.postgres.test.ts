import './support/bootstrap-pg-test-env.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

import {
  resendHomeworkEmail,
  startHomeworkEmailDispatcher,
} from '../src/application/homework-email-dispatcher.js';
import { dispatchBookingNotice } from '../src/application/portal-notices.js';
import { dispatchHomeworkEmail } from '../src/domain/homework-email.js';
import { updateJobStateAndResult } from '../src/domain/job-repository.js';
import { saveMaterial } from '../src/domain/student-materials.js';
import { portalStore, readMaterialFile } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { seedPortalPair } from './support/student-portal-fixture.js';

afterAll(closePgPool);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'email-'));
  vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
  vi.stubEnv('FILESYSTEM_UPLOAD_DIR', directory);
  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
  vi.stubEnv('STUDENT_HOMEWORK_EMAIL_ENABLED', 'true');
  const [a, b] = await seedPortalPair(directory).finally(() =>
    rm(directory, { recursive: true, force: true }),
  );
  const sql = (query: string, values: unknown[] = []) =>
    withPgClient((db) => db.query(query, values));
  async function draft(letter: string, parent?: string) {
    const id = randomUUID(),
      hash = createHash('sha256').update(letter).digest('hex');
    await sql(
      `INSERT INTO jobs (id,user_id,student_id,lesson_id,state,publish_target,source_job_id,md,assignment_artifact,assignment_renderer_version,draft_id,prompt_package_id)
     SELECT $1,user_id,student_id,lesson_id,'running','html',$2,md,
       assignment_artifact || jsonb_build_object('contentHash',$3::text,'storageUri','local://drafts/content/'||$3::text||'.json'),
       assignment_renderer_version,draft_id,prompt_package_id FROM jobs WHERE html_url=$4`,
      [id, parent ?? null, hash, a.homework],
    );
    return {
      id,
      publish: () =>
        updateJobStateAndResult({
          id,
          expectedState: 'running',
          nextState: 'succeeded',
          publishedContentHash: hash,
          htmlUrl: 'https://homework.eslpipeline.com/' + randomBytes(16).toString('base64url'),
        }),
    };
  }
  const optIn = () =>
    sql('UPDATE student_portal_enrollments SET homework_email_enabled=true WHERE student_id=$1', [
      a.student,
    ]);
  const verify = () => portalStore.startSession(a.identity, randomUUID());
  const rows = async () =>
    (
      await sql(
        `SELECT o.job_id,o.status FROM homework_email_outbox o JOIN jobs j ON j.id=o.job_id WHERE j.student_id=$1`,
        [a.student],
      )
    ).rows;
  return { a, b, draft, optIn, verify, rows, sql };
}

it('only queues new visible content for a verified opt-in and survives a lost response and concurrent retry', async () => {
  const { a, b, draft, optIn, verify, rows, sql } = await fixture();
  await optIn();
  await (await draft('a')).publish();
  expect(await rows()).toEqual([]);
  await verify();
  // A stable Google subject still authorizes sign-in following a mailbox change,
  // but must not keep the old address verified for delivery.
  expect(
    await portalStore.startSession({ ...a.identity, email: 'changed@example.test' }, randomUUID()),
  ).toBe(true);
  await (await draft('a')).publish();
  expect(await rows()).toEqual([]);
  await verify();
  await portalStore.startSession(b.identity, randomUUID());
  const first = await draft('b');
  expect(await rows()).toEqual([]);
  await Promise.all([first.publish(), first.publish()]);
  await (await draft('b', first.id)).publish();
  expect(await rows()).toEqual([{ job_id: first.id, status: 'pending' }]);
  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValue(new Response('{}'));
  vi.stubEnv('RESEND_API_KEY', 'fake');
  vi.stubGlobal('fetch', request);
  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'false');
  expect(startHomeworkEmailDispatcher()).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
  const dispatcher = startHomeworkEmailDispatcher();
  await dispatcher?.close();
  expect(request).toHaveBeenCalledTimes(1);
  expect((await sql('SELECT state FROM jobs WHERE id=$1', [first.id])).rows[0].state).toBe(
    'succeeded',
  );
  await closePgPool();
  await sql('UPDATE homework_email_outbox SET due_at=now() WHERE job_id=$1', [first.id]);
  await Promise.all([1, 2].map(() => dispatchHomeworkEmail(resendHomeworkEmail('fake', request))));
  await dispatchHomeworkEmail(resendHomeworkEmail('fake', request));
  expect(request).toHaveBeenCalledTimes(2);
  for (const [url, init] of request.mock.calls) {
    expect(url).toBe('https://api.resend.com/emails');
    expect(init?.headers).toMatchObject({ 'Idempotency-Key': 'homework-published/' + first.id });
    expect(JSON.parse(String(init?.body))).toEqual({
      from: 'notifications@eslpipeline.com',
      to: [a.identity.email],
      subject: 'Домашнее задание опубликовано',
      text: 'Откройте задание в личном кабинете: https://learner.eslpipeline.com/portal',
    });
  }
  expect(await rows()).toEqual([{ job_id: first.id, status: 'accepted' }]);
  const changed = await draft('c', first.id);
  await changed.publish();
  await sql('UPDATE student_portal_enrollments SET revoked_at=now() WHERE student_id=$1', [
    a.student,
  ]);
  await dispatchHomeworkEmail(resendHomeworkEmail('fake', request));
  expect(request).toHaveBeenCalledTimes(2);
  expect(await rows()).toContainEqual({ job_id: changed.id, status: 'suppressed' });
});

it('skips disabled delivery and never replays an uncertain attempt beyond provider retention', async () => {
  const { draft, optIn, verify, rows, sql } = await fixture();
  await verify();
  const original = await draft('a');
  await original.publish();
  await optIn();
  await (await draft('a', original.id)).publish();
  expect(await rows()).toEqual([]);
  const change = await draft('d', original.id);
  await change.publish();
  expect(await rows()).toEqual([{ job_id: change.id, status: 'pending' }]);
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
  const send = resendHomeworkEmail('fake', request);
  await dispatchHomeworkEmail(send);
  expect(await rows()).toEqual([{ job_id: change.id, status: 'pending' }]);
  await sql(
    "UPDATE homework_email_outbox SET due_at=now(),first_attempt_at=now()-interval '25 hours' WHERE job_id=$1",
    [change.id],
  );
  await dispatchHomeworkEmail(send);
  await (await draft('d', original.id)).publish();
  expect(request).toHaveBeenCalledTimes(1);
  expect(await rows()).toEqual([{ job_id: change.id, status: 'expired' }]);
});

it('keeps lesson materials and the published worksheet together after a simulated notification', async () => {
  const { a, b, draft, optIn, rows, sql } = await fixture();
  const studentToken = randomUUID();
  const otherToken = randomUUID();
  expect(await portalStore.startSession(a.identity, studentToken)).toBe(true);
  expect(await portalStore.startSession(b.identity, otherToken)).toBe(true);
  await optIn();
  const content = Buffer.from('Synthetic lesson practice');
  const material = await saveMaterial(a.student, a.workspace, [a.lesson], {
    title: 'Changing plans practice',
    category: 'practice',
    format: 'txt',
    content,
    url: null,
  });
  if (!material) throw new Error('Fixture material was not saved');
  const publication = await draft('e');
  expect(await rows()).toEqual([]);
  await publication.publish();

  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  const mockedDelivery = resendHomeworkEmail('fake', request);
  await dispatchHomeworkEmail(mockedDelivery);
  await dispatchHomeworkEmail(mockedDelivery);
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
    to: [a.identity.email],
    text: expect.stringContaining('https://learner.eslpipeline.com/portal'),
  });

  const home = await portalStore.readHome(studentToken);
  expect(home?.materials).toContainEqual(
    expect.objectContaining({ id: material.id, lessonIds: [a.lesson] }),
  );
  expect(home?.lessons.find((lesson) => lesson.id === a.lesson)?.homework).toContain(a.homework);
  const { rows: published } = await sql('SELECT html_url FROM jobs WHERE id=$1', [publication.id]);
  expect(home?.lessons.find((lesson) => lesson.id === a.lesson)?.homework).toContain(
    published[0].html_url,
  );
  expect(await readMaterialFile(studentToken, material.id)).toMatchObject({ content });
  expect(await readMaterialFile(otherToken, material.id)).toBeUndefined();
});

it('chooses a single verified bot recipient and never retries a lost bot response over email', async () => {
  const { a, draft, optIn, verify, sql, rows } = await fixture();
  vi.stubEnv('STUDENT_TELEGRAM_ENABLED', 'true');
  vi.stubEnv('STUDENT_TELEGRAM_CLIENT_ID', '123');
  vi.stubEnv('STUDENT_TELEGRAM_BOT_TOKEN', '123:synthetic');
  await verify();
  await optIn();
  await sql(
    `UPDATE student_portal_enrollments SET telegram_subject=$2,telegram_chat_id=$3,telegram_messages=true
     WHERE student_id=$1`,
    [a.student, randomUUID(), Math.floor(Math.random() * 1000000000) + 1],
  );
  const first = await draft('f');
  await first.publish();
  const bot = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('response lost'));
  vi.stubGlobal('fetch', bot);
  const mail = vi.fn().mockResolvedValue('accepted');
  await dispatchHomeworkEmail(mail);
  expect(await rows()).toEqual([{ job_id: first.id, status: 'unknown' }]);
  await sql('UPDATE homework_email_outbox SET due_at=now() WHERE job_id=$1', [first.id]);
  await dispatchHomeworkEmail(mail);
  expect(bot).toHaveBeenCalledTimes(1);
  expect(mail).not.toHaveBeenCalled();
  const message = JSON.parse(String(bot.mock.calls[0]![1]?.body));
  expect(message.text).toContain('learner.eslpipeline.com/portal');
  expect(message.text).not.toContain(a.identity.email);

  const next = await draft('g', first.id);
  await next.publish();
  bot.mockResolvedValueOnce(Response.json({ ok: true }));
  await Promise.all([dispatchHomeworkEmail(mail), dispatchHomeworkEmail(mail)]);
  expect(await rows()).toEqual(
    expect.arrayContaining([
      { job_id: first.id, status: 'unknown' },
      { job_id: next.id, status: 'accepted' },
    ]),
  );
  const withdrawn = await draft('h', next.id);
  await withdrawn.publish();
  await sql('UPDATE student_portal_enrollments SET telegram_messages=false WHERE student_id=$1', [
    a.student,
  ]);
  await dispatchHomeworkEmail(mail);
  expect(await rows()).toContainEqual({ job_id: withdrawn.id, status: 'suppressed' });
  expect(bot).toHaveBeenCalledTimes(2);
  expect(mail).not.toHaveBeenCalled();
});

it('queues nothing while the portal is off and drops notices that waited out a pause', async () => {
  const { draft, optIn, verify, rows, sql } = await fixture();
  await verify();
  await optIn();
  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'false');
  const hidden = await draft('i');
  await hidden.publish();
  expect(await rows()).toEqual([]);

  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
  const queued = async (letter: string, age: string) => {
    const job = await draft(letter);
    await job.publish();
    await sql('UPDATE homework_email_outbox SET due_at=now()-$2::interval WHERE job_id=$1', [
      job.id,
      age,
    ]);
    return job.id;
  };
  const stale = [await queued('j', '10 days'), await queued('k', '23 hours')];
  const recent = await queued('l', '22 hours');
  const send = vi.fn().mockResolvedValue('accepted');
  // One check clears the whole backlog, so it cannot delay a current notice.
  await Promise.all([dispatchHomeworkEmail(send), dispatchHomeworkEmail(send)]);
  expect(send.mock.calls.map(([id]) => id)).toEqual([recent]);
  expect(await rows()).toEqual(
    expect.arrayContaining([
      ...stale.map((job_id) => ({ job_id, status: 'expired' })),
      { job_id: recent, status: 'accepted' },
    ]),
  );
  await dispatchHomeworkEmail(send);
  expect(send).toHaveBeenCalledTimes(1);
});

it('drops booking notices that waited too long or whose lesson has started', async () => {
  const { a, sql } = await fixture();
  vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
  vi.stubEnv('STUDENT_BOOKING_NOTICES_ENABLED', 'true');
  await sql(
    `UPDATE student_portal_enrollments SET verified_email=email,code_verified_at=now(),
     schedule_notifications=true WHERE student_id=$1`,
    [a.student],
  );
  const notice = async (action: 'book' | 'move' | 'cancel', age: string, lesson: string) => {
    const id = randomUUID();
    await sql(
      `INSERT INTO portal_booking_requests
       (id,enrollment_id,request_key,payload_hash,action,lesson_id,original_start,starts_at,duration_minutes)
       SELECT $1,id,$1,'fixture',$2,CASE WHEN $2<>'book' THEN $3::uuid END,
         CASE WHEN $2='move' THEN now()+interval '5 days' WHEN $2='cancel' THEN now()+$4::interval END,
         CASE WHEN $2<>'cancel' THEN now()+$4::interval END,60
       FROM student_portal_enrollments WHERE student_id=$5`,
      [id, action, a.upcoming, lesson, a.student],
    );
    // The request is complete, so it holds no pending review slot.
    await sql('UPDATE portal_booking_requests SET resolved_at=now() WHERE id=$1', [id]);
    await sql(
      `INSERT INTO portal_booking_notices(request_id,channel,recipient_hash,due_at)
       SELECT $1,'email',encode(sha256(convert_to(email,'UTF8')),'hex'),now()-$2::interval
       FROM student_portal_enrollments WHERE student_id=$3`,
      [id, age, a.student],
    );
    return id;
  };
  const dropped = [
    await notice('book', '10 days', '2 days'),
    await notice('cancel', '23 hours', '2 days'),
    await notice('book', '13 hours', '-1 hour'),
    await notice('move', '12 hours', '-1 hour'),
    await notice('cancel', '11 hours', '-1 hour'),
  ];
  const current = [
    await notice('book', '22 hours', '2 days'),
    await notice('move', '1 minute', '2 days'),
    await notice('cancel', '1 minute', '2 days'),
  ];
  const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
  vi.stubGlobal('fetch', request);
  for (let i = 0; i < dropped.length + current.length; i++)
    await Promise.all([dispatchBookingNotice('fake'), dispatchBookingNotice('fake')]);
  expect(
    request.mock.calls.map(([, init]) => new Headers(init?.headers).get('Idempotency-Key')).sort(),
  ).toEqual(current.map((id) => 'booking/' + id).sort());
  const status = await sql(
    'SELECT request_id,status FROM portal_booking_notices WHERE request_id=ANY($1)',
    [[...dropped, ...current]],
  );
  expect(new Map(status.rows.map((row) => [row.request_id, row.status]))).toEqual(
    new Map([
      ...dropped.map((id) => [id, 'suppressed'] as const),
      ...current.map((id) => [id, 'accepted'] as const),
    ]),
  );
});
