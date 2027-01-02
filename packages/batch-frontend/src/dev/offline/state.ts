import type {
  AssignmentArtifactReference,
  AssignmentSessionDto,
  AssignmentV1,
  AssignmentValidationContext,
  BusinessSettingsDto,
  CalendarOperationDto,
  CalendarSetupRequestDto,
  StudentCreditEventDto,
  StudentLessonDto,
  StudentLessonHomeworkDto,
  StudentPaymentRecordDto,
} from '@esl-pipeline/contracts';

import type { StudentMaterial } from '../../ui/studentPortalData';
import { dateInputInTimezone } from '../../utils/scheduling-time';
import type { OfflineAnalysis } from './lesson-analysis';

/**
 * One fictional teaching business shared by the tutor app and the learner portal.
 *
 * It lives in this browser's localStorage and is read again for every request, so a reload, a new
 * tab or the other role always sees the same facts. Nothing here reaches a server.
 */
/** Raise the version when `OfflineState` changes shape, so old browsers start from a fresh seed. */
export const OFFLINE_STORAGE_KEY = 'esl-offline-sandbox:v6';
export const OFFLINE_WORKSPACE_ID = '0ff11e00-0000-4000-8000-000000000001';
const seedId = (group: number, index: number) =>
  `0ff11e00-0000-4000-8${String(group).padStart(3, '0')}-${String(index).padStart(12, '0')}`;
const LESSON_CALENDAR_ID = 'offline-lessons';
const GROUP_CALENDAR_ID = 'offline-groups';
const PERSONAL_CALENDAR_ID = 'offline-personal';
/** The tutor's Google calendars. A connection belongs to one calendar and survives a disconnect. */
export const googleCalendars = [
  { id: LESSON_CALENDAR_ID, summary: 'Lessons', connectionId: seedId(6, 1) },
  { id: GROUP_CALENDAR_ID, summary: 'Group lessons', connectionId: seedId(6, 2) },
  // Shared with the tutor to read, so it can block learner booking but never hold lessons.
  { id: PERSONAL_CALENDAR_ID, summary: 'Personal', connectionId: null },
  // Listed only when the sandbox plays an account with many calendars. Written out, because a
  // computed list would stay in the production bundle.
  { id: 'offline-extra-1', summary: 'Family', connectionId: null },
  { id: 'offline-extra-2', summary: 'Birthdays', connectionId: seedId(6, 4) },
  { id: 'offline-extra-3', summary: 'Holidays in Thailand', connectionId: null },
  { id: 'offline-extra-4', summary: 'Gym and swimming', connectionId: seedId(6, 6) },
  {
    id: 'offline-extra-5',
    summary: 'Teacher training: autumn cohort, shared planning and observation calendar',
    connectionId: null,
  },
  { id: 'offline-extra-6', summary: 'Travel', connectionId: seedId(6, 8) },
  { id: 'offline-extra-7', summary: 'Doctor and dentist', connectionId: null },
  { id: 'offline-extra-8', summary: 'School term dates', connectionId: seedId(6, 10) },
  { id: 'offline-extra-9', summary: 'Book club', connectionId: null },
  { id: 'offline-extra-10', summary: 'Old lessons 2025', connectionId: seedId(6, 12) },
  {
    id: 'offline-extra-11',
    summary: 'very.long.shared.calendar.address.without.spaces@group.calendar.example.test',
    connectionId: null,
  },
];
/** The calendars this pretend Google account shows: three unless the sandbox panel says otherwise. */
export const listedCalendars = ({ faults }: OfflineState) =>
  googleCalendars.slice(0, { one: 1, few: 3, many: undefined }[faults.calendars ?? 'few']);
export const TUTOR_GOOGLE_EMAIL = 'tutor.calendar@example.test';
export const googleCalendarName = (id: string | null) =>
  googleCalendars.find((calendar) => calendar.id === id)?.summary ?? null;

const minute = 60_000;
const hour = 60 * minute;
export const day = 24 * hour;

export type OfflineSeed = 'working' | 'new';
export type OfflineFaults = {
  /** `down`: Google does not answer. `refuse`: Google answers but refuses writes. */
  google: 'ok' | 'down' | 'refuse';
  /** The next change is stored, but its answer never arrives. */
  loseNextReply: boolean;
  /** Something else lands in Google at the time a learner just asked for, before it is saved. */
  takeNextSlot?: boolean;
  slow: boolean;
  /** What the pretend analysis of a new student's first lesson comes to. */
  analysis: 'ok' | 'nothing_new' | 'fail' | 'never';
  /** A file button takes a built-in sample instead of opening the computer's file window. */
  sampleFiles: boolean;
  /** How many calendars the Google account has. */
  calendars?: 'one' | 'few' | 'many';
  bookingDisabled?: boolean;
};
export type OfflineStudent = {
  displayName?: string;
  aliases?: string[];
  id: string;
  name: string;
  email: string | null;
  archivedAt: string | null;
  defaultDurationMinutes: number;
  schedulingNotes: string | null;
  planUpdatedAt: string | null;
  /** A lesson has filled the learning profile, so later lessons no longer change it by themselves. */
  profileFromLesson?: boolean;
};
export type OfflineLesson = Omit<StudentLessonDto, 'calendarEventUrl' | 'timezone'> & {
  eventId: string | null;
  transcript: string | null;
  followupHidden: boolean;
};
export type OfflineEvent = {
  id: string;
  calendarId: string;
  title: string;
  startsAt: string;
  durationMinutes: number;
  recurring: boolean;
  guest: string | null;
  cancelled: boolean;
};
type OperationWork =
  | { type: 'setup' }
  | { type: 'create'; request: CalendarSetupRequestDto; slotIndex: number; guest: string | null }
  | { type: 'cancel'; lessonId: string }
  | { type: 'move'; lessonId: string; startsAt: string }
  | { type: 'sync' };
export type OfflineOperation = CalendarOperationDto & {
  dueAt: number;
  work: OperationWork;
  /** A write was sent to Google. As in the backend, it is never cleared, whatever came of it. */
  attempted?: boolean;
};
export type BookingRules = {
  weekly: { weekday: number; start: string; end: string }[];
  overrides: { date: string; ranges: { start: string; end: string }[] }[];
  duration: number;
  buffer: number;
  notice: number;
  move: number;
  cancel: number;
  horizon: number;
  limit: number;
  lateCharge: boolean;
  noShowCharge: boolean;
};
export type OfflineEnrollment = {
  id: string;
  studentId: string;
  email: string;
  verified: boolean;
  booking: boolean;
  homework: boolean;
  schedule: boolean;
  /** Absent means off, as in a sandbox saved before these choices. */
  payments?: boolean;
  reminders?: boolean;
  soonReminder?: boolean;
};
export type OfflineBookingRequest = {
  id: string;
  key: string;
  payload: string;
  studentId: string;
  action: 'book' | 'move' | 'cancel';
  lessonId: string | null;
  originalStart: string | null;
  startsAt: string | null;
  durationMinutes: number;
  /** Null for a late change that waits for the tutor. */
  operationId: string | null;
  /** The lesson a booking became. */
  bookedLessonId?: string;
  resolved: boolean;
};
/** Something the real product would have done outside this browser. */
export type OfflineEffect = {
  id: string;
  at: string;
  channel: 'google' | 'email' | 'publish' | 'blocked';
  summary: string;
  detail?: string;
};
/** A lesson source: an uploaded recording or a pasted transcript. */
export type OfflineRecording = {
  id: string;
  studentId: string;
  source: 'upload' | 'manual_transcript';
  name: string;
  bytes: number;
  text: string;
  version: number;
  operationId: string;
  createdAt: string;
};
/** A generated homework draft: the draft response plus the edits made to it. */
export type OfflineDraft = {
  id: string;
  promptPackageId: string;
  storageUri: string;
  text: string;
  assignment: AssignmentV1;
  validationContext: AssignmentValidationContext;
  artifact: AssignmentArtifactReference;
  workingVersion: number;
  contentHash: string;
  updatedAt: string;
};
/** One publication: homework on its way to a student page, on it, or stopped before it. */
export type OfflineJob = {
  id: string;
  studentId: string;
  lessonId: string | null;
  sessionId: string | null;
  draftId: string | null;
  artifact: AssignmentArtifactReference | null;
  /** Null for the seeded history, whose page follows the lesson title. */
  assignment: AssignmentV1 | null;
  transcript: string | null;
  createdAt: string;
  dueAt: number;
  state: 'running' | 'succeeded' | 'cancelled';
  sourceJobId: string | null;
};
export type OfflineFile = { type: string; base64: string };
export type OfflineState = {
  seed: OfflineSeed;
  clockOffset: number;
  faults: OfflineFaults;
  settings: BusinessSettingsDto;
  students: OfflineStudent[];
  lessons: OfflineLesson[];
  credits: StudentCreditEventDto[];
  payments: StudentPaymentRecordDto[];
  billingRequests: string[];
  latestHidden: { studentId: string; lessonId: string; at: string } | null;
  materials: Record<string, StudentMaterial[]>;
  /** Bytes of small files the tutor added here. Larger ones keep their record only. */
  files: Record<string, OfflineFile>;
  /** Every share, rerun and correction. Each keeps its own page, as a published link does. */
  jobs: Record<string, OfflineJob>;
  calendar: {
    /** The account signed in with Google. Disconnecting signs it out. */
    googleEmail: string | null;
    connectionId: string | null;
    /** The lesson calendar in use, or the last one after a disconnect. */
    calendarId: string | null;
    generation: number;
    lastSyncedAt: string | null;
    lastAppliedAt: string | null;
    events: OfflineEvent[];
    operations: OfflineOperation[];
    setupKeys: Record<string, string>;
  };
  booking: {
    version: string | null;
    conflictIds: string[];
    /** The connection the extra calendars were chosen for. */
    conflictConnectionId: string | null;
    rules: BookingRules;
  };
  enrollments: OfflineEnrollment[];
  requests: OfflineBookingRequest[];
  session: { enrollmentId: string; expiresAt: number } | null;
  signInCode: { email: string; code: string | null; expiresAt: number; failures: number } | null;
  effects: OfflineEffect[];
  /** Learning-profile and roster writes replayed into the older in-memory adapter after a reload. */
  journal: { method: string; url: string; data: string | null }[];
  /** Which lesson an assignment session was opened for, so Share can publish to that lesson. */
  assignmentLessons: Record<string, string>;
  /** Homework sessions as last seen. An adopted one is kept here instead of in the older adapter. */
  assignments: Record<string, { adopted: boolean; session: AssignmentSessionDto }>;
  drafts: Record<string, OfflineDraft>;
  recordings: Record<string, OfflineRecording>;
  analyses: OfflineAnalysis[];
};

export const emptyHomework: StudentLessonHomeworkDto = {
  status: 'not_started',
  assignmentSessionId: null,
  promptPackageId: null,
  draftId: null,
  jobId: null,
  homeworkMemoryEntryId: null,
  transcriptResultSessionId: null,
  htmlUrl: null,
  updatedAt: null,
};
/** How long the pretend publication takes: long enough to read and confirm Cancel sharing. */
const publicationMs = 15_000;
export const worksheetUrl = (jobId: string) =>
  `${window.location.origin}/sandbox/worksheet/${encodeURIComponent(jobId)}`;
export const eventUrl = (eventId: string) =>
  `/sandbox/google-calendar?event=${encodeURIComponent(eventId)}`;

/** Local wall time in a named zone, as an instant. */
export function zonedInstant(date: string, time: string, timezone: string): number {
  const wanted = Date.parse(`${date}T${time}:00Z`);
  const wall = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    dateStyle: 'short',
    timeStyle: 'medium',
  });
  const offsetAt = (instant: number) =>
    Date.parse(`${wall.format(instant).replace(' ', 'T')}Z`) - instant;
  const first = wanted - offsetAt(wanted);
  return wanted - offsetAt(first);
}
export const localDate = (instant: number, timezone: string) =>
  dateInputInTimezone(new Date(instant), timezone);
export const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * day).toISOString().slice(0, 10);

const transcripts = [
  'Tutor: So, how did the presentation go?\nAlex: Better than I expected. I have explained the delay first, and then the new date.\nTutor: “I explained the delay first.” It is finished, so past simple.\nAlex: Right. I explained the delay first, and then I gave the new date.',
  'Tutor: You are at the airport and your flight is cancelled. What do you say?\nAlex: Excuse me, my flight was cancelled. Could you tell me what are my options?\nTutor: Nearly. “Could you tell me what my options are?”\nAlex: Could you tell me what my options are?',
  'Tutor: Tell me about a film you would recommend.\nAlex: I would recommend “The Martian”, because it makes science feel exciting.\nTutor: Lovely. What happens at the beginning?\nAlex: An astronaut is left behind on Mars, and he has to survive alone.',
];

function seedState(seed: OfflineSeed): OfflineState {
  const now = Date.now();
  const timezone = 'Asia/Bangkok';
  const today = localDate(now, timezone);
  const at = (days: number, time: string) =>
    new Date(zonedInstant(addDays(today, days), time, timezone)).toISOString();
  const onTheHour = (offset: number) =>
    new Date(Math.ceil((now + offset) / hour) * hour).toISOString();
  const stamp = new Date(now).toISOString();
  const state: OfflineState = {
    seed,
    clockOffset: readClockOffset(),
    faults: { google: 'ok', loseNextReply: false, slow: false, analysis: 'ok', sampleFiles: false },
    settings: {
      workspaceId: OFFLINE_WORKSPACE_ID,
      defaultCurrency: 'USD',
      defaultLessonRateMinor: 2000,
      defaultLessonDurationMinutes: 50,
      timezone,
      forecastHorizonDays: 30,
      noShowRateBasisPoints: 0,
      cancellationRateBasisPoints: 0,
      topUpThreshold: 2,
      teacherDisplayName: null,
      updatedAt: null,
    },
    students: [],
    lessons: [],
    credits: [],
    payments: [],
    billingRequests: [],
    latestHidden: null,
    materials: {},
    files: {},
    jobs: {},
    calendar: {
      googleEmail: null,
      connectionId: null,
      calendarId: null,
      generation: 0,
      lastSyncedAt: null,
      lastAppliedAt: null,
      events: [
        {
          id: 'offline-dentist',
          calendarId: PERSONAL_CALENDAR_ID,
          title: 'Dentist',
          startsAt: at(3, '10:00'),
          durationMinutes: 120,
          recurring: false,
          guest: null,
          cancelled: false,
        },
        {
          id: 'offline-unlinked-trial',
          calendarId: LESSON_CALENDAR_ID,
          title: 'Trial lesson (made in Google)',
          startsAt: at(6, '15:00'),
          durationMinutes: 50,
          recurring: false,
          guest: null,
          cancelled: false,
        },
        {
          id: 'offline-group-club',
          calendarId: GROUP_CALENDAR_ID,
          title: 'Speaking club (made in Google)',
          startsAt: at(5, '16:00'),
          durationMinutes: 60,
          recurring: false,
          guest: null,
          cancelled: false,
        },
      ],
      operations: [],
      setupKeys: {},
    },
    booking: {
      version: null,
      conflictIds: [],
      conflictConnectionId: null,
      rules: {
        weekly: [],
        overrides: [],
        duration: 50,
        buffer: 10,
        limit: 8,
        horizon: 21,
        notice: 12,
        move: 12,
        cancel: 12,
        lateCharge: true,
        noShowCharge: true,
      },
    },
    enrollments: [],
    requests: [],
    session: null,
    signInCode: null,
    effects: [],
    journal: [],
    assignmentLessons: {},
    assignments: {},
    drafts: {},
    recordings: {},
    analyses: [],
  };
  if (seed === 'new') return state;

  const student = (id: string, name: string, email: string | null): OfflineStudent => ({
    id,
    name,
    email,
    archivedAt: null,
    defaultDurationMinutes: 50,
    schedulingNotes: null,
    planUpdatedAt: null,
  });
  // These two IDs also have learning profiles, memory and assignments in the older adapter.
  state.students = [
    { ...student('student-alex', 'Alex', 'alex.learner@example.test'), profileFromLesson: true },
    student('student-cora', 'Cora Preview', 'cora.learner@example.test'),
  ];
  let index = 0;
  const addLesson = (
    studentId: string,
    startsAt: string,
    title: string | null,
    more: Partial<OfflineLesson> = {},
  ) => {
    index += 1;
    const id = seedId(1, index);
    const event: OfflineEvent = {
      id: `offline-event-${index}`,
      calendarId: LESSON_CALENDAR_ID,
      title: title ?? 'English lesson',
      startsAt,
      durationMinutes: 50,
      recurring: false,
      guest: null,
      cancelled: more.status === 'canceled',
    };
    state.calendar.events.push(event);
    const completed = more.status === 'completed';
    const lesson: OfflineLesson = {
      id,
      studentId,
      workspaceId: OFFLINE_WORKSPACE_ID,
      startsAt,
      durationMinutes: 50,
      status: 'scheduled',
      consumesCredit: completed,
      plannedCharge: true,
      title,
      notes: null,
      creditEventId: null,
      historicalScheduleOrigin: {},
      schedulingSource: 'calendar',
      homework: { ...emptyHomework },
      createdAt: new Date(Math.min(Date.parse(startsAt), now) - 7 * day).toISOString(),
      updatedAt: startsAt < stamp ? startsAt : stamp,
      eventId: event.id,
      transcript: null,
      followupHidden: false,
      ...more,
    };
    if (completed) {
      lesson.creditEventId = seedId(3, index);
      state.credits.push(creditEvent(lesson.creditEventId, studentId, -1, startsAt, id));
    }
    state.lessons.push(lesson);
    return lesson;
  };
  const published = (lesson: OfflineLesson) => {
    const jobId = `job-${lesson.id}`;
    lesson.homework = {
      ...emptyHomework,
      status: 'published',
      jobId,
      htmlUrl: worksheetUrl(jobId),
      updatedAt: lesson.startsAt,
    };
    state.jobs[jobId] = {
      id: jobId,
      studentId: lesson.studentId,
      lessonId: lesson.id,
      sessionId: null,
      draftId: null,
      artifact: null,
      assignment: null,
      transcript: null,
      createdAt: lesson.startsAt,
      dueAt: Date.parse(lesson.startsAt),
      state: 'succeeded',
      sourceJobId: null,
    };
  };
  const notPlanned = { followupHidden: true };

  // Alex: a regular learner with history, homework, a late-change candidate and open booking.
  addLesson('student-alex', onTheHour(5 * hour), 'Project updates: questions from the team');
  addLesson('student-alex', at(4, '18:00'), 'Describing trends');
  addLesson('student-alex', at(8, '18:00'), null);
  const titles = [
    'Explaining a delay',
    'When a flight is cancelled',
    'Recommending a film',
    'Small talk before a meeting',
    'Articles in project updates',
    'Agreeing on next steps',
    'Asking for clarification',
    'Hotel check-in',
    'Linking ideas',
    'Weekend plans',
    'Introducing a colleague',
    'First conversation',
  ];
  for (const [i, title] of titles.entries()) {
    const lesson = addLesson(
      'student-alex',
      at(-3 - Math.floor(i / 2) * 7 - (i % 2 ? 4 : 0), '18:00'),
      title,
      {
        status: i === 5 ? 'no_show' : i === 7 ? 'canceled' : 'completed',
        transcript: transcripts[i] ?? null,
        ...notPlanned,
      },
    );
    if (lesson.status === 'completed' && i % 3 !== 2) published(lesson);
  }
  // Cora: a newer learner. One lesson has ended and still needs the tutor.
  addLesson('student-cora', at(1, '10:00'), null);
  addLesson('student-cora', onTheHour(-3 * hour), 'Client updates and clarification');
  addLesson('student-cora', at(-8, '10:00'), 'First conversation', {
    status: 'completed',
    ...notPlanned,
  });

  const pay = (
    n: number,
    studentId: string,
    lessons: number,
    amountMinor: number,
    days: number,
  ) => {
    const createdAt = at(days, '12:00');
    const id = seedId(4, n);
    state.payments.push({
      id,
      studentId,
      workspaceId: OFFLINE_WORKSPACE_ID,
      amountMinor,
      currency: 'USD',
      method: 'Bank transfer',
      receivedAt: createdAt.slice(0, 10),
      externalUrl: null,
      note: `Package of ${lessons} lessons`,
      voidedAt: null,
      createdAt,
    });
    state.credits.push({
      ...creditEvent(seedId(5, n), studentId, lessons, createdAt, null),
      eventType: 'credit_added',
      sourcePaymentId: id,
    });
  };
  pay(1, 'student-alex', 8, 16_000, -50);
  pay(2, 'student-alex', 6, 12_000, -12);
  pay(3, 'student-cora', 2, 4_000, -9);

  const material = (
    n: number,
    title: string,
    format: StudentMaterial['format'],
    category: StudentMaterial['category'],
    days: number,
    lessonIndexes: number[],
    url: string | null = null,
  ): StudentMaterial => ({
    id: seedId(2, n),
    title,
    format,
    url,
    category,
    createdAt: at(days, '16:00'),
    lessonIds: lessonIndexes.map((i) => seedId(1, i)),
  });
  state.materials = {
    'student-alex': [
      material(1, 'Airport announcements: listening practice', 'mp3', 'practice', -6, [5]),
      material(2, 'Past simple and present perfect', 'pdf', 'reference', -10, [4, 6]),
      material(3, 'Travel vocabulary', 'md', 'reference', -13, [5]),
      material(4, 'Course plan', 'txt', 'other', -45, []),
      material(
        5,
        'Example dictionary',
        'link',
        'reference',
        -40,
        [],
        'https://words.example.test/',
      ),
    ],
  };
  state.calendar.googleEmail = TUTOR_GOOGLE_EMAIL;
  state.calendar.connectionId = googleCalendars[0]!.connectionId;
  state.calendar.calendarId = LESSON_CALENDAR_ID;
  state.calendar.generation = 1;
  state.calendar.lastSyncedAt = stamp;
  state.calendar.lastAppliedAt = stamp;
  state.booking = {
    version: seedId(7, 1),
    conflictIds: [PERSONAL_CALENDAR_ID],
    conflictConnectionId: state.calendar.connectionId,
    rules: {
      ...state.booking.rules,
      weekly: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: '09:00', end: '13:00' })),
    },
  };
  state.enrollments = [
    {
      id: seedId(8, 1),
      studentId: 'student-alex',
      email: 'alex.learner@example.test',
      verified: true,
      booking: true,
      homework: true,
      schedule: true,
    },
  ];
  state.session = { enrollmentId: seedId(8, 1), expiresAt: now + 8 * hour };
  return state;
}

export function creditEvent(
  id: string,
  studentId: string,
  quantityDelta: number,
  createdAt: string,
  sourceLessonId: string | null,
): StudentCreditEventDto {
  return {
    id,
    studentId,
    workspaceId: OFFLINE_WORKSPACE_ID,
    eventType: 'credit_consumed',
    quantityDelta,
    sourceLessonId,
    sourcePaymentId: null,
    note: null,
    voidedAt: null,
    createdAt,
  };
}

let clockOffset = 0;
/** Installed once at start-up, before any app code reads the time. */
export function readClockOffset(): number {
  return clockOffset;
}
export function setClockOffset(value: number) {
  clockOffset = value;
}

export function loadOffline(): OfflineState {
  const saved = localStorage.getItem(OFFLINE_STORAGE_KEY);
  if (saved) return JSON.parse(saved) as OfflineState;
  const state = seedState('working');
  saveOffline(state);
  return state;
}
export function saveOffline(state: OfflineState) {
  const next = JSON.stringify(state);
  if (next === localStorage.getItem(OFFLINE_STORAGE_KEY)) return;
  try {
    localStorage.setItem(OFFLINE_STORAGE_KEY, next);
  } catch {
    // Browser storage is small. Keep the records and drop uploaded file bytes.
    localStorage.setItem(OFFLINE_STORAGE_KEY, JSON.stringify({ ...state, files: {} }));
  }
  window.dispatchEvent(new Event('offline-sandbox-change'));
}
let queue: Promise<unknown> = Promise.resolve();
/** Serializes read-change-write across this tab and, where supported, other tabs. */
export function withOffline<T>(change: (state: OfflineState) => T | Promise<T>): Promise<T> {
  const run = async () => {
    const state = loadOffline();
    const result = await change(state);
    saveOffline(state);
    return result;
  };
  const next = queue.then(() =>
    navigator.locks ? navigator.locks.request(OFFLINE_STORAGE_KEY, run) : run(),
  ) as Promise<T>;
  queue = next.catch(() => undefined);
  return next;
}
/** Drops everything this browser remembers for the app, then seeds a fresh business. */
export function resetOffline(seed: OfflineSeed): OfflineState {
  localStorage.clear();
  sessionStorage.clear();
  setClockOffset(0);
  const state = seedState(seed);
  saveOffline(state);
  return state;
}
export function addEffect(
  state: OfflineState,
  channel: OfflineEffect['channel'],
  summary: string,
  detail?: string,
) {
  state.effects.unshift({
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    channel,
    summary,
    ...(detail ? { detail } : {}),
  });
  state.effects.length = Math.min(state.effects.length, 60);
}
export const lessonEnds = (lesson: Pick<OfflineLesson, 'startsAt' | 'durationMinutes'>) =>
  Date.parse(lesson.startsAt) + lesson.durationMinutes * minute;

/**
 * Shares homework: the lesson shows it as publishing, then both roles get the page.
 * An assignment flow with its own state can call this directly instead of relying on `follow`.
 */
export function publishHomework(
  state: OfflineState,
  lessonId: string | null,
  share: Pick<OfflineJob, 'assignment'> & Partial<Omit<OfflineJob, 'lessonId'>>,
): OfflineJob {
  const id = share.id ?? `job-${crypto.randomUUID()}`;
  // A repeated request, for example after a lost reply, is the same publication.
  if (state.jobs[id]) return state.jobs[id];
  const lesson = state.lessons.find((item) => item.id === lessonId);
  const job: OfflineJob = {
    studentId: lesson?.studentId ?? '',
    sessionId: null,
    draftId: null,
    artifact: null,
    transcript: null,
    createdAt: new Date().toISOString(),
    dueAt: Date.now() + publicationMs,
    state: 'running',
    sourceJobId: null,
    ...share,
    id,
    lessonId,
  };
  state.jobs[id] = job;
  // A correction leaves the earlier page in place until the new one is out.
  if (lesson && !lesson.homework.htmlUrl)
    lesson.homework = {
      ...lesson.homework,
      status: 'publishing',
      jobId: id,
      draftId: job.draftId,
      assignmentSessionId: job.sessionId,
      updatedAt: job.createdAt,
    };
  return job;
}

/** Stops a share before its page exists, which frees the lesson for new homework. */
export function cancelPublication(state: OfflineState, job: OfflineJob): boolean {
  if (job.state !== 'running') return false;
  job.state = 'cancelled';
  const lesson = state.lessons.find((item) => item.id === job.lessonId);
  if (lesson?.homework.jobId === job.id) lesson.homework = { ...emptyHomework };
  return true;
}

/** Finishes every publication that is due by now. */
export function settlePublications(state: OfflineState) {
  for (const job of Object.values(state.jobs)) {
    if (job.state !== 'running' || job.dueAt > Date.now()) continue;
    job.state = 'succeeded';
    const url = worksheetUrl(job.id);
    addEffect(state, 'publish', 'Student page published', url);
    const lesson = state.lessons.find((item) => item.id === job.lessonId);
    if (!lesson) continue;
    const before = job.sourceJobId && state.jobs[lesson.homework.jobId ?? '']?.assignment;
    lesson.homework = {
      ...lesson.homework,
      status: 'published',
      jobId: job.id,
      draftId: job.draftId,
      htmlUrl: url,
      updatedAt: new Date(job.dueAt).toISOString(),
    };
    lesson.transcript ??= job.transcript;
    lesson.updatedAt = new Date().toISOString();
    const enrollment = state.enrollments.find((item) => item.studentId === lesson.studentId);
    // As in the product, publishing the same content again sends no second email.
    const changed = JSON.stringify(before) !== JSON.stringify(job.assignment);
    if (enrollment?.homework && changed)
      addEffect(state, 'email', `To ${enrollment.email}: “Домашнее задание опубликовано”`);
  }
}
