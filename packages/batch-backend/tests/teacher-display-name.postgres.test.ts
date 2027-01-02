import './support/bootstrap-pg-test-env.js';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { dispatchLearnerNotice } from '../src/application/portal-notices.js';
import {
  getBusinessSettings,
  updateBusinessSettings,
} from '../src/application/teacher-business-dashboard.js';
import { portalTokenHash } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';

const connectionString = process.env.BATCH_BACKEND_TEST_PG?.trim();
const describePg = connectionString ? describe : describe.skip;

const q = (sql: string, params: unknown[] = []) => withPgClient((db) => db.query(sql, params));

describePg('teacher display name real Postgres race, tenant isolation, and frozen retry', () => {
  const createdWorkspaces: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdWorkspaces.length) {
      await q('DELETE FROM student_portal_enrollments WHERE workspace_id = ANY($1::uuid[])', [
        createdWorkspaces,
      ]);
      await q('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [createdWorkspaces]);
    }
    await closePgPool();
  });

  async function seedWorkspace(name: string) {
    const workspaceId = randomUUID();
    createdWorkspaces.push(workspaceId);
    await q('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [workspaceId, name]);
    return workspaceId;
  }

  async function seedEnrollmentAndPendingNotice(
    workspaceId: string,
    email: string,
    language: 'ru' | 'en' = 'en',
  ) {
    const studentId = randomUUID();
    const enrollmentId = randomUUID();
    const noticeId = randomUUID();
    const lessonId = randomUUID();
    const startsAt = new Date(Date.now() + 48 * 3600 * 1000);

    await q('INSERT INTO students (id, student, workspace_id) VALUES ($1, $2, $3)', [
      studentId,
      `Synthetic ${studentId.slice(0, 8)}`,
      workspaceId,
    ]);
    await q(
      `INSERT INTO student_lessons (id, student_id, workspace_id, starts_at, timezone, duration_minutes, status, consumes_credit)
       VALUES ($1, $2, $3, $4, 'UTC', 50, 'scheduled', true)`,
      [lessonId, studentId, workspaceId, startsAt],
    );
    await q(
      `INSERT INTO student_portal_enrollments (
         id, student_id, workspace_id, email, verified_email, code_verified_at,
         notice_language, notice_time_zone, schedule_notifications, notice_delivery
       ) VALUES ($1, $2, $3, $4, $4, now(), $5, 'UTC', true, 'email')`,
      [enrollmentId, studentId, workspaceId, email, language],
    );
    await q(
      `INSERT INTO learner_notices (
         id, enrollment_id, kind, lesson_id, starts_at, duration_minutes,
         channel, recipient_hash, status, due_at
       ) VALUES ($1, $2, 'booked', $3, $4, 50, 'email', $5, 'pending', now() - interval '1 minute')`,
      [noticeId, enrollmentId, lessonId, startsAt, portalTokenHash(email)],
    );
    return { studentId, enrollmentId, noticeId };
  }

  it('never restores a cleared teacherDisplayName across 40 concurrent partial updates in Postgres', async () => {
    const ws = await seedWorkspace('Concurrent Race Workspace');
    const timezones = ['Asia/Bangkok', 'Europe/Berlin', 'America/New_York', 'UTC'];

    for (let i = 0; i < 40; i += 1) {
      await updateBusinessSettings(ws, { teacherDisplayName: `Teacher ${i}` });
      const nextTimezone = timezones[i % timezones.length]!;
      const nextHorizon = 30 + (i % 30);

      await Promise.all([
        updateBusinessSettings(ws, { teacherDisplayName: null }),
        updateBusinessSettings(ws, { timezone: nextTimezone, forecastHorizonDays: nextHorizon }),
      ]);

      const finalSettings = await getBusinessSettings(ws);
      expect(finalSettings.teacherDisplayName).toBeNull();
      expect(finalSettings.timezone).toBe(nextTimezone);
      expect(finalSettings.forecastHorizonDays).toBe(nextHorizon);
    }

    // Invisible-only strings normalize to NULL in Postgres; real Unicode persists.
    const invisible = await updateBusinessSettings(ws, { teacherDisplayName: '\u200b\u3164' });
    expect(invisible.teacherDisplayName).toBeNull();

    const unicode = await updateBusinessSettings(ws, { teacherDisplayName: '김민수' });
    expect(unicode.teacherDisplayName).toBe('김민수');
  });

  it('isolates attribution across tenants, preserves frozen retry payload after rename/clear, and never resends accepted rows', async () => {
    process.env.STUDENT_PORTAL_ENABLED = 'true';
    process.env.STUDENT_BOOKING_NOTICES_ENABLED = 'true';
    process.env.STUDENT_PORTAL_ALLOWED_EMAILS = '*';

    const wsA = await seedWorkspace('Tenant A');
    const wsB = await seedWorkspace('Tenant B');
    await updateBusinessSettings(wsA, { teacherDisplayName: 'Tenant A Tutor' });
    await updateBusinessSettings(wsB, { teacherDisplayName: null });

    const { noticeId: noticeA } = await seedEnrollmentAndPendingNotice(
      wsA,
      `learner-a-${randomUUID().slice(0, 8)}@synthetic.test`,
      'en',
    );
    const { noticeId: noticeB } = await seedEnrollmentAndPendingNotice(
      wsB,
      `learner-b-${randomUUID().slice(0, 8)}@synthetic.test`,
      'en',
    );

    const sent: Array<{ idempotencyKey: string; to: string[]; subject: string; text: string }> = [];
    let failFirstA = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          to: string[];
          subject: string;
          text: string;
        };
        const idempotencyKey = headers['Idempotency-Key'] ?? '';
        sent.push({ idempotencyKey, to: body.to, subject: body.subject, text: body.text });
        if (idempotencyKey === `notice/${noticeA}` && failFirstA) {
          failFirstA = false;
          return new Response(null, { status: 503 });
        }
        return new Response(JSON.stringify({ id: 'synthetic-ok' }), { status: 200 });
      }),
    );

    // Drain both notices (noticeA fails with 503 and stays pending with frozen email_content; noticeB is accepted).
    expect(await dispatchLearnerNotice('synthetic-resend-key')).toBe(true);
    expect(await dispatchLearnerNotice('synthetic-resend-key')).toBe(true);

    // Rename/clear Tenant A AFTER noticeA was frozen on first attempt.
    await updateBusinessSettings(wsA, { teacherDisplayName: null });
    await q("UPDATE learner_notices SET due_at = now() - interval '1 minute' WHERE id = $1", [
      noticeA,
    ]);

    // Retry noticeA: must resend the exact frozen payload with the same idempotency key.
    expect(await dispatchLearnerNotice('synthetic-resend-key')).toBe(true);
    // Nothing else pending: accepted noticeB and accepted noticeA are never resent.
    expect(await dispatchLearnerNotice('synthetic-resend-key')).toBe(false);

    const aCalls = sent.filter((item) => item.idempotencyKey === `notice/${noticeA}`);
    const bCalls = sent.filter((item) => item.idempotencyKey === `notice/${noticeB}`);

    expect(aCalls).toHaveLength(2);
    expect(aCalls[0]!.subject).toBe('Lesson booked — Tenant A Tutor');
    expect(aCalls[0]!.text).toContain('Teacher: Tenant A Tutor');
    expect(aCalls[1]).toEqual(aCalls[0]);

    expect(bCalls).toHaveLength(1);
    expect(bCalls[0]!.subject).toBe('Lesson booked');
    expect(bCalls[0]!.text).not.toContain('Tenant A Tutor');
    expect(bCalls[0]!.text).not.toContain('Teacher:');
  });
});
