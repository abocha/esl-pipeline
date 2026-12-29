import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { AxiosError } from 'axios';

import type { AssignmentV1 } from '@esl-pipeline/contracts';

import { bridgeAssignments } from './assignment-bridge';
import { settleCalendar } from './calendar';
import { addEffect, loadOffline, type OfflineState, withOffline, worksheetUrl } from './state';
import {
  activity,
  answerTutor,
  type OfflineReply,
  type OfflineRequest,
  scheduleBilling,
  studentDto,
} from './tutor-api';

/**
 * Tutor requests go to the shared offline business first. Learning profiles, assignments and
 * administration stay with the older in-memory adapter, whose routes are untouched: this file only
 * reads its answers to keep the shared lesson, learner and worksheet facts in step.
 */
export function createOfflineAdapter(
  base: AxiosAdapter,
  /** Serves the prompt editor, which the older adapter offers only in its own scenario. */
  prompts: AxiosAdapter,
): AxiosAdapter {
  let draft: AssignmentV1 | null = null;
  let transcript: string | null = null;
  const restored = replayJournal(base);
  const assignments = bridgeAssignments(base);

  return async (config) => {
    await restored;
    const request = readRequest(config);
    await pause();
    const reply = await withOffline((state) => {
      settleCalendar(state);
      return answerTutor(state, request);
    });
    if (reply) return deliver(config, request, reply);
    if (request.path.startsWith('/templates')) return prompts(config);

    const overview = /^\/students\/([^/]+)\/surfaces\/overview$/.exec(request.path)?.[1];
    if (overview) return respond(config, await readOverview(base, config, overview));

    const response = await assignments(config);
    if (request.path.startsWith('/drafts/') || request.path.startsWith('/generation/drafts'))
      draft = (response.data as { assignment?: AssignmentV1 }).assignment ?? draft;
    if (/^\/recordings\/[^/]+\/transcript$/.test(request.path))
      transcript = (response.data as { text?: string }).text ?? transcript;
    await withOffline((state) => {
      follow(state, config, request, response, { draft, transcript });
    });
    return deliver(config, request, { status: response.status, data: ownRows(request, response) });
  };
}

function pause() {
  const slow = loadOffline().faults.slow;
  return new Promise<void>((resolve) => setTimeout(resolve, slow ? 2500 : 120));
}

function readRequest(config: InternalAxiosRequestConfig): OfflineRequest {
  const url = new URL(config.url ?? '/', 'http://sandbox.local');
  for (const [key, value] of Object.entries((config.params ?? {}) as Record<string, unknown>))
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  let body: unknown = config.data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers ?? {}))
    headers[key.toLowerCase()] = String(value);
  return {
    method: (config.method ?? 'get').toLowerCase(),
    path: url.pathname.replace(/^\/api/, '') || '/',
    query: url.searchParams,
    body:
      body && typeof body === 'object' && !(body instanceof FormData)
        ? (body as Record<string, unknown>)
        : {},
    raw: config.data,
    headers,
  };
}

function respond(config: InternalAxiosRequestConfig, data: unknown, status = 200): AxiosResponse {
  return { data, status, statusText: '', headers: {}, config };
}

async function deliver(
  config: InternalAxiosRequestConfig,
  request: OfflineRequest,
  { status, data }: OfflineReply,
): Promise<AxiosResponse> {
  const lost =
    request.method !== 'get' &&
    status < 300 &&
    loadOffline().faults.loseNextReply &&
    (await withOffline((state) => {
      const lose = state.faults.loseNextReply;
      state.faults.loseNextReply = false;
      if (lose) addEffect(state, 'blocked', `Reply lost after it was stored: ${request.path}`);
      return lose;
    }));
  if (lost || status === 0)
    throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config, { sandbox: true });
  const response = respond(config, data, status);
  if (status < 300) return response;
  throw new AxiosError(
    `Request failed with status code ${status}`,
    status < 500 ? AxiosError.ERR_BAD_REQUEST : AxiosError.ERR_BAD_RESPONSE,
    config,
    { sandbox: true },
    response,
  );
}

function remember(state: OfflineState, config: InternalAxiosRequestConfig) {
  state.journal.push({
    method: config.method ?? 'post',
    url: config.url ?? '/',
    data: typeof config.data === 'string' ? config.data : null,
  });
}
/** The older adapter forgets on reload, so roster and profile writes are applied to it again. */
async function replayJournal(base: AxiosAdapter) {
  for (const { method, url, data } of loadOffline().journal)
    await base({ method, url, data, headers: {} } as InternalAxiosRequestConfig).catch((error) => {
      console.warn('Offline sandbox could not restore an earlier change', url, error);
    });
}

type Seen = { draft: AssignmentV1 | null; transcript: string | null };
/** Carries facts from the older adapter's answers into the shared business. */
function follow(
  state: OfflineState,
  config: InternalAxiosRequestConfig,
  request: OfflineRequest,
  response: AxiosResponse,
  seen: Seen,
) {
  const { method, path, body } = request;
  if (method === 'get') return;
  if (path === '/students') {
    const created = response.data as { id: string; student: string };
    state.students.push({
      id: created.id,
      name: created.student,
      email: typeof body.email === 'string' ? body.email : null,
      archivedAt: null,
      defaultDurationMinutes: state.settings.defaultLessonDurationMinutes,
      schedulingNotes: null,
      planUpdatedAt: null,
    });
    response.data = { ...created, ...studentDto(state.students.at(-1)!) };
    remember(state, config);
  } else if (/^\/students\/[^/]+\/profile/.test(path) || path === '/admin/homework/model') {
    remember(state, config);
  } else if (path === '/recordings/transcript-source') {
    state.journal = state.journal.filter((item) => item.url !== config.url);
    remember(state, config);
  } else if (path === '/assignment-sessions/confirm-student') {
    const { id } = response.data as { id: string };
    if (typeof body.lessonId === 'string') state.assignmentLessons[id] = body.lessonId;
    else delete state.assignmentLessons[id];
  } else {
    const session = /^\/assignment-sessions\/([^/]+)\/share$/.exec(path)?.[1];
    const lessonId = session && state.assignmentLessons[session];
    const jobId = (response.data as { job?: { jobId?: string } }).job?.jobId ?? null;
    const draftId = session && state.assignments[session]?.session.draftId;
    if (lessonId)
      publishHomework(state, lessonId, {
        jobId,
        assignment: (draftId && state.drafts[draftId]?.assignment) || seen.draft,
        transcript: seen.transcript,
      });
  }
}

/**
 * Puts a worksheet on a lesson for both roles: the tutor's schedule and the learner's portal.
 * An assignment flow with its own state can call this directly instead of relying on `follow`.
 */
export function publishHomework(
  state: OfflineState,
  lessonId: string,
  {
    jobId,
    assignment,
    transcript,
  }: { jobId: string | null; assignment: AssignmentV1 | null; transcript?: string | null },
) {
  const lesson = state.lessons.find((item) => item.id === lessonId);
  if (!lesson) return;
  const now = new Date().toISOString();
  lesson.homework = {
    ...lesson.homework,
    status: 'published',
    jobId,
    htmlUrl: worksheetUrl(lesson.id),
    updatedAt: now,
  };
  lesson.transcript ??= transcript ?? null;
  lesson.updatedAt = now;
  if (assignment) state.worksheets[lesson.id] = assignment;
  addEffect(state, 'publish', 'Worksheet published', worksheetUrl(lesson.id));
  const enrollment = state.enrollments.find((item) => item.studentId === lesson.studentId);
  if (enrollment?.homework)
    addEffect(state, 'email', `To ${enrollment.email}: new homework is ready`);
}

/** Hides seeded assignments of learners this business does not have. */
function ownRows(request: OfflineRequest, response: AxiosResponse): unknown {
  const key =
    request.path === '/user/jobs'
      ? 'jobs'
      : request.path === '/user/assignment-sessions'
        ? 'sessions'
        : null;
  const data = response.data as Record<string, { studentId: string | null }[]>;
  if (request.method !== 'get' || !key || !Array.isArray(data?.[key])) return response.data;
  const known = new Set(loadOffline().students.map((student) => student.id));
  const rows = data[key].filter((row) => !row.studentId || known.has(row.studentId));
  return { ...data, [key]: rows, total: rows.length };
}

async function readOverview(
  base: AxiosAdapter,
  config: InternalAxiosRequestConfig,
  encodedId: string,
) {
  const learning = (
    await base({ ...config, params: {}, url: `/students/${encodedId}/surfaces/learning` })
  ).data as Record<string, unknown>;
  const studentId = decodeURIComponent(encodedId);
  const state = loadOffline();
  const recent = activity(state, studentId, new URLSearchParams()).items.map((item) => ({
    type: item.type,
    studentId,
    status: 'recorded',
    createdAt: item.occurredAt,
    displayName: item.subject,
  }));
  return {
    profile: learning.profile,
    revisions: learning.revisions,
    memory: learning.memory,
    pendingCandidates: { items: [], total: 0, limit: 200, offset: 0, order: 'desc' },
    recentTimeline: {
      items: recent.slice(0, 10),
      total: recent.length,
      limit: 10,
      offset: 0,
      order: 'desc',
    },
    scheduleBilling: scheduleBilling(state, studentId),
  };
}
