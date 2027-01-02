import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderTeacherNotice } from '../src/domain/teacher-notice-content.js';
import { registerBusinessRoutes } from '../src/transport/extended-routes/business-routes.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('domain/teacher-notice-content', () => {
  it('renders booking, reschedule (old->new), cancellation, and late request notices with safe links and no learner PII leakage', () => {
    const start = new Date('2027-01-15T07:00:00.000Z');
    const prev = new Date('2027-01-14T09:00:00.000Z');

    const booked = renderTeacherNotice({
      kind: 'booked',
      language: 'en',
      timeZone: 'Asia/Bangkok',
      studentId: 'student-1',
      learnerDisplayName: 'Alice\u202e <script>alert(1)</script>',
      startsAt: start,
      durationMinutes: 60,
      appBaseUrl: 'https://app.eslpipeline.com',
    });
    expect(booked.subject).toContain('New lesson booked: Alice <script>alert(1)</script>');
    expect(booked.text).toContain('15 January 2027');
    expect(booked.text).toContain('14:00');
    expect(booked.text).toContain('Duration: 60 min');
    expect(booked.text).toContain(
      'https://app.eslpipeline.com/students/student-1/schedule-billing',
    );
    expect(booked.text).toContain('https://app.eslpipeline.com/business/settings');
    expect(booked.html).not.toContain('<script>');
    expect(booked.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const movedRu = renderTeacherNotice({
      kind: 'moved',
      language: 'ru',
      timeZone: 'Asia/Bangkok',
      studentId: 'student-1',
      learnerDisplayName: 'Анна Петрова',
      startsAt: start,
      previousStartsAt: prev,
      durationMinutes: 50,
    });
    expect(movedRu.subject).toBe('Урок перенесён: Анна Петрова');
    expect(movedRu.text).toContain('Было:');
    expect(movedRu.text).toContain('Стало:');
    expect(movedRu.text).toContain('16:00');
    expect(movedRu.text).toContain('14:00');
    expect(movedRu.text).toContain('Длительность: 50 мин');

    const canceledUtc = renderTeacherNotice({
      kind: 'canceled',
      language: 'en',
      timeZone: null,
      studentId: 'student-1',
      learnerDisplayName: 'Alice',
      startsAt: start,
      durationMinutes: 60,
    });
    expect(canceledUtc.subject).toBe('Lesson canceled: Alice');
    expect(canceledUtc.text).toContain('Shown in UTC');

    const lateCancel = renderTeacherNotice({
      kind: 'cancel_requested',
      language: 'en',
      timeZone: 'UTC',
      studentId: 'student-1',
      learnerDisplayName: 'Alice',
      startsAt: start,
      durationMinutes: 60,
    });
    expect(lateCancel.subject).toBe('Late cancellation request: Alice');
    expect(lateCancel.text).toContain('needs your review');
    expect(lateCancel.text).toContain('https://app.eslpipeline.com/business/calendar');
  });
});

describe('transport/business-routes teacher notification preferences validation', () => {
  it('rejects empty or unknown preference payloads with 400 validation_failed', async () => {
    const app = Fastify();
    registerBusinessRoutes(app, {
      authenticate: async (req: Record<string, unknown>) => {
        Object.assign(req, { user: { id: 'test-user-id' } });
      },
    } as unknown as Parameters<typeof registerBusinessRoutes>[1]);
    const emptyRes = await app.inject({
      method: 'PUT',
      url: '/business/notifications/preferences',
      payload: {},
    });
    expect(emptyRes.statusCode).toBe(400);
    expect(emptyRes.json()).toMatchObject({ error: 'validation_failed' });

    const unknownFieldRes = await app.inject({
      method: 'PUT',
      url: '/business/notifications/preferences',
      payload: { bookingEnabled: true, recipientEmail: 'attacker@example.test' },
    });
    expect(unknownFieldRes.statusCode).toBe(400);
    expect(unknownFieldRes.json()).toMatchObject({ error: 'validation_failed' });
    await app.close();
  });
});
