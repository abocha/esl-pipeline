import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AssignmentNavigationGuardContext,
  type NavigationGuard,
} from '../shell/assignment-navigation-guard';
import { StudioV2Provider } from '../studio-v2/StudioV2Context';
import {
  testApi as api,
  createMinimalUser,
  MinimalAssignment,
  makeAssignmentSession,
  makeJobStatus,
  makeScheduleBillingSurface,
  makeStudentLesson,
  setupMinimalAssignmentTest,
} from './MinimalAssignment.test-harness';

vi.mock('../../context/WorkspaceTimezoneContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../context/WorkspaceTimezoneContext')>()),
  useWorkspaceTimezone: () => 'UTC',
}));

const linked = '/?studentId=student-alex&lessonId=lesson-2';
const lesson = makeStudentLesson({
  id: 'lesson-2',
  title: 'Second conversation',
  status: 'scheduled',
  plannedCharge: false,
  startsAt: '2020-01-02T15:00:00Z',
});

function open(path: string) {
  history.replaceState(null, '', path);
  render(
    <MemoryRouter initialEntries={[path]}>
      <StudioV2Provider enabled>
        <MinimalAssignment />
      </StudioV2Provider>
    </MemoryRouter>,
  );
  return createMinimalUser();
}

/** Choosing how to add the lesson source is what starts work for a lesson link. */
const chooseSource = /^Use an existing transcript/;

function expectReadOnly() {
  expect(api.confirmStudentAssignmentSession).not.toHaveBeenCalled();
  expect(api.updateStudentLesson).not.toHaveBeenCalled();
  expect(api.updateAssignmentSessionRecovery).not.toHaveBeenCalled();
  expect(api.attachAssignmentSource).not.toHaveBeenCalled();
}

describe('V2 assignment intent', () => {
  beforeEach(setupMinimalAssignmentTest);

  it('keeps the unscoped choice and hides the pristine save label', async () => {
    open('/assignments/new');
    await screen.findByRole('button', { name: 'Resume recent work' });
    expect(screen.getByRole('button', { name: 'Start new assignment' })).toBeTruthy();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expectReadOnly();
  });

  it('opens the picker only on explicit new intent and can return to choice', async () => {
    const user = open('/assignments/new?intent=new');
    await screen.findByRole('region', { name: 'Choose learner' });
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(screen.getByRole('button', { name: 'Change choice' }));
    expect(location.search).toBe('');
    expect(screen.getByRole('button', { name: 'Resume recent work' })).toBeTruthy();
    expectReadOnly();
  });

  it('filters locally and starts only the explicitly chosen learner on Continue', async () => {
    vi.mocked(api.fetchStudentOptions).mockResolvedValue({
      students: ['Alex', 'Alice', 'Bella', 'Cora', 'Drew', 'Eli', 'Fran'].map((name) => ({
        id: 'student-' + name.toLowerCase(),
        name,
        aliases: name === 'Cora' ? ['Кора'] : [],
      })),
    });
    const user = open('/assignments/new?intent=new');
    const search = await screen.findByRole('searchbox', { name: 'Search learners' });
    await user.type(search, 'AL{Enter}');
    expect(screen.queryByRole('button', { name: 'Bella' })).toBeNull();
    expect(location.search).not.toContain('studentId');
    expectReadOnly();
    await user.type(search, 'z');
    expect(screen.queryByRole('button', { name: 'Alex' })).toBeNull();
    await user.clear(search);
    await user.type(search, 'ell{Enter}');
    expect(screen.getByRole('heading', { name: 'Bella' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Change student' }));
    await user.keyboard('кОра');
    const proceed = screen.getByRole('button', { name: 'Continue' });
    expect((proceed as HTMLButtonElement).disabled).toBe(true);
    await user.click(proceed);
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: 'Cora' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(api.confirmStudentAssignmentSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ studentId: 'student-cora' }),
    );
  });

  it('keeps correction explicit, even after clearing the student selection', async () => {
    const user = open('/?studentId=student-alex');
    await screen.findByRole('heading', { name: 'Alex' });
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: 'Change student' }));
    await user.click(screen.getByRole('button', { name: 'Clear Alex' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Alex' }));
    expect(location.search).not.toContain('student-alex');
    await user.click(screen.getByRole('button', { name: 'Bella' }));
    expect(screen.getByRole('heading', { name: 'Bella' })).toBeTruthy();
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(api.confirmStudentAssignmentSession).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'student-bella', lessonId: null }),
    );
  });

  it('confirms only the exact lesson after a deliberate action, even with unfinished work for this learner', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
    vi.mocked(api.listAssignmentSessions).mockResolvedValue({
      sessions: [makeAssignmentSession({ studentId: lesson.studentId, lessonId: 'lesson-1' })],
      total: 1,
      limit: 20,
    });
    const user = open(linked);
    const header = await screen.findByRole('link', { name: /^Open the lesson for/ });
    expect(header.textContent).toContain('3:00 PM');
    expect(header.textContent).toContain(`${lesson.title} · 60 min · Ended`);
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change student' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue assignment' })).toBeNull();
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: chooseSource }));
    await waitFor(() =>
      expect(api.confirmStudentAssignmentSession).toHaveBeenCalledExactlyOnceWith({
        studentId: 'student-alex',
        lessonId: 'lesson-2',
        expectedLessonPlannedCharge: false,
        expectedLessonStatus: 'scheduled',
        requestId: expect.any(String),
      }),
    );
  });

  it('shows the exact student of a lesson and returns to it without starting or charging', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
    const user = open(linked);
    await screen.findByRole('button', { name: chooseSource });
    await user.click(screen.getByRole('button', { name: 'Student' }));
    expect(screen.getByRole('heading', { name: 'Alex' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /^Open the lesson for/ })).toBeTruthy();
    expect(location.search).toContain('lessonId=lesson-2');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: chooseSource }));
    await waitFor(() =>
      expect(api.confirmStudentAssignmentSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ studentId: 'student-alex', lessonId: 'lesson-2' }),
      ),
    );
  });

  it('drops the lesson when its Student step is changed to someone else', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
    const user = open(linked);
    await screen.findByRole('button', { name: chooseSource });
    await user.click(screen.getByRole('button', { name: 'Student' }));
    await user.click(screen.getByRole('button', { name: 'Change student' }));
    await user.click(await screen.findByRole('button', { name: 'Bella' }));
    await screen.findByRole('heading', { name: 'Bella' });
    expect(screen.queryByRole('link', { name: /^Open the lesson for/ })).toBeNull();
    expect(location.search).toBe('?studentId=student-bella');
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(api.confirmStudentAssignmentSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ studentId: 'student-bella', lessonId: null }),
      ),
    );
  });

  it.each([true, false])(
    'shows the lesson this start completed, not the schedule loaded before it (schedule reloads: %s)',
    async (reloads) => {
      const completed = { ...lesson, status: 'completed' as const, consumesCredit: false };
      const confirmed = () => vi.mocked(api.confirmStudentAssignmentSession).mock.calls.length > 0;
      vi.mocked(api.getStudentLesson).mockImplementation(async () =>
        confirmed() ? completed : lesson,
      );
      vi.mocked(api.getStudentScheduleBillingSurface).mockImplementation(async () => {
        if (confirmed() && !reloads) throw new Error('Unavailable');
        return makeScheduleBillingSurface({ lessons: [confirmed() ? completed : lesson] });
      });
      const user = open(linked);
      await user.click(await screen.findByRole('button', { name: chooseSource }));
      await waitFor(() =>
        expect(screen.getByRole('link', { name: /^Open the lesson for/ }).textContent).toContain(
          'Completed',
        ),
      );
      expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(1);
    },
  );

  it('lists work saved by a lost start after Back, without starting it again', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
    vi.mocked(api.listAssignmentSessions).mockResolvedValue({ sessions: [], total: 0, limit: 20 });
    vi.mocked(api.confirmStudentAssignmentSession).mockRejectedValueOnce(
      new Error('Lost response'),
    );
    vi.mocked(globalThis.confirm).mockReturnValue(true);
    const user = open(linked);
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await screen.findByText(/Could not confirm that the assignment was saved. Try again.$/);
    vi.mocked(api.listAssignmentSessions).mockResolvedValue({
      sessions: [makeAssignmentSession({ studentId: lesson.studentId, lessonId: lesson.id })],
      total: 1,
      limit: 20,
    });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(await screen.findByRole('button', { name: 'Change choice' }));
    await user.click(await screen.findByRole('button', { name: 'Resume recent work' }));
    await screen.findByRole('radio', { name: /^Alex/ });
    expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['wrong student', { ...lesson, studentId: 'student-bella' }],
    ['wrong lesson', { ...lesson, id: 'lesson-1' }],
    ['canceled', makeStudentLesson({ ...lesson, status: 'canceled' })],
    [
      'already linked',
      makeStudentLesson({
        ...lesson,
        homework: { ...lesson.homework, status: 'session_in_progress' },
      }),
    ],
  ] as const)('blocks %s without falling back to an unlinked assignment', async (_, result) => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(result);
    open(linked);
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: chooseSource })).toBeNull();
    expect(Boolean(screen.queryByText(new RegExp(lesson.title!)))).toBe(
      result.studentId === lesson.studentId && result.id === lesson.id,
    );
    expectReadOnly();
  });

  it('recovers a failed exact read without marking the entry as a failed save', async () => {
    vi.mocked(api.getStudentLesson)
      .mockResolvedValueOnce(lesson)
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue(lesson);
    const user = open(linked);
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByText(new RegExp(lesson.title!));
    expect(screen.queryByText('Saving needs attention')).toBeNull();
    expectReadOnly();
  });

  it('requires fresh confirmation when the charge changes before the start', async () => {
    vi.mocked(api.getStudentLesson)
      .mockResolvedValueOnce(lesson)
      .mockResolvedValue({ ...lesson, plannedCharge: true });
    const user = open(linked);
    await screen.findByText(/No charge/);
    await user.click(screen.getByRole('button', { name: chooseSource }));
    await screen.findByText(/1 lesson credit/);
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: chooseSource }));
    await waitFor(() =>
      expect(api.confirmStudentAssignmentSession).toHaveBeenCalledWith(
        expect.objectContaining({ expectedLessonPlannedCharge: true }),
      ),
    );
  });

  it.each(['sessionId', 'jobId'])(
    'offers recovery when the linked %s is unavailable',
    async (key) => {
      vi.mocked(api.fetchAssignmentSession).mockRejectedValue(new Error('Unavailable'));
      vi.mocked(api.getJobStatus).mockRejectedValue(new Error('Unavailable'));
      open(`/?${key}=unavailable`);
      expect((await screen.findByRole('alert')).textContent).toContain(
        'Could not open this assignment',
      );
      expect(screen.getByRole('link', { name: 'View assignments' }).getAttribute('href')).toBe('/');
      expect(screen.queryByRole('button', { name: 'Start new assignment' })).toBeNull();
      expectReadOnly();
    },
  );

  it.each([
    [
      'a cancelled Share',
      { error: 'cancelled' },
      /Start new homework from the lesson in Schedule with a different recording or transcript.*may already be public\. Contact support/,
    ],
    [
      'an uncertain Share',
      { error: 'review_required: Share publication outcome unknown' },
      /may already be public\. Contact support before starting it again/,
    ],
    ['a cancelled rerun', { error: 'cancelled', sourceJobId: 'job-root' }, /^cancelled$/],
  ])('explains the next step for %s without replaying it', async (_name, overrides, text) => {
    vi.mocked(api.fetchAssignmentSession).mockResolvedValue(
      makeAssignmentSession({
        id: 'session-1',
        lessonId: 'lesson-2',
        confirmedStep: 'share',
        shareJobId: 'job-1',
      }),
    );
    vi.mocked(api.getJobStatus).mockResolvedValue(
      makeJobStatus({
        jobId: 'job-1',
        state: 'failed',
        lessonId: 'lesson-2',
        assignmentSessionId: 'session-1',
        ...overrides,
      }),
    );
    open('/?jobId=job-1');
    await screen.findByText(text);
    expect(screen.queryByRole('button', { name: /Retry publication/ })).toBeNull();
    expect(api.shareAssignmentSession).not.toHaveBeenCalled();
    expectReadOnly();
  });

  it('uses the saved session rather than a conflicting learner and lesson in the URL', async () => {
    const saved = makeAssignmentSession({
      id: 'session-1',
      studentId: 'student-bella',
      lessonId: null,
      confirmedStep: 'student',
    });
    vi.mocked(api.fetchAssignmentSession).mockResolvedValue(saved);
    open(linked + '&sessionId=session-1');
    await screen.findByText('Assignment for Bella');
    expect(api.getStudentLesson).not.toHaveBeenCalled();
    expectReadOnly();
  });

  it('stops a mismatched preflight before legacy charge review', async () => {
    vi.mocked(api.getStudentLesson)
      .mockResolvedValueOnce(lesson)
      .mockResolvedValue({ ...lesson, studentId: 'student-bella', plannedCharge: null });
    const user = open(linked);
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await screen.findByText(/Could not verify/);
    expect(screen.queryByRole('region', { name: 'Review lesson charge' })).toBeNull();
    expectReadOnly();
  });

  it('offers the exact assignment another tab started, without sending the start again', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
    const active = makeAssignmentSession({ id: 'session-other-tab', lessonId: 'lesson-2' });
    vi.mocked(api.confirmStudentAssignmentSession).mockRejectedValueOnce(
      new api.AssignmentLessonAlreadyActiveApiError(active),
    );
    const user = open(linked);
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    const link = await screen.findByRole('link', { name: 'Continue assignment' });
    expect(link.getAttribute('href')).toBe('/?sessionId=session-other-tab');
    expect(screen.queryByRole('button', { name: chooseSource })).toBeNull();
    expect(screen.queryByText('Saving needs attention')).toBeNull();
    expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(1);
    expect(api.updateStudentLesson).not.toHaveBeenCalled();
  });

  it('offers the assignment another tab started before this tab chose a source', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
    const user = open(linked);
    const source = await screen.findByRole('button', { name: chooseSource });
    vi.mocked(api.getStudentLesson).mockResolvedValue({
      ...lesson,
      status: 'completed',
      homework: {
        ...lesson.homework,
        status: 'session_in_progress',
        assignmentSessionId: 'session-other-tab',
      },
    });
    await user.click(source);
    const link = await screen.findByRole('link', { name: 'Continue assignment' });
    expect(link.getAttribute('href')).toBe('/?sessionId=session-other-tab');
    expect(screen.queryByText(/Lesson changed/)).toBeNull();
    expectReadOnly();
  });

  it('keeps the current work and its own lesson when another assignment holds the chosen lesson', async () => {
    const current = makeAssignmentSession({
      id: 'session-current',
      studentId: 'student-alex',
      lessonId: null,
    });
    const free = {
      ...lesson,
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      status: 'completed' as const,
    };
    vi.mocked(api.fetchAssignmentSession).mockResolvedValue(current);
    vi.mocked(api.getStudentLesson).mockResolvedValue(free);
    vi.mocked(api.getStudentScheduleBillingSurface).mockResolvedValue(
      makeScheduleBillingSurface({ lessons: [free] }),
    );
    vi.mocked(api.updateAssignmentSessionRecovery).mockRejectedValueOnce(
      new api.AssignmentLessonAlreadyActiveApiError(
        makeAssignmentSession({ id: 'session-other-tab', lessonId: 'lesson-2' }),
      ),
    );
    let leave: NavigationGuard | null = null;
    history.replaceState(null, '', '/?sessionId=session-current');
    render(
      <AssignmentNavigationGuardContext.Provider value={(guard) => (leave = guard)}>
        <MemoryRouter>
          <StudioV2Provider enabled>
            <MinimalAssignment />
          </StudioV2Provider>
        </MemoryRouter>
      </AssignmentNavigationGuardContext.Provider>,
    );
    const user = createMinimalUser();
    await user.click(await screen.findByRole('button', { name: /Second conversation/ }));
    const other = await screen.findByRole('link', { name: 'Open that assignment' });
    expect(other.getAttribute('href')).toBe('/?sessionId=session-other-tab');
    expect(new URL(location.href).searchParams.get('sessionId')).toBe('session-current');
    // The refusal is settled, so the offered link must be able to leave this assignment.
    await expect(leave!()).resolves.toBe(true);
    // The refused lesson must not travel with the next save.
    expect(screen.queryByRole('link', { name: /^Open the lesson for/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Stay here' }));
    expect(screen.queryByRole('link', { name: 'Open that assignment' })).toBeNull();
    expect(api.updateAssignmentSessionRecovery).toHaveBeenCalledTimes(1);
  });

  it('replays the same request after a lost response even if the lesson now has a session', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
    vi.mocked(api.confirmStudentAssignmentSession).mockRejectedValueOnce(
      new Error('Lost response'),
    );
    const user = open(linked);
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await screen.findByText('Saving needs attention');
    vi.mocked(api.getStudentLesson).mockResolvedValue({
      ...lesson,
      homework: { ...lesson.homework, status: 'session_in_progress' },
    });
    await user.click(screen.getByRole('button', { name: chooseSource }));
    await waitFor(() => expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(api.confirmStudentAssignmentSession).mock.calls;
    expect(calls[1]).toEqual(calls[0]);
  });

  it.each([false, true])(
    'replays the original request when its lost response completed the lesson (charge: %s)',
    async (plannedCharge) => {
      const shown = { ...lesson, plannedCharge, consumesCredit: false };
      vi.mocked(api.getStudentLesson).mockResolvedValue(shown);
      vi.mocked(api.confirmStudentAssignmentSession).mockRejectedValueOnce(
        new Error('Lost response'),
      );
      const user = open(linked);
      await user.click(await screen.findByRole('button', { name: chooseSource }));
      await screen.findByText('Saving needs attention');
      vi.mocked(api.getStudentLesson).mockResolvedValue({
        ...shown,
        status: 'completed',
        consumesCredit: plannedCharge,
        homework: {
          ...lesson.homework,
          status: 'session_in_progress',
          assignmentSessionId: 'session-1',
        },
      });
      await user.click(screen.getByRole('button', { name: chooseSource }));
      await waitFor(() => expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(2));
      const calls = vi.mocked(api.confirmStudentAssignmentSession).mock.calls;
      expect(calls[1]).toEqual(calls[0]);
      expect(calls[1]![0].expectedLessonStatus).toBe('scheduled');
      expect(screen.queryByText(/Lesson changed/)).toBeNull();
      expect(api.updateStudentLesson).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['completed without an assignment', { status: 'completed', consumesCredit: false }, false],
    ['completed with another charge', { status: 'completed', consumesCredit: true }, true],
    ['marked no-show', { status: 'no_show', consumesCredit: false }, true],
  ] as const)('reviews a lesson %s after a lost response', async (_, change, assigned) => {
    const shown = { ...lesson, consumesCredit: false };
    vi.mocked(api.getStudentLesson).mockResolvedValue(shown);
    vi.mocked(api.confirmStudentAssignmentSession).mockRejectedValueOnce(
      new Error('Lost response'),
    );
    const user = open(linked);
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await screen.findByText('Saving needs attention');
    vi.mocked(api.getStudentLesson).mockResolvedValue({
      ...shown,
      ...change,
      homework: {
        ...lesson.homework,
        status: assigned ? 'session_in_progress' : 'not_started',
      },
    });
    await user.click(screen.getByRole('button', { name: chooseSource }));
    await screen.findByText(/Lesson changed/);
    expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(1);
  });

  it('never confirms an ambiguous link even if one ID would match', async () => {
    open(linked + '&lessonId=lesson-1');
    await screen.findByRole('alert');
    expect(api.getStudentLesson).not.toHaveBeenCalled();
    expectReadOnly();
  });

  it('does not replace an unavailable exact lesson with a matching schedule row', async () => {
    vi.mocked(api.getStudentScheduleBillingSurface).mockResolvedValue(
      makeScheduleBillingSurface({ lessons: [lesson] }),
    );
    vi.mocked(api.getStudentLesson).mockRejectedValue(new Error('Forbidden'));
    open(linked);
    await screen.findByText(/Could not verify/);
    expect(screen.queryByRole('button', { name: chooseSource })).toBeNull();
    expectReadOnly();
  });

  it('lets a tutor cancel an explicit legacy charge review without creating anything', async () => {
    vi.mocked(api.getStudentLesson).mockResolvedValue({ ...lesson, plannedCharge: null });
    const user = open(linked);
    await screen.findByText(/Review charge first/);
    expectReadOnly();
    await user.click(screen.getByRole('button', { name: chooseSource }));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: chooseSource });
    expectReadOnly();
  });
});
