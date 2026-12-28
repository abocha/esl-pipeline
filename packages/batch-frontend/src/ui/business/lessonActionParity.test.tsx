import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StudentScheduleBillingLayout } from '../students/StudentScheduleBillingPage';
import { BusinessSchedulePage } from './BusinessSchedulePage';

// The same lesson, rendered by the agenda (Your day and Business schedule) and the Student schedule.
const apiMocks = vi.hoisted(() => ({
  StudentLessonConflictApiError: class extends Error {},
  getBusinessScheduleSurface: vi.fn(),
  getStudentScheduleBillingSurface: vi.fn(),
  getStudentLesson: vi.fn(),
  updateStudentLesson: vi.fn(),
}));
const navigateMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/api', () => apiMocks);
vi.mock('../calendar/CalendarSchedulingPanel', () => ({ CalendarSchedulingPanel: () => null }));
vi.mock('../students/StudentAreaContext', () => ({
  useStudentAreaContext: () => ({
    student: { id: 'student-alex', student: 'Alex' },
    studentId: 'student-alex',
    studentLoading: false,
  }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

const past = new Date(Date.now() - 7_200_000).toISOString();
const running = new Date(Date.now() - 600_000).toISOString();
const future = new Date(Date.now() + 172_800_000).toISOString();

type Overrides = Record<string, unknown> & { homework?: Record<string, unknown> };
function makeLesson({ homework, ...overrides }: Overrides = {}) {
  return {
    id: 'lesson-1',
    studentId: 'student-alex',
    studentName: 'Alex',
    studentScheduleBillingPath: '/students/student-alex/schedule-billing',
    workspaceId: 'workspace-1',
    startsAt: past,
    timezone: 'UTC',
    durationMinutes: 60,
    status: 'scheduled',
    consumesCredit: true,
    plannedCharge: true,
    title: null,
    notes: null,
    creditEventId: null,
    schedulingSource: 'calendar',
    calendarEventUrl: null,
    homework: {
      status: 'not_started',
      assignmentSessionId: null,
      transcriptResultSessionId: null,
      htmlUrl: null,
      ...homework,
    },
    ...overrides,
  };
}
type Lesson = ReturnType<typeof makeLesson>;

function makeReminder(lesson: Lesson) {
  return {
    studentId: 'student-alex',
    studentName: 'Alex',
    studentScheduleBillingPath: '/students/student-alex/schedule-billing',
    remainingCredits: 0,
    type: 'lesson_followup',
    channel: 'manual',
    actionIntent: 'complete_lesson_and_start_assignment',
    lessonId: lesson.id,
    lessonStatus: lesson.status,
    severity: 'attention',
    title: 'Finish lesson follow-up',
    message: '',
    copyText: '',
    lessonSummary: null,
  };
}

async function renderAgenda(lessons: Lesson[], reminders: ReturnType<typeof makeReminder>[] = []) {
  apiMocks.getBusinessScheduleSurface.mockResolvedValue({
    workspaceId: 'workspace-1',
    from: past.slice(0, 10),
    to: future.slice(0, 10),
    generatedAt: new Date().toISOString(),
    settings: { timezone: 'UTC' },
    lessons,
    reminders,
    recentPayments: [],
    latestHiddenReminder: null,
  });
  render(
    <MemoryRouter>
      <BusinessSchedulePage />
    </MemoryRouter>,
  );
  await screen.findByRole('region', { name: 'Lesson agenda' });
}

async function renderStudentSchedule(
  lessons: Lesson[],
  reminders: ReturnType<typeof makeReminder>[] = [],
) {
  apiMocks.getStudentScheduleBillingSurface.mockResolvedValue({
    studentId: 'student-alex',
    workspaceId: 'workspace-1',
    lessonPlan: { defaultDurationMinutes: 60, schedulingNotes: null },
    nextLesson: null,
    lessons,
    lessonWindows: {
      timezone: 'UTC',
      date: past.slice(0, 10),
      today: [],
      recent: { items: lessons, nextCursor: null },
      upcoming: { items: [], nextCursor: null },
    },
    creditSummary: { purchased: 8, consumed: 3, adjustments: 0, remaining: 5 },
    creditEvents: [],
    payments: [],
    reminders,
    latestHiddenReminder: null,
  });
  render(
    <MemoryRouter initialEntries={['/students/student-alex/schedule']}>
      <Routes>
        <Route element={<StudentScheduleBillingLayout />}>
          <Route path="/students/:studentId/schedule" element={null} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Schedule', level: 1 });
}

const homeworkAction = /homework$|^View transcript$|^Continue assignment$/;
function rowHomeworkAction() {
  // Student rows keep their actions in a disclosure.
  for (const summary of screen.queryAllByText('Details')) summary.closest('details')!.open = true;
  return [
    ...screen.queryAllByRole('button', { name: homeworkAction }),
    ...screen.queryAllByRole('link', { name: homeworkAction }),
  ];
}
const labels = () => rowHomeworkAction().map((action) => action.textContent?.trim());

describe('lesson homework action across schedule views', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each<[string, Overrides, string[]]>([
    ['completed', { status: 'completed' }, ['Add homework']],
    ['past scheduled', {}, ['Complete & add homework']],
    ['past unmanaged', { schedulingSource: 'unmanaged' }, ['Complete & add homework']],
    ['past, charge unset', { plannedCharge: null }, ['Complete & add homework']],
    ['in progress', { startsAt: running }, ['Prepare homework']],
    ['future', { startsAt: future }, ['Prepare homework']],
    ['no-show', { status: 'no_show' }, []],
    ['cancelled unmanaged', { status: 'canceled', schedulingSource: 'unmanaged' }, []],
    [
      'published',
      { status: 'completed', homework: { status: 'published', htmlUrl: 'https://example.test/' } },
      ['Open homework'],
    ],
    [
      'transcript only',
      {
        status: 'completed',
        homework: { status: 'not_planned', transcriptResultSessionId: 'session-1' },
      },
      ['View transcript'],
    ],
  ])('matches for a %s lesson', async (_name, overrides, expected) => {
    const lesson = makeLesson(overrides);
    await renderAgenda([lesson]);
    expect(screen.getByRole('article', { name: /^Alex,/ })).toBeTruthy();
    expect(labels()).toEqual(expected);
    cleanup();
    await renderStudentSchedule([lesson]);
    expect(document.getElementById('lesson-lesson-1')).toBeTruthy();
    expect(labels()).toEqual(expected);
  });

  it.each<[string, Overrides, string]>([
    ['completes a chargeable lesson', {}, '1 lesson credit'],
    ['completes a free lesson', { plannedCharge: false }, 'No charge'],
    ['needs a charge review', { plannedCharge: null }, 'Review lesson charge'],
    ['only prepares homework', { startsAt: future }, ''],
    ['follows a completed lesson', { status: 'completed' }, ''],
  ])('mentions a charge in the agenda when the action %s', async (_name, overrides, title) => {
    await renderAgenda([makeLesson(overrides)]);
    expect((rowHomeworkAction()[0] as HTMLElement).title).toBe(title);
  });

  it.each<[string, Overrides, string]>([
    ['past scheduled', {}, 'Complete & add homework for Alex'],
    ['completed', { status: 'completed' }, 'Add homework for Alex'],
  ])('sends a %s follow-up to the same destination', async (_name, overrides, name) => {
    const lesson = makeLesson(overrides);
    apiMocks.getStudentLesson.mockResolvedValue(lesson);
    const destination = ['/?studentId=student-alex&lessonId=lesson-1'];

    // Older follow-ups fall outside the loaded agenda.
    await renderAgenda([], [makeReminder(lesson)]);
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(navigateMock.mock.calls).toEqual([destination]));
    cleanup();

    await renderStudentSchedule([], [makeReminder(lesson)]);
    fireEvent.click(screen.getByRole('button', { name: 'Add homework from reminder' }));
    await waitFor(() => expect(navigateMock.mock.calls).toEqual([destination, destination]));
    expect(apiMocks.updateStudentLesson).not.toHaveBeenCalled();
  });

  it('does not offer to add homework that the agenda shows as started', async () => {
    const lesson = makeLesson({
      homework: { status: 'draft_in_progress', assignmentSessionId: 'session-1' },
    });
    await renderAgenda([lesson], [makeReminder(lesson)]);
    expect(labels()).toEqual(['Continue assignment']);
    expect(screen.getByRole('button', { name: 'Open lesson for Alex' })).toBeTruthy();
  });
});
