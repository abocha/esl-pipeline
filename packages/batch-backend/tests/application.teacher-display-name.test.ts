import type { PoolClient } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  withPgClient: vi.fn(),
  calendarTransaction: vi.fn(),
  sendNoticeEmail: vi.fn(),
  sendStudentTelegram: vi.fn(),
  botAvailable: vi.fn(),
  permitted: vi.fn(),
}));

vi.mock('../src/infrastructure/db.js', () => ({
  withPgClient: mocks.withPgClient,
  withSanitizedPgLogging: async <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock('../src/domain/calendar-repository.js', () => ({
  calendarTransaction: mocks.calendarTransaction,
}));

vi.mock('../src/infrastructure/learner-notice-email.js', () => ({
  sendNoticeEmail: mocks.sendNoticeEmail,
}));

vi.mock('../src/infrastructure/student-telegram.js', () => ({
  botAvailable: mocks.botAvailable,
  sendStudentTelegram: mocks.sendStudentTelegram,
}));

vi.mock('../src/domain/portal-access.js', () => ({
  noticeTargets: () => '',
  permitted: mocks.permitted,
}));

import { dispatchLearnerNotice } from '../src/application/portal-notices.js';
import {
  getBusinessSettings,
  updateBusinessSettings,
} from '../src/application/teacher-business-dashboard.js';
import { portalTokenHash } from '../src/domain/student-portal-store.js';

describe('teacher display name persistence and tenant-scoped notice dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STUDENT_PORTAL_ENABLED = 'true';
    process.env.STUDENT_BOOKING_NOTICES_ENABLED = 'true';
    mocks.botAvailable.mockReturnValue(true);
    mocks.permitted.mockReturnValue(true);
    mocks.sendNoticeEmail.mockResolvedValue('accepted');
    mocks.sendStudentTelegram.mockResolvedValue('accepted');
  });

  it('isolates teacherDisplayName per workspace, preserves it on partial update, and clears on null', async () => {
    const store = new Map<string, { teacher_display_name: string | null }>();
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO workspace_business_settings (workspace_id)')) {
          const ws = String(params[0]);
          if (!store.has(ws)) store.set(ws, { teacher_display_name: null });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO workspace_business_settings (')) {
          const ws = String(params[0]);
          const existing = store.get(ws) ?? { teacher_display_name: null };
          const hasTeacherDisplayName = Boolean(params[19]);
          store.set(ws, {
            teacher_display_name: hasTeacherDisplayName
              ? ((params[9] as string | null) ?? null)
              : existing.teacher_display_name,
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM workspace_business_settings')) {
          const ws = String(params[0]);
          const row = store.get(ws);
          return {
            rows: [
              {
                workspace_id: ws,
                default_currency: 'USD',
                default_lesson_rate_minor: 0,
                default_lesson_duration_minutes: 60,
                timezone: 'UTC',
                forecast_horizon_days: 45,
                no_show_rate_basis_points: 0,
                cancellation_rate_basis_points: 0,
                top_up_threshold: 2,
                teacher_display_name: row?.teacher_display_name ?? null,
                updated_at: new Date('2027-01-02T00:00:00Z'),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as PoolClient;

    mocks.withPgClient.mockImplementation(async (fn: (c: PoolClient) => Promise<unknown>) =>
      fn(client),
    );

    const wsA = '11111111-1111-4111-8111-111111111111';
    const wsB = '22222222-2222-4222-8222-222222222222';

    const updatedA = await updateBusinessSettings(wsA, {
      teacherDisplayName: '  Ольга   Смирнова  ',
    });
    expect(updatedA.teacherDisplayName).toBe('Ольга Смирнова');

    const settingsB = await getBusinessSettings(wsB);
    expect(settingsB.teacherDisplayName).toBeNull();

    const partialA = await updateBusinessSettings(wsA, { forecastHorizonDays: 60 });
    expect(partialA.teacherDisplayName).toBe('Ольга Смирнова');

    const clearedA = await updateBusinessSettings(wsA, { teacherDisplayName: null });
    expect(clearedA.teacherDisplayName).toBeNull();
  });

  it('joins workspace_business_settings on e.workspace_id and applies tenant-specific attribution or fallback', async () => {
    const queries: string[] = [];
    const recipient = 'learner-a@example.test';
    const recipientHash = portalTokenHash(recipient);

    const makeRow = (overrides: Record<string, unknown>) => ({
      id: 'notice-1',
      kind: 'booked',
      channel: 'email',
      recipient_hash: recipientHash,
      enrollment_id: 'enr-1',
      job_id: null,
      email: recipient,
      student_id: 'student-1',
      recipient,
      current: true,
      detail_granted: true,
      detailed_notice_grant: null,
      notice_language: 'en',
      notice_time_zone: 'UTC',
      starts_at: null,
      previous_starts_at: null,
      duration_minutes: null,
      payment_balance: null,
      amount_minor: null,
      currency: null,
      email_content: null,
      homework_display: null,
      first_attempt_at: null,
      teacher_display_name: 'Tenant A Teacher',
      ...overrides,
    });

    // Tenant A (named teacher)
    mocks.calendarTransaction.mockImplementationOnce(
      async (fn: (db: PoolClient) => Promise<unknown>) =>
        fn({
          query: vi.fn(async (sql: string) => {
            queries.push(sql);
            if (sql.includes('FROM learner_notices n')) return { rows: [makeRow({})], rowCount: 1 };
            return { rows: [], rowCount: 1 };
          }),
        } as unknown as PoolClient),
    );
    mocks.calendarTransaction.mockImplementationOnce(
      async (fn: (db: PoolClient) => Promise<unknown>) =>
        fn({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as PoolClient),
    );

    expect(await dispatchLearnerNotice('resend-test-key')).toBe(true);
    expect(
      queries.some((sql) =>
        sql.includes(
          'LEFT JOIN workspace_business_settings wbs ON wbs.workspace_id=e.workspace_id',
        ),
      ),
    ).toBe(true);
    expect(mocks.sendNoticeEmail).toHaveBeenCalledWith(
      'resend-test-key',
      'notice/notice-1',
      recipient,
      expect.objectContaining({
        subject: 'Lesson booked — Tenant A Teacher',
        text: expect.stringContaining('Teacher: Tenant A Teacher'),
      }),
    );

    // Tenant B (no teacher display name -> fallback without Tenant A leakage)
    mocks.sendNoticeEmail.mockClear();
    mocks.calendarTransaction.mockImplementationOnce(
      async (fn: (db: PoolClient) => Promise<unknown>) =>
        fn({
          query: vi.fn(async (sql: string) => {
            if (sql.includes('FROM learner_notices n')) {
              return {
                rows: [makeRow({ id: 'notice-2', teacher_display_name: null })],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 1 };
          }),
        } as unknown as PoolClient),
    );
    mocks.calendarTransaction.mockImplementationOnce(
      async (fn: (db: PoolClient) => Promise<unknown>) =>
        fn({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as PoolClient),
    );

    expect(await dispatchLearnerNotice('resend-test-key')).toBe(true);
    expect(mocks.sendNoticeEmail).toHaveBeenCalledWith(
      'resend-test-key',
      'notice/notice-2',
      recipient,
      expect.objectContaining({
        subject: 'Lesson booked',
      }),
    );
    const tenantBEmail = mocks.sendNoticeEmail.mock.calls[0]?.[3] as { text: string };
    expect(tenantBEmail.text).not.toContain('Tenant A Teacher');
    expect(tenantBEmail.text).not.toContain('Teacher:');

    // Frozen email_content on retry is never overwritten by a later teacher display name change
    mocks.sendNoticeEmail.mockClear();
    const frozenPayload = { subject: 'Lesson booked', text: 'Frozen historical notice' };
    mocks.calendarTransaction.mockImplementationOnce(
      async (fn: (db: PoolClient) => Promise<unknown>) =>
        fn({
          query: vi.fn(async (sql: string) => {
            if (sql.includes('FROM learner_notices n')) {
              return {
                rows: [
                  makeRow({
                    id: 'notice-3',
                    teacher_display_name: 'Renamed Later',
                    email_content: frozenPayload,
                    first_attempt_at: new Date('2027-01-02T00:00:00Z'),
                  }),
                ],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 1 };
          }),
        } as unknown as PoolClient),
    );
    mocks.calendarTransaction.mockImplementationOnce(
      async (fn: (db: PoolClient) => Promise<unknown>) =>
        fn({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as PoolClient),
    );

    expect(await dispatchLearnerNotice('resend-test-key')).toBe(true);
    expect(mocks.sendNoticeEmail).toHaveBeenCalledWith(
      'resend-test-key',
      'notice/notice-3',
      recipient,
      frozenPayload,
    );
  });
});
