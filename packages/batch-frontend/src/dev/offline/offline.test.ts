import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFrontendSandboxApiAdapter } from '../frontend-sandbox-api';
import { createOfflineAdapter } from './adapter';
import { installSandbox } from './install';
import { loadOffline, resetOffline, withOffline } from './state';

vi.mock('../frontend-sandbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../frontend-sandbox')>()),
  isFrontendSandboxEnabled: () => true,
}));

const realFetch = vi.fn(async () => new Response('real'));
const original = { fetch: window.fetch, Date: window.Date };
window.fetch = realFetch as typeof fetch;
await installSandbox();

afterAll(() => {
  window.fetch = original.fetch;
  window.Date = original.Date;
});

const openTutor = () =>
  createOfflineAdapter(createFrontendSandboxApiAdapter(), createFrontendSandboxApiAdapter());
const ask = async (tutor: AxiosAdapter, method: string, url: string, body?: unknown) =>
  (
    await tutor({
      method,
      url: `/api${url}`,
      data: body === undefined ? undefined : JSON.stringify(body),
      headers: {},
    } as InternalAxiosRequestConfig)
  ).data;
const learner = async (path: string, body?: unknown) => {
  const response = await fetch(`/api/student/${path}`, {
    method: body ? 'POST' : 'GET',
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
};
const skip = (ms: number) =>
  withOffline((state) => {
    state.clockOffset += ms;
    vi.setSystemTime(Date.now() + ms);
  });

describe('offline sandbox', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T03:30:00Z'));
    resetOffline('working');
    realFetch.mockClear();
  });

  it('carries one booking between the learner and the tutor, across reloads', async () => {
    const { data: before } = await learner('booking');
    const request = { key: crypto.randomUUID(), action: 'book', startsAt: before.slots[0] };
    expect(await learner('booking', request)).toMatchObject({
      status: 202,
      data: { state: 'pending' },
    });
    // Asking again with the same key must not make a second lesson.
    await learner('booking', request);
    await skip(2000);

    const schedule = await ask(openTutor(), 'get', '/business/schedule');
    const booked = schedule.lessons.filter(
      (lesson: { startsAt: string }) => lesson.startsAt === request.startsAt,
    );
    expect(booked).toHaveLength(1);
    expect((await learner('booking')).data.slots).not.toContain(request.startsAt);

    await ask(
      openTutor(),
      'post',
      `/workspaces/w/students/student-alex/calendar/lessons/${booked[0].id}/cancel`,
      { expectedStartsAt: request.startsAt },
    );
    await skip(2000);
    const home = (await learner('home')).data;
    expect(home.lessons.find((lesson: { id: string }) => lesson.id === booked[0].id)).toMatchObject(
      { status: 'canceled' },
    );
    expect((await learner('booking')).data.slots).toContain(request.startsAt);
  });

  it('keeps a late change for the tutor instead of moving the lesson', async () => {
    const { lessons } = (await learner('booking')).data;
    const reply = await learner('booking', {
      key: crypto.randomUUID(),
      action: 'cancel',
      lessonId: lessons[0].id,
      expectedStartsAt: lessons[0].startsAt,
    });
    expect(reply.data.state).toBe('review');
    await skip(2000);
    const { reviews } = await ask(openTutor(), 'get', '/students/student-alex/portal-booking');
    expect(reviews).toHaveLength(1);
    const lesson = await ask(openTutor(), 'get', `/students/student-alex/lessons/${lessons[0].id}`);
    expect(lesson.status).toBe('scheduled');
  });

  it('restores an added learner and closes the portal when access is revoked', async () => {
    const student = await ask(openTutor(), 'post', '/students', { student: 'Daria' });
    const access = await ask(openTutor(), 'post', `/students/${student.id}/portal-access`, {
      action: 'grant',
      email: 'daria@example.test',
    });
    await learner('logout', {});
    await learner('auth/email/request', { email: 'daria@example.test' });
    const { code } = loadOffline().signInCode!;
    expect((await learner('auth/email/verify', { email: 'daria@example.test', code })).status).toBe(
      204,
    );
    expect((await learner('home')).data.lessons).toEqual([]);
    // A new adapter is what a page reload gives the tutor app.
    const surface = await ask(openTutor(), 'get', `/students/${student.id}/surfaces/overview`);
    expect(surface.scheduleBilling.studentId).toBe(student.id);
    await ask(openTutor(), 'post', `/students/${student.id}/portal-access`, {
      action: 'revoke',
      id: access.enrollment.id,
    });
    expect((await learner('home')).status).toBe(401);
  });

  it('sends nothing to another site or to an unknown backend route', async () => {
    await expect(fetch('https://api.eslpipeline.com/students')).rejects.toThrow();
    expect((await fetch('/api/anything')).status).toBe(404);
    expect(() => new XMLHttpRequest().open('GET', 'https://www.googleapis.com/calendar')).toThrow();
    expect(window.open('https://calendar.google.com')).toBeNull();
    expect(realFetch).not.toHaveBeenCalled();
  });
});
