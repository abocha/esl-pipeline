import './support/bootstrap-pg-test-env.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

import {
  resendHomeworkEmail,
  startHomeworkEmailDispatcher,
} from '../src/application/homework-email-dispatcher.js';
import { dispatchLearnerNotice, planLessonReminders } from '../src/application/portal-notices.js';
import {
  addStudentPackage,
  adjustStudentCredits,
  recordStudentPayment,
} from '../src/application/student-schedule-billing.js';
import { dispatchHomeworkEmail } from '../src/domain/homework-email.js';
import { updateJobStateAndResult } from '../src/domain/job-repository.js';
import { saveMaterial } from '../src/domain/student-materials.js';
import { portalStore, readMaterialFile } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { sessionCookie } from '../src/transport/student-account-routes.js';
import { registerStudentNoticePreferences } from '../src/transport/student-notice-preferences.js';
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
      publish: (homeworkDisplay?: { title: string; icon?: string }) =>
        updateJobStateAndResult({
          id,
          expectedState: 'running',
          nextState: 'succeeded',
          publishedContentHash: hash,
          homeworkDisplay,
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
  vi.stubEnv('STUDENT_DETAILED_NOTICES_ENABLED', 'true');
  const display = { title: 'Is a Second Monitor Worth It?', icon: '🌦️' };
  await Promise.all([first.publish(display), first.publish(display)]);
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
    expect(String(init?.body)).not.toContain(display.title);
    expect(String(init?.body)).not.toContain(display.icon);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      from: 'notifications@eslpipeline.com',
      to: [a.identity.email],
      subject: 'Домашнее задание опубликовано',
      text: expect.stringContaining('https://learner.eslpipeline.com/portal?tab=homework'),
      html: expect.stringContaining('<html lang="ru" dir="ltr">'),
    });
  }
  expect(request.mock.calls[0]![1]?.body).toBe(request.mock.calls[1]![1]?.body);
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

it('drops schedule notices that waited too long or whose lesson has started', async () => {
  const { a, sql } = await fixture();
  vi.stubEnv('STUDENT_BOOKING_NOTICES_ENABLED', 'true');
  await sql(
    `UPDATE student_portal_enrollments SET verified_email=email,code_verified_at=now(),
     schedule_notifications=true WHERE student_id=$1`,
    [a.student],
  );
  const notice = async (kind: 'booked' | 'canceled', age: string, lesson: string) => {
    const { rows } = await sql(
      `INSERT INTO learner_notices(enrollment_id,kind,starts_at,channel,recipient_hash,due_at)
       SELECT id,$1,coalesce(now()+$3::interval,(SELECT starts_at FROM student_lessons WHERE id=$4)),
         'email',encode(sha256(convert_to(email,'UTF8')),'hex'),now()-$2::interval
       FROM student_portal_enrollments WHERE student_id=$5 RETURNING id`,
      [kind, age, lesson === 'upcoming' ? null : lesson, a.upcoming, a.student],
    );
    return rows[0].id as string;
  };
  const dropped = [
    await notice('booked', '10 days', 'upcoming'),
    await notice('canceled', '23 hours', '2 days'),
    await notice('booked', '13 hours', '-1 hour'),
    await notice('canceled', '11 hours', '-1 hour'),
  ];
  const current = [
    await notice('booked', '22 hours', 'upcoming'),
    await notice('canceled', '1 minute', '3 days'),
  ];
  const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
  vi.stubGlobal('fetch', request);
  for (let i = 0; i < 6; i++)
    await Promise.all([dispatchLearnerNotice('fake'), dispatchLearnerNotice('fake')]);
  expect(
    request.mock.calls.map(([, init]) => new Headers(init?.headers).get('Idempotency-Key')).sort(),
  ).toEqual(current.map((id) => 'notice/' + id).sort());
  const { rows } = await sql('SELECT id,status FROM learner_notices WHERE id=ANY($1)', [
    [...dropped, ...current],
  ]);
  expect(new Map(rows.map((row) => [row.id, row.status]))).toEqual(
    new Map([
      ...dropped.map((id) => [id, 'suppressed'] as const),
      ...current.map((id) => [id, 'accepted'] as const),
    ]),
  );
});

async function noticeFixture() {
  const f = await fixture();
  for (const flag of ['BOOKING_NOTICES', 'PAYMENT_NOTICES', 'LESSON_REMINDERS'])
    vi.stubEnv(`STUDENT_${flag}_ENABLED`, 'true');
  await f.verify();
  const set = (values: string) =>
    f.sql(`UPDATE student_portal_enrollments SET ${values} WHERE student_id=$1`, [f.a.student]);
  const bot = async () => {
    vi.stubEnv('STUDENT_TELEGRAM_ENABLED', 'true');
    vi.stubEnv('STUDENT_TELEGRAM_CLIENT_ID', '123');
    vi.stubEnv('STUDENT_TELEGRAM_BOT_TOKEN', '123:synthetic');
    const chat = Math.floor(Math.random() * 1000000000) + 1;
    await set(`telegram_subject='${randomUUID()}',telegram_chat_id=${chat},telegram_messages=true`);
  };
  const notices = async () =>
    (
      await f.sql(
        `SELECT n.kind,n.channel,n.status FROM learner_notices n
         JOIN student_portal_enrollments e ON e.id=n.enrollment_id
         WHERE e.student_id=$1 ORDER BY n.created_at,n.channel`,
        [f.a.student],
      )
    ).rows.map((row) => [row.kind, row.channel, row.status].join(' '));
  const deliver = async () => {
    while (await dispatchLearnerNotice('fake'));
  };
  const wire = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', wire);
  return { ...f, set, bot, notices, deliver, wire };
}

it('announces a recorded payment once, only after opt-in, without the amount', async () => {
  const { a, set, notices, deliver, wire } = await noticeFixture();
  const pay = (requestId = randomUUID()) =>
    recordStudentPayment(a.workspace, a.student, {
      amountMinor: 12345,
      currency: 'USD',
      requestId,
    });
  // Old choices do not cover payments, and turning them on announces nothing from before.
  await set('homework_email_enabled=true,schedule_notifications=true');
  await pay();
  await set('payment_notifications=true');
  expect(await notices()).toEqual([]);
  const id = randomUUID();
  await pay(id);
  await pay(id);
  expect(await notices()).toEqual(['payment email pending']);
  await deliver();
  expect(await notices()).toEqual(['payment email accepted']);
  const body = String(wire.mock.calls[0]![1]?.body);
  expect(body).toContain('tab=payments');
  expect(body).not.toMatch(/123|USD|Anna/);
  await pay();
  await set('revoked_at=now()');
  await deliver();
  expect(await notices()).toEqual(['payment email accepted', 'payment email suppressed']);
  expect(wire).toHaveBeenCalledTimes(1);
});

it.each(['email', 'both'])(
  'uses the completed homework date and stops a stale retry (%s)',
  async (delivery) => {
    const { a, bot, draft, set, sql, deliver, wire } = await noticeFixture();
    vi.stubEnv('STUDENT_DETAILED_NOTICES_ENABLED', 'true');
    if (delivery === 'both') await bot();
    await set(
      `homework_email_enabled=true,notice_delivery='${delivery}',detailed_notice_grant=gen_random_uuid(),notice_language='en',notice_time_zone='Asia/Tokyo'`,
    );
    await sql("UPDATE student_lessons SET starts_at='2020-01-08T23:30:00Z' WHERE id=$1", [
      a.lesson,
    ]);
    wire.mockImplementation(async (url) =>
      String(url).includes('api.resend.com')
        ? new Response(null, { status: 503 })
        : Response.json({ ok: true }),
    );
    const work = await draft('b');
    await work.publish({ title: '  A <B> & C\r\n题  ', icon: '🧑‍💻' });
    await dispatchHomeworkEmail(resendHomeworkEmail('fake'));
    await deliver();
    const attempts = delivery === 'both' ? 2 : 1;
    expect(wire).toHaveBeenCalledTimes(attempts);
    for (const [, init] of wire.mock.calls) {
      const { text, html, homeworkLessonDate } = JSON.parse(String(init?.body));
      expect(text).toContain('🧑‍💻 A <B> & C 题');
      if (html) {
        expect(html).toContain('🧑‍💻 A &lt;B&gt; &amp; C 题');
        expect(html).not.toContain('A <B>');
      }
      expect(text).toContain('Lesson date: 9 January 2020');
      expect(text).toContain(`/portal/lessons/${a.lesson}?tab=homework`);
      expect(text).not.toContain('https://homework.eslpipeline.com');
      expect(homeworkLessonDate).toBeUndefined();
    }
    const expireLease = async (jobId = work.id) => {
      await sql(
        "UPDATE homework_email_outbox SET due_at=now() WHERE job_id=$1 AND status='pending'",
        [jobId],
      );
      await sql("UPDATE learner_notices SET due_at=now() WHERE job_id=$1 AND status='pending'", [
        jobId,
      ]);
    };
    const initialEmail = wire.mock.calls.find(([url]) =>
      String(url).includes('api.resend.com'),
    )?.[1];
    await set("notice_language='ru'");
    await expireLease();
    await dispatchHomeworkEmail(resendHomeworkEmail('fake'));
    await deliver();
    expect(wire).toHaveBeenCalledTimes(attempts + 1);
    const retriedEmail = wire.mock.calls.at(-1)?.[1];
    expect(retriedEmail?.body).toBe(initialEmail?.body);
    expect(retriedEmail?.headers).toEqual(initialEmail?.headers);

    await sql("UPDATE student_lessons SET status='no_show' WHERE id=$1", [a.lesson]);
    await expireLease();
    await dispatchHomeworkEmail(resendHomeworkEmail('fake'));
    await deliver();
    expect(wire).toHaveBeenCalledTimes(attempts + 1);

    const correction = await draft('c', work.id);
    await correction.publish({ title: 'Another published title', icon: '🌦️' });
    await set('detailed_notice_grant=NULL');
    await set('detailed_notice_grant=gen_random_uuid()');
    // Withdrawn before any attempt: the correction still arrives, plain, despite the new grant.
    await dispatchHomeworkEmail(resendHomeworkEmail('fake'));
    await deliver();
    const plain = wire.mock.calls.slice(attempts + 1);
    expect(plain).toHaveLength(attempts);
    for (const [, init] of plain)
      expect(String(init?.body)).not.toMatch(
        new RegExp(`Another published title|🌦️|9 января|${a.lesson}`),
      );
    const plainEmail = plain.find(([url]) => String(url).includes('api.resend.com'))?.[1];
    wire.mockImplementation(async () => Response.json({ ok: true }));
    await expireLease(correction.id);
    await dispatchHomeworkEmail(resendHomeworkEmail('fake'));
    await deliver();
    expect(wire).toHaveBeenCalledTimes(attempts * 2 + 2);
    expect(wire.mock.calls.at(-1)?.[1]?.body).toBe(plainEmail?.body);
    expect(wire.mock.calls.at(-1)?.[1]?.headers).toEqual(plainEmail?.headers);
  },
);

it('freezes payment details across account and ledger changes and honors a withdrawn grant', async () => {
  const { a, sql, set, notices, deliver, wire } = await noticeFixture();
  vi.stubEnv('STUDENT_DETAILED_NOTICES_ENABLED', 'true');
  await set('payment_notifications=true');
  const server = Fastify();
  await server.register(cookie);
  registerStudentNoticePreferences(server);
  const token = randomBytes(32).toString('base64url');
  await portalStore.startSession(a.identity, token);
  const change = async (payload: object) => {
    const response = await server.inject({
      method: 'PUT',
      url: '/account/notice-content',
      cookies: { [sessionCookie]: token },
      payload,
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  try {
    const payment = { amountMinor: 12345, currency: 'USD' };
    const pay = () => recordStudentPayment(a.workspace, a.student, payment);
    await pay();
    expect(await change({ language: 'en', detailed: true })).toMatchObject({
      language: 'en',
      timeZone: null,
      detailed: true,
    });
    await deliver();
    expect(String(wire.mock.calls[0]![1]?.body)).not.toContain('USD');
    wire.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const surface = await addStudentPackage(a.workspace, a.student, { lessons: 2, payment });
    await deliver();
    const attempted = String(wire.mock.calls[1]![1]?.body);
    expect(attempted).toContain('123.45 USD');
    expect(attempted).toContain(
      `Lesson balance: ${surface.creditSummary.remaining} (when this notice was prepared)`,
    );

    await change({ language: 'ru', timeZone: 'Asia/Tokyo' });
    await adjustStudentCredits(a.workspace, a.student, { quantityDelta: -3 });
    await sql("UPDATE learner_notices SET due_at=now() WHERE status='pending'");
    await deliver();
    expect(wire.mock.calls[2]![1]?.body).toBe(attempted);

    wire.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await pay();
    await deliver();
    const attempts = wire.mock.calls.length;
    await change({ detailed: false });
    await change({ detailed: true });
    await sql("UPDATE learner_notices SET due_at=now() WHERE status='pending'");
    await deliver();
    expect(await notices()).toEqual([
      'payment email accepted',
      'payment email accepted',
      'payment email suppressed',
    ]);
    expect(wire).toHaveBeenCalledTimes(attempts);

    // Never attempted: withdrawing the grant or turning details off leaves the plain notice.
    await pay();
    await change({ detailed: false });
    await change({ detailed: true });
    await deliver();
    await pay();
    vi.stubEnv('STUDENT_DETAILED_NOTICES_ENABLED', 'false');
    await deliver();
    const plain = wire.mock.calls.slice(attempts).map(([, init]) => String(init?.body));
    expect(plain).toHaveLength(2);
    for (const body of plain) {
      expect(body).toContain('tab=payments');
      expect(body).not.toMatch(/USD|123\.45/);
    }
  } finally {
    await server.close();
  }
});

it('uses one place by default and two only when chosen, where a lost bot reply never adds email', async () => {
  const { a, draft, set, bot, notices, rows, deliver, wire } = await noticeFixture();
  await bot();
  await set('payment_notifications=true,homework_email_enabled=true');
  const pay = () =>
    recordStudentPayment(a.workspace, a.student, { amountMinor: 100, currency: 'USD' });
  wire.mockRejectedValueOnce(new Error('lost response'));
  await pay();
  await deliver();
  await deliver();
  expect(await notices()).toEqual(['payment telegram unknown']);
  expect(wire).toHaveBeenCalledTimes(1);

  await set("notice_delivery='both'");
  wire.mockImplementation(async (url) => {
    if (String(url).includes('telegram')) throw new Error('lost response');
    return Response.json({});
  });
  await pay();
  await deliver();
  expect((await notices()).slice(1)).toEqual([
    'payment email accepted',
    'payment telegram unknown',
  ]);
  const work = await draft('b');
  await work.publish();
  const mail = vi.fn().mockResolvedValue('accepted');
  await dispatchHomeworkEmail(mail);
  await deliver();
  expect(await rows()).toEqual([{ job_id: work.id, status: 'unknown' }]);
  expect(await notices()).toContain('homework email accepted');
  expect(mail).not.toHaveBeenCalled();

  await set("notice_delivery='email'");
  wire.mockClear();
  await pay();
  await (await draft('c', work.id)).publish();
  await dispatchHomeworkEmail(mail);
  await deliver();
  expect(mail).toHaveBeenCalledTimes(1);
  expect(wire.mock.calls.map(([url]) => url)).toEqual(['https://api.resend.com/emails']);
});

it('reminds once a day ahead, follows a moved lesson and adds the last hour only by choice', async () => {
  const { a, sql, set, notices, deliver, wire } = await noticeFixture();
  const grant = randomUUID(),
    connection = randomUUID(),
    binding = randomUUID();
  await sql(
    `INSERT INTO google_oauth_grants(id,workspace_id,authorizing_user_id,issuer,subject,client_id,google_email,granted_scopes,refresh_credential)
     VALUES($1,$2,$3,'https://accounts.google.com',$1::uuid::text,'fixture','t@x.test','{}','{}')`,
    [grant, a.workspace, a.user],
  );
  await sql(
    `INSERT INTO workspace_calendar_connections(id,workspace_id,grant_id,calendar_id,calendar_name,calendar_timezone,status,last_synced_at)
     VALUES($1,$2,$3,$4,'Fixture','UTC','connected',now())`,
    [connection, a.workspace, grant, connection + '@example.test'],
  );
  await sql(
    `INSERT INTO calendar_schedule_bindings(id,workspace_id,student_id,connection_id,provider_event_id,kind,association_marker)
     VALUES($1,$2,$3,$4,'event','one_off',$1::uuid::text)`,
    [binding, a.workspace, a.student, connection],
  );
  await sql(
    `INSERT INTO calendar_lesson_bindings(lesson_id,schedule_binding_id,connection_id,provider_event_id,provider_status)
     VALUES($1,$2,$3,'event','confirmed')`,
    [a.upcoming, binding, connection],
  );
  const move = (ahead: string) =>
    sql('UPDATE student_lessons SET starts_at=now()+$2::interval WHERE id=$1', [a.upcoming, ahead]);
  const check = async () => {
    await Promise.all([planLessonReminders(), planLessonReminders()]);
    await deliver();
  };
  await move('23 hours 50 minutes');
  await check();
  expect(await notices()).toEqual([]);
  await set('lesson_reminders=true');
  await move('25 hours');
  await check();
  expect(await notices()).toEqual([]);

  await move('23 hours 50 minutes');
  // A series change that Google already has but ESL could not apply leaves the old time in doubt.
  const doubt = (code: string | null) =>
    sql('UPDATE calendar_schedule_bindings SET attention_code=$2 WHERE id=$1', [binding, code]);
  await doubt('protected_series_changed');
  await check();
  await doubt(null);
  const refresh = randomUUID();
  await sql(
    `INSERT INTO calendar_operations(id,workspace_id,connection_id,connection_generation,student_id,
       authority_policy,kind,idempotency_key,request_hash,request_payload,state)
     SELECT $1,workspace_id,id,generation,$3,'workspace_service','refresh',$1::uuid::text,'fixture',
       jsonb_build_object('bindingId',$4::text),'retry_wait'
     FROM workspace_calendar_connections WHERE id=$2`,
    [refresh, connection, a.student, binding],
  );
  await check();
  await sql("UPDATE calendar_operations SET state='needs_review' WHERE id=$1", [refresh]);
  await check();
  expect(await notices()).toEqual([]);
  const settle = (state: string) =>
    sql('UPDATE calendar_operations SET state=$2 WHERE id=$1', [refresh, state]);
  await settle('succeeded');
  await planLessonReminders();
  await settle('retry_wait');
  await deliver();
  expect(await notices()).toEqual(['reminder email pending']);
  await settle('succeeded');
  // Moved after the reminder was queued: the old one is dropped, the new time gets its own.
  await move('3 days');
  await check();
  expect(await notices()).toEqual(['reminder email suppressed']);
  await move('23 hours 40 minutes');
  await check();
  await check();
  expect((await notices()).slice(1)).toEqual(['reminder email accepted']);
  expect(wire).toHaveBeenCalledTimes(1);

  // Late workers and a disconnected calendar stay quiet, and an hour ahead is a separate choice.
  await move('20 hours');
  await check();
  await move('50 minutes');
  await check();
  expect(wire).toHaveBeenCalledTimes(1);
  await set('soon_reminder=true');
  await sql("UPDATE workspace_calendar_connections SET status='reconnect_required' WHERE id=$1", [
    connection,
  ]);
  await check();
  expect(wire).toHaveBeenCalledTimes(1);
  await sql("UPDATE workspace_calendar_connections SET status='connected' WHERE id=$1", [
    connection,
  ]);
  await check();
  await check();
  expect(wire).toHaveBeenCalledTimes(2);
  expect((await notices()).at(-1)).toBe('reminder_soon email accepted');
});
