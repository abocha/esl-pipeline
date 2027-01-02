import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { canShareAssignment } from '../../ui/minimal/MinimalAssignment.confirmation';
import {
  buildAssignmentCorrectionRequest,
  isValidAssignmentPublicationParent,
} from '../../ui/minimal/MinimalAssignment.correction';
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

  it('distinguishes stale edits from taken names through the teacher API across reloads', async () => {
    const { default: client } = await import('../../utils/api-client');
    const api = await import('../../utils/api');
    const previous = client.defaults.adapter;
    try {
      client.defaults.adapter = openTutor();
      const id = 'student-alex';
      const before = await api.getStudentProfile(id);
      const expected = { displayName: before.student, aliases: [] };
      const update = { expected, displayName: 'Александр', aliases: ['Саша'] };
      expect(await api.saveStudentSettings(id, update)).toBe('saved');
      client.defaults.adapter = openTutor();
      expect(
        await api.saveStudentSettings(id, {
          expected,
          displayName: before.student,
          aliases: ['Sasha'],
        }),
      ).toBe('stale');
      expect((await api.listStudents({ q: 'сАША' })).items).toMatchObject([
        { id, displayName: update.displayName, student: before.student },
      ]);
      const options = await api.fetchStudentOptions();
      expect(options.students).toContainEqual({
        id,
        name: update.displayName,
        originalName: before.student,
        aliases: update.aliases,
      });
      const fresh = await api.getStudentProfile(id);
      await expect(
        api.saveStudentSettings(id, {
          displayName: 'Cora Preview',
          aliases: [],
          expected: { displayName: fresh.displayName!, aliases: fresh.aliases! },
        }),
      ).rejects.toThrow('already in use');
      const overview = await api.getStudentOverviewSurface(id);
      expect(overview.lifetimeTotals?.completedLessons).toBe(
        loadOffline().lessons.filter((l) => l.studentId === id && l.status === 'completed').length,
      );
      expect(realFetch).not.toHaveBeenCalled();
    } finally {
      client.defaults.adapter = previous;
    }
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

  const calendarPath = '/workspaces/offline/calendar';
  const waiting = async () =>
    (await ask(openTutor(), 'get', `${calendarPath}/learner-requests`)).requests;
  const book = async (startsAt: string) => {
    await learner('booking', { key: crypto.randomUUID(), action: 'book', startsAt });
    await skip(2000);
  };

  it('dismisses a request that never reached Google, and never one that was sent', async () => {
    const { slots } = (await learner('booking')).data;
    await withOffline((state) => {
      state.faults.takeNextSlot = true;
    });
    const lessons = loadOffline().lessons;
    await book(slots[0]);
    const [refused] = await waiting();
    expect(refused).toMatchObject({
      errorCode: 'slot_unavailable',
      canDismiss: true,
      canRetry: true,
    });
    await ask(openTutor(), 'post', `${calendarPath}/learner-requests/${refused.id}/dismiss`);
    expect(await waiting()).toEqual([]);
    expect(loadOffline().lessons).toEqual(lessons);
    expect((await learner('booking')).data.pending).toEqual([]);
    for (const url of [
      `${calendarPath}/learner-requests/${refused.id}/dismiss`,
      `${calendarPath}/operations/${refused.operationId}/retry`,
    ])
      await expect(ask(openTutor(), 'post', url)).rejects.toMatchObject({
        response: { status: 409 },
      });

    await withOffline((state) => {
      state.faults.google = 'refuse';
    });
    await book(slots[2]);
    const [sent] = await waiting();
    expect(sent).toMatchObject({ canDismiss: false, canRetry: true });
    const dismissSent = () =>
      ask(openTutor(), 'post', `${calendarPath}/learner-requests/${sent.id}/dismiss`);
    await expect(dismissSent()).rejects.toMatchObject({ response: { status: 409 } });
    // A later refusal before a write does not undo that the first one was sent.
    await withOffline((state) => {
      state.faults.google = 'ok';
      state.calendar.events.push({ ...state.calendar.events[0]!, id: 'late', startsAt: slots[2] });
    });
    await ask(openTutor(), 'post', `${calendarPath}/operations/${sent.operationId}/retry`);
    await skip(2000);
    expect(await waiting()).toMatchObject([{ errorCode: 'slot_unavailable', canDismiss: false }]);
    await expect(dismissSent()).rejects.toMatchObject({ response: { status: 409 } });
  });

  it('warns before new lessons overlap a learner booking, for exactly what was shown', async () => {
    const { slots } = (await learner('booking')).data;
    const startsAt: string = slots[0];
    await learner('booking', { key: crypto.randomUUID(), action: 'book', startsAt });
    const { timezone } = loadOffline().settings;
    const local = new Date(startsAt).toLocaleString('sv-SE', { timeZone: timezone });
    const slot = {
      kind: 'one_off',
      startDate: local.slice(0, 10),
      localTime: local.slice(11, 16),
      durationMinutes: 30,
    };
    const create = (durationMinutes: number, overlapConfirmation?: string) =>
      ask(openTutor(), 'post', '/workspaces/offline/students/student-cora/calendar/setups', {
        title: 'English lesson',
        timezone,
        slots: [{ ...slot, durationMinutes }],
        ...(overlapConfirmation ? { overlapConfirmation } : {}),
      });
    const warning = async (durationMinutes: number, token?: string) => {
      const error = await create(durationMinutes, token).catch((cause) => cause);
      expect(error.response).toMatchObject({
        status: 409,
        data: {
          error: 'learner_booking_conflict',
          confirmationToken: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      return error.response.data;
    };
    const first = await warning(30);
    expect(first.conflicts).toEqual([
      {
        slotIndex: 0,
        slotStartsAt: startsAt,
        slotEndsAt: new Date(Date.parse(startsAt) + 30 * 60_000).toISOString(),
        bookingKind: 'in_flight',
        bookingStartsAt: startsAt,
        bookingEndsAt: new Date(Date.parse(startsAt) + 50 * 60_000).toISOString(),
        studentName: 'Alex',
      },
    ]);
    expect((await warning(30)).confirmationToken).toBe(first.confirmationToken);
    await skip(2000);
    // The booking went through meanwhile, then the tutor changed the length: each asks again.
    const second = await warning(30, first.confirmationToken);
    expect(second.conflicts[0].bookingKind).toBe('confirmed');
    await warning(40, second.confirmationToken);
    await expect(create(30, 'yes')).rejects.toMatchObject({ response: { status: 400 } });

    const booked = () => loadOffline().lessons.filter((item) => item.startsAt === startsAt);
    const before = booked();
    expect(before).toHaveLength(1);
    await create(30, second.confirmationToken);
    await skip(2000);
    await ask(openTutor(), 'get', '/business/schedule');
    expect(booked()).toHaveLength(2);
    expect(booked()[0]).toEqual(before[0]);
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

  it('completes a lesson once on the first progress save after its end, as the backend does', async () => {
    const lesson = loadOffline().lessons.find(
      (item) => item.studentId === 'student-alex' && Date.parse(item.startsAt) > Date.now(),
    )!;
    const status = () => loadOffline().lessons.find((item) => item.id === lesson.id)!.status;
    const credits = () => loadOffline().credits.filter((item) => item.sourceLessonId === lesson.id);
    const tutor = openTutor();
    const start = {
      requestId: crypto.randomUUID(),
      studentId: 'student-alex',
      lessonId: lesson.id,
    };
    const { id } = await ask(tutor, 'post', '/assignment-sessions/confirm-student', start);
    const save = (teacherNotes: string) =>
      ask(tutor, 'patch', `/assignment-sessions/${id}/recovery`, { patch: { teacherNotes } });
    await save('Before the lesson');
    expect(status()).toBe('scheduled');
    await skip(Date.parse(lesson.startsAt) + lesson.durationMinutes * 60_000 - Date.now() + 1000);
    await ask(tutor, 'get', `/assignment-sessions/${id}`);
    expect(status()).toBe('scheduled');
    await save('After the lesson');
    await save('And again');
    expect(status()).toBe('completed');
    expect(credits()).toHaveLength(1);
  });

  it('takes homework from an ended lesson to the learner, across a reload', async () => {
    const lessonId = loadOffline().lessons.find((item) => item.studentId === 'student-cora')!.id;
    await withOffline((state) => {
      const lesson = state.lessons.find((item) => item.id === lessonId)!;
      Object.assign(lesson, { studentId: 'student-alex', startsAt: '2026-12-29T01:00:00.000Z' });
    });
    // The lesson is over but still open: it is today's follow-up, not a lesson booked ahead.
    const ahead = loadOffline().lessons.filter(
      (item) => item.status === 'scheduled' && Date.parse(item.startsAt) > Date.now(),
    );
    expect((await ask(openTutor(), 'get', '/business/stats')).scheduledLessons).toBe(ahead.length);
    const credits = () => loadOffline().credits.filter((item) => item.sourceLessonId === lessonId);
    const start = { requestId: crypto.randomUUID(), studentId: 'student-alex', lessonId };
    const { id } = await ask(openTutor(), 'post', '/assignment-sessions/confirm-student', start);
    // Opening the lesson again resumes the same homework and must not charge twice.
    const again = await ask(openTutor(), 'post', '/assignment-sessions/confirm-student', start);
    expect(again.id).toBe(id);
    expect(credits()).toHaveLength(1);

    const tutor = openTutor();
    const text = 'Tutor: On Friday. Alex: We will finish on Friday.';
    const source = await ask(tutor, 'post', '/recordings/transcript-source', {
      studentId: 'student-alex',
      text,
    });
    await ask(tutor, 'post', `/assignment-sessions/${id}/source-attachment`, source);
    const confirm = { step: 'source', lessonId, transcriptWorkingVersion: 1, ...source };
    await ask(tutor, 'post', `/assignment-sessions/${id}/confirm`, confirm);

    expect((await learner(`lessons/${lessonId}/transcript`)).data.text).toBe(text);

    const reloaded = openTutor();
    const session = await ask(reloaded, 'get', `/assignment-sessions/${id}`);
    expect(session).toMatchObject({ lessonId, confirmedStep: 'source' });
    expect((await ask(reloaded, 'get', `/recordings/${session.recordingId}/transcript`)).text).toBe(
      text,
    );
    const prompt = await ask(
      reloaded,
      'post',
      `/recordings/${session.recordingId}/prompt-package`,
      {},
    );
    const made = await ask(reloaded, 'post', '/generation/drafts', { promptPackageId: prompt.id });
    const draftUrl = `/prompt-packages/${prompt.id}/draft`;
    const draft = await ask(reloaded, 'post', draftUrl, { text: made.text });
    expect(draft.format).toBe('assignment_v1');
    const edited = draft.text.replace(draft.assignment.metadata.title, 'Asking about a deadline');
    const saved = await ask(reloaded, 'put', `/drafts/${draft.id}`, { text: edited });
    const create = {
      step: 'create',
      promptPackageId: prompt.id,
      draftId: draft.id,
      draftWorkingVersion: saved.workingVersion,
    };
    const confirmed = await ask(reloaded, 'post', `/assignment-sessions/${id}/confirm`, create);
    // Without the artifact the product treats new homework as a read-only historical record.
    expect(confirmed.session.confirmed.create.artifact.workingVersion).toBe(2);
    // The product offers Share, and later a correction, only when its own checks agree.
    const transcript = await ask(reloaded, 'get', `/recordings/${session.recordingId}/transcript`);
    expect(confirmed.session.confirmed.create.draftStorageUri).toBe(saved.storageUri);
    expect(canShareAssignment(confirmed.session, { transcript, draft: saved })).toEqual({
      allowed: true,
    });
    const { job, session: shared } = await ask(
      reloaded,
      'post',
      `/assignment-sessions/${id}/share`,
      {},
    );
    // Asking again after a lost reply must not publish twice.
    const repeated = await ask(openTutor(), 'post', `/assignment-sessions/${id}/share`, {});
    expect(repeated.job.jobId).toBe(job.jobId);
    const lessonUrl = `/students/student-alex/lessons/${lessonId}`;
    expect((await ask(openTutor(), 'get', lessonUrl)).homework.status).toBe('publishing');
    await skip(16_000);
    const published = await ask(openTutor(), 'get', `/jobs/${job.jobId}`);
    expect(isValidAssignmentPublicationParent(shared, published)).toBe(true);
    expect(published).toMatchObject({ lessonId, state: 'succeeded' });
    expect(loadOffline().jobs[job.jobId]!.assignment!.metadata.title).toBe(
      'Asking about a deadline',
    );

    const { lessons } = (await learner('home')).data;
    expect(lessons.find((item: { id: string }) => item.id === lessonId).homework).toHaveLength(1);

    // A correction starts from what a fresh page reads back, not from what this one remembers.
    const later = openTutor();
    const finished = await ask(later, 'get', `/assignment-sessions/${id}`);
    const kept = await ask(later, 'get', `/drafts/${published.draftId}`);
    const text2 = kept.text.replace('Asking about a deadline', 'Moving a deadline');
    const fixed = await ask(later, 'put', `/drafts/${kept.id}`, { text: text2 });
    // The wizard saves to another draft unless the job names the prompt that this one came from.
    expect(published.promptPackageId).toBe(kept.promptPackageId);
    const request = buildAssignmentCorrectionRequest({
      requestId: crypto.randomUUID(),
      draft: fixed,
      confirmedCreate: finished.confirmed.create,
    });
    const correction = await ask(later, 'post', `/jobs/${job.jobId}/publish-correction`, request!);
    await skip(16_000);
    const page = (jobId: string) => loadOffline().jobs[jobId]!.assignment!.metadata.title;
    expect(page(correction.job.jobId)).toBe('Moving a deadline');
    expect(page(job.jobId)).toBe('Asking about a deadline');
  });

  it('fills a new learner profile from the first confirmed lesson, across a reload', async () => {
    const tutor = openTutor();
    const { id: studentId } = await ask(tutor, 'post', '/students', { student: 'Nadia' });
    const teach = async (text: string) => {
      const start = { requestId: crypto.randomUUID(), studentId };
      const { id } = await ask(tutor, 'post', '/assignment-sessions/confirm-student', start);
      const source = await ask(tutor, 'post', '/recordings/transcript-source', { studentId, text });
      await ask(tutor, 'post', `/assignment-sessions/${id}/source-attachment`, source);
      const confirm = { step: 'source', lessonId: null, transcriptWorkingVersion: 1, ...source };
      const { session } = await ask(tutor, 'post', `/assignment-sessions/${id}/confirm`, confirm);
      // The header compares these two; a mismatch showed the next step as locked.
      const saved = await ask(tutor, 'get', `/recordings/${source.recordingId}/transcript`);
      expect(session.confirmed.source.transcriptHash).toBe(saved.contentHash);
      return `/assignment-sessions/${id}/learner-context`;
    };
    const first = await teach('Tutor: Why English?\nNadia: I want to pass a job interview.');
    expect(await ask(openTutor(), 'get', first)).toMatchObject({
      state: 'preparing',
      operationState: 'waiting_evidence',
      confirmationAvailable: false,
      profile: null,
    });
    await skip(20_000);
    expect(await ask(openTutor(), 'get', first)).toMatchObject({
      state: 'completed',
      eligibility: 'already_enriched',
      profile: { structuredContent: { primaryGoals: ['I want to pass a job interview.'] } },
    });
    // Later lessons no longer change the profile by themselves.
    expect(await ask(tutor, 'get', await teach('Nadia: I like films.'))).toMatchObject({
      state: 'not_applicable',
      confirmationAvailable: true,
    });
  });

  it('sends new lessons to another calendar and holds learner booking until it is reviewed', async () => {
    const path = '/workspaces/offline/calendar';
    const tutor = openTutor();
    const select = (calendarId: string, confirmReplacement: boolean) =>
      ask(tutor, 'post', `${path}/select`, { calendarId, confirmReplacement });
    await expect(select('offline-groups', false)).rejects.toMatchObject({
      response: { data: { error: 'calendar_replacement_confirmation_required' } },
    });
    await select('offline-groups', true);
    const policy = await ask(tutor, 'get', `${path}/learner-booking`);
    expect(policy.conflictSelectionNeedsReview).toBe(true);
    expect((await learner('booking')).data).toMatchObject({ availability: 'unavailable' });

    const { version, connectionId, conflictIds, rules } = policy;
    await ask(tutor, 'post', `${path}/learner-booking`, {
      version,
      connectionId,
      conflictIds,
      rules,
    });
    const { data } = await learner('booking');
    // Lessons of the earlier calendar stay there, so the learner cannot move them from here.
    expect(data).toMatchObject({ availability: 'known', lessons: [] });
    await learner('booking', { action: 'book', key: 'group', startsAt: data.slots[0] });
    await skip(2000);
    await ask(tutor, 'get', '/business/schedule');
    expect(loadOffline().calendar.events.at(-1)).toMatchObject({ calendarId: 'offline-groups' });

    // The same account and calendar come back without a question or another review.
    await ask(tutor, 'post', `${path}/disconnect`);
    await expect(select('offline-groups', false)).rejects.toBeTruthy();
    await withOffline((state) => {
      state.calendar.googleEmail = 'tutor.calendar@example.test';
    });
    await select('offline-groups', false);
    expect(await ask(tutor, 'get', `${path}/learner-booking`)).toMatchObject({
      connectionId,
      conflictSelectionNeedsReview: false,
    });
  });

  it('keeps portal access separate from workspace and student booking eligibility', async () => {
    const tutor = openTutor();
    const student = '/students/student-alex';
    const access = student + '/portal-access';
    const { enrollment } = await ask(tutor, 'get', access);
    await withOffline((state) => {
      state.faults.bookingDisabled = true;
    });
    expect((await ask(tutor, 'get', access)).bookingAvailable).toBe(false);
    await expect(
      ask(tutor, 'post', access, { action: 'booking', id: enrollment.id, enabled: false }),
    ).rejects.toMatchObject({ response: { status: 409 } });
    expect((await learner('booking')).status).toBe(404);
    expect((await learner('home')).status).toBe(200);
    await withOffline((state) => {
      state.faults.bookingDisabled = false;
    });
    await ask(tutor, 'post', student + '/archive', {});
    expect((await learner('booking')).status).toBe(404);
    await ask(tutor, 'post', student + '/restore', {});
    expect((await learner('booking')).status).toBe(200);
  });

  it('restores an added learner and closes the portal when access is revoked', async () => {
    const student = await ask(openTutor(), 'post', '/students', { student: 'Daria' });
    const access = await ask(openTutor(), 'post', `/students/${student.id}/portal-access`, {
      action: 'grant',
      email: 'daria@example.test',
      accessAttested: true,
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
    const email = 'daria@example.test';
    await learner('auth/email/request', { email });
    const pending = loadOffline().signInCode!;
    await ask(openTutor(), 'post', `/students/${student.id}/portal-access`, {
      action: 'revoke',
      id: access.enrollment.id,
    });
    expect((await learner('home')).status).toBe(401);
    await ask(openTutor(), 'post', `/students/${student.id}/portal-access`, {
      action: 'grant',
      email,
      accessAttested: true,
    });
    expect((await learner('auth/email/verify', { email, code: pending.code })).status).toBe(401);
  });

  it('sends nothing to another site or to an unknown backend route', async () => {
    await expect(fetch('https://api.eslpipeline.com/students')).rejects.toThrow();
    expect((await fetch('/api/anything')).status).toBe(404);
    expect(() => new XMLHttpRequest().open('GET', 'https://www.googleapis.com/calendar')).toThrow();
    expect(window.open('https://calendar.google.com')).toBeNull();
    expect(realFetch).not.toHaveBeenCalled();
  });
});
