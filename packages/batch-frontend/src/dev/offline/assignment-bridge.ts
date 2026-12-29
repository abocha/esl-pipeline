import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';

import {
  type AssignmentConfirmedSnapshot,
  type AssignmentSessionDto,
  type AssignmentV1,
  type AssignmentValidationContext,
  type ConfirmAssignmentSessionStepRequest,
  EditableAssignmentV1Schema,
  parseAssignmentV1,
  type RecordingDto,
  serializeAssignmentV1,
} from '@esl-pipeline/contracts';

import { lessonHomeworkContent } from '../lesson-homework-content';
import { studentName } from './calendar';
import { analysisStatus, startAnalysis } from './lesson-analysis';
import {
  cancelPublication,
  loadOffline,
  type OfflineJob,
  type OfflineRecording,
  type OfflineState,
  publishHomework,
  withOffline,
  worksheetUrl,
} from './state';
import { completeForHomework } from './tutor-api';

/**
 * Keeps homework that starts from a lesson usable to the end, on top of the older adapter.
 *
 * The older adapter is always asked first. Only a request it does not implement is answered here,
 * so a fuller assignment flow added there takes over without changing this file.
 */
export function bridgeAssignments(base: AxiosAdapter): AxiosAdapter {
  const ask = (config: InternalAxiosRequestConfig, method: string, url: string, data?: unknown) =>
    base({ ...config, method, url, params: {}, data: data ? JSON.stringify(data) : undefined });

  return async (config) => {
    const method = (config.method ?? 'get').toLowerCase();
    const path = new URL(config.url ?? '/', 'http://sandbox.local').pathname.replace(/^\/api/, '');
    const [, id, action = ''] = /^\/assignment-sessions\/([^/]+)(\/[^/]+)?$/.exec(path) ?? [];
    const body = readBody(config);

    if (id && loadOffline().assignments[id]?.adopted)
      return (await session(config, method, id, action, body)) ?? base(config);
    try {
      const response = await base(config);
      if (path === '/user/jobs' && method === 'get') return jobList(config, response);
      if (path === '/user/assignment-sessions' && method === 'get') return sessionList(response);
      if (path === '/assignment-sessions/confirm-student') return start(response, body);
      if (path === '/recordings/upload' || path === '/recordings/transcript-source')
        return keepSource(config, response, body);
      if (path === '/generation/drafts') return generate(response, String(body.promptPackageId));
      if (path === '/preview/html' && String(response.data.html).includes('Sandbox preview.')) {
        const { renderSandboxHandout } = await import('../sandbox-handout');
        const html = renderSandboxHandout(body.assignment as AssignmentV1, true);
        return { ...response, data: { html } };
      }
      const seen = path.startsWith('/assignment-sessions/') && readSession(response.data);
      if (seen)
        await withOffline((state) => {
          state.assignments[seen.id] = { adopted: false, session: seen };
        });
      return response;
    } catch (error) {
      if (!isMissing(error)) throw error;
      const answer = id
        ? await session(config, method, id, action, body)
        : ((await recording(config, method, path)) ??
          (await draft(config, method, path, body)) ??
          (await job(config, method, path, body)));
      if (!answer) throw error;
      return answer;
    }
  };

  /**
   * Every session is kept here from its start. The older adapter's own is a fixed sample, or it
   * forgets the lesson, a reload, and the version of the transcript that the tutor confirmed.
   */
  async function start(response: AxiosResponse, body: Record<string, unknown>) {
    const lessonId = typeof body.lessonId === 'string' ? body.lessonId : null;
    const created = response.data as AssignmentSessionDto;
    const session = await withOffline((state) => {
      completeForHomework(state, lessonId);
      const open =
        lessonId &&
        Object.values(state.assignments).find(
          (item) => item.adopted && isOpen(item.session) && item.session.lessonId === lessonId,
        );
      if (open) return open.session;
      const now = new Date().toISOString();
      const next = {
        ...created,
        id: `session-${crypto.randomUUID()}`,
        lessonId,
        createdAt: now,
        updatedAt: now,
      };
      state.assignments[next.id] = { adopted: true, session: next };
      markLesson(state, next);
      return next;
    });
    return { ...response, data: structuredClone(session) };
  }

  function sessionList(response: AxiosResponse) {
    // The older sample belongs to no lesson of this business and cannot be finished.
    const listed = (response.data.sessions as AssignmentSessionDto[]).filter(
      ({ id }) => id !== 'session-cora',
    );
    const open = Object.values(loadOffline().assignments)
      .map((item) => item.session)
      .filter((item) => isOpen(item) && !listed.some(({ id }) => id === item.id))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const sessions = [...open, ...listed];
    return { ...response, data: { ...response.data, sessions, total: sessions.length } };
  }

  async function session(
    config: InternalAxiosRequestConfig,
    method: string,
    id: string,
    action: string,
    body: Record<string, unknown>,
  ): Promise<AxiosResponse | null> {
    const known = loadOffline().assignments[id];
    if (!known) return null;
    if (action === '/learner-context') {
      const response = await ask(
        config,
        'get',
        '/assignment-sessions/session-sandbox/learner-context',
      );
      const { studentId, recordingId, transcriptId, confirmed } = known.session;
      const surface = `/students/${encodeURIComponent(studentId!)}/surfaces/learning`;
      const profile = (await ask(config, 'get', surface).catch(() => null))?.data.profile;
      const revisionId = profile?.activeRevisionId;
      Object.assign(response.data, {
        profile: revisionId ? { ...profile, revisionId, revisionHash: `hash-${revisionId}` } : null,
        assignmentSessionId: id,
        studentId,
        source: { recordingId, transcriptId, transcriptHash: confirmed.source?.transcriptHash },
        ...analysisStatus(loadOffline(), known.session),
      });
      return response;
    }
    if (action === '/share') return share(config, known.session);
    const next = method === 'get' ? known.session : advance(known.session, action, body);
    if (!next) return null;
    await withOffline(async (state) => {
      state.assignments[id] = { adopted: known.adopted || method !== 'get', session: next };
      // The learner can read a transcript once the tutor confirms it, before any homework.
      const lesson = state.lessons.find((item) => item.id === next.lessonId);
      const text = state.recordings[next.confirmed.source?.recordingId ?? '']?.text;
      if (lesson && text) lesson.transcript = text;
      // As in the backend: the first recovery save after the lesson's end completes it.
      if (action === '/recovery') completeForHomework(state, next.lessonId ?? null);
      if (action === '/confirm' && body.step === 'source') await startAnalysis(base, state, next);
      markLesson(state, next);
    });
    const data =
      action === '/source-attachment'
        ? { outcome: 'source_attached', session: next }
        : action === '/confirm'
          ? { session: next, invalidated: [] }
          : action === '' || action === '/recovery'
            ? next
            : { session: next };
    return { data: structuredClone(data), status: 200, statusText: '', headers: {}, config };
  }

  async function share(config: InternalAxiosRequestConfig, shared: AssignmentSessionDto) {
    const sample = await ask(config, 'get', '/jobs/job-sandbox');
    const data = await withOffline((state) => {
      const { session, adopted } = state.assignments[shared.id]!;
      const { draftId, recordingId, lessonId } = session;
      const job = publishHomework(state, lessonId ?? null, {
        // Sharing again, for example after a lost reply, returns the same publication.
        id: session.shareJobId ?? undefined,
        studentId: session.studentId!,
        sessionId: session.id,
        draftId,
        artifact: session.confirmed.create?.artifact ?? null,
        assignment: structuredClone(state.drafts[draftId ?? '']?.assignment ?? null),
        transcript: state.recordings[recordingId ?? '']?.text ?? null,
      });
      const next: AssignmentSessionDto = {
        ...session,
        revision: session.revision + (session.shareJobId ? 0 : 1),
        updatedAt: job.createdAt,
        confirmedStep: 'share',
        completionKind: 'homework',
        shareJobId: job.id,
      };
      state.assignments[session.id] = { adopted, session: next };
      return { session: next, job: jobOf(state, job, sample.data) };
    });
    return { ...sample, data: structuredClone(data) };
  }

  /** The older adapter has one shared sample per source, so each new source gets its own record. */
  async function keepSource(
    config: InternalAxiosRequestConfig,
    response: AxiosResponse,
    body: Record<string, unknown>,
  ) {
    const file = config.data instanceof FormData ? config.data.get('file') : null;
    const params = config.params as { studentId?: string } | undefined;
    const studentId = String((file ? params?.studentId : body.studentId) ?? 'student-alex');
    const recording = await withOffline((state) => {
      const id = `recording-${crypto.randomUUID()}`;
      state.recordings[id] = {
        id,
        studentId,
        source: file ? 'upload' : 'manual_transcript',
        name: file instanceof File ? file.name : 'Pasted lesson transcript',
        bytes: file instanceof File ? file.size : String(body.text).length,
        text: file ? spokenLesson(studentName(state, studentId)) : String(body.text).trim(),
        version: 1,
        operationId: String(config.headers?.['x-upload-operation-id'] ?? ''),
        createdAt: new Date().toISOString(),
      };
      return state.recordings[id];
    });
    return { ...response, data: recordingDto(recording) };
  }

  async function recording(
    config: InternalAxiosRequestConfig,
    method: string,
    path: string,
  ): Promise<AxiosResponse | null> {
    const { recordings } = loadOffline();
    const reply = (data: unknown) => ({
      data,
      status: 200,
      statusText: '',
      headers: {},
      config,
    });
    const operation = /^\/recording-upload-operations\/([^/]+)$/.exec(path)?.[1];
    if (operation) {
      const known = Object.values(recordings).find((item) => item.operationId === operation);
      return known ? reply(recordingDto(known)) : { ...reply({}), status: 404 };
    }
    const [, id, action = ''] =
      /^\/(?:recordings\/|prompt-packages\/prompt-)(recording-[^/]+)(\/[^/]+)?$/.exec(path) ?? [];
    const known = id && recordings[id];
    if (!known) return null;
    if ((path.startsWith('/prompt-packages/') && !action) || action === '/prompt-package') {
      const response = await ask(config, 'post', '/recordings/recording-sandbox/prompt-package');
      const own = {
        id: `prompt-${id}`,
        recordingId: id,
        transcriptId: transcriptOf(id),
        studentId: known.studentId,
      };
      const { context, session } = homeworkOf(loadOffline(), id);
      return {
        ...response,
        data: {
          ...response.data,
          ...own,
          lessonId: session?.lessonId ?? null,
          notes: session?.teacherNotes ?? null,
          requestEnvelope: { promptVersion: 'assignment_v1', assignmentContext: context },
        },
      };
    }
    if (action === '') return reply(recordingDto(known));
    if (action !== '/transcript') return null;
    const saved =
      method === 'put'
        ? await withOffline((state) => {
            const item = state.recordings[id]!;
            item.text = readText(String(config.data));
            item.version += 1;
            return item;
          })
        : known;
    const sample = await ask(config, 'get', '/recordings/recording-sandbox/transcript');
    const own = {
      recordingId: id,
      transcriptId: transcriptOf(id),
      text: saved.text,
      workingVersion: saved.version,
      contentHash: transcriptHash(saved),
      createdAt: saved.createdAt,
    };
    return { ...sample, data: { ...sample.data, ...own } };
  }

  /** The older sample draft predates the visual editor, so a new draft follows the lesson title. */
  async function generate(response: AxiosResponse, promptPackageId: string) {
    if (EditableAssignmentV1Schema.safeParse(response.data.assignment).success) return response;
    const draft = await withOffline((state) => {
      const recordingId = promptPackageId.replace(/^prompt-/, '');
      const { session, lesson, context, studentId } = homeworkOf(state, recordingId);
      const assignment: AssignmentV1 = lessonHomeworkContent({
        lessonTitle: lesson?.title ?? null,
        studentName: studentName(state, studentId ?? ''),
        material: session?.material,
        take:
          1 +
          Object.values(state.drafts).filter((item) => item.promptPackageId === promptPackageId)
            .length,
      });
      const next = {
        ...response.data,
        id: `draft-${crypto.randomUUID()}`,
        promptPackageId,
        studentId: studentId ?? response.data.studentId,
        lessonId: session?.lessonId ?? null,
        assignment,
        text: serializeAssignmentV1(assignment),
        validationContext: context,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      state.drafts[next.id] = next;
      return next;
    });
    return { ...response, data: structuredClone(draft) };
  }

  async function draft(
    config: InternalAxiosRequestConfig,
    method: string,
    path: string,
    body: Record<string, unknown>,
  ) {
    const prompt = /^\/prompt-packages\/([^/]+)\/draft$/.exec(path)?.[1];
    if (prompt) return firstSave(config, prompt, String(body.text));
    const [, id, rest] = /^\/drafts\/([^/]+)(\/materialize)?$/.exec(path) ?? [];
    const published = id && loadOffline().jobs[id.replace(/^published-/, '')];
    if (published && !rest && method === 'get') {
      // Earlier homework has no draft of its own; the tutor reads back the page the learner has.
      const sample = await ask(config, 'get', '/drafts/draft-sandbox');
      const assignment = publishedPage(loadOffline(), published);
      const { studentId, lessonId, createdAt } = published;
      const own = { id, studentId, lessonId, assignment, createdAt, updatedAt: createdAt };
      const text = serializeAssignmentV1(assignment);
      return { ...sample, data: { ...sample.data, ...own, text, promptPackageId: null } };
    }
    const known = id && loadOffline().drafts[id];
    if (!known) return null;
    if (rest) {
      const response = await ask(config, 'post', '/drafts/draft-sandbox/materialize', body);
      return { ...response, data: { ...response.data, draftId: id } };
    }
    const data = await withOffline((state) => {
      const next = state.drafts[id]!;
      if (method === 'put') {
        next.text = String(body.text);
        next.assignment = parseAssignmentV1(next.text, next.validationContext);
        next.workingVersion += 1;
        next.contentHash = String(next.workingVersion).padStart(64, '0');
        next.artifact = {
          ...next.artifact,
          workingVersion: next.workingVersion,
          contentHash: next.contentHash,
        };
        next.updatedAt = new Date().toISOString();
      }
      return next;
    });
    return { data, status: 200, statusText: '', headers: {}, config };
  }

  /** The product stores a freshly generated draft with one call and edits it with others. */
  async function firstSave(config: InternalAxiosRequestConfig, prompt: string, text: string) {
    const data = await withOffline((state) => {
      const next = Object.values(state.drafts)
        .filter((item) => item.promptPackageId === prompt)
        .at(-1);
      if (!next) return null;
      next.text = text;
      next.assignment = parseAssignmentV1(text, next.validationContext);
      return next;
    });
    return data && { data, status: 200, statusText: '', headers: {}, config };
  }

  async function job(
    config: InternalAxiosRequestConfig,
    method: string,
    path: string,
    body: Record<string, unknown>,
  ) {
    const [, jobId, rest = ''] =
      /^\/jobs\/([^/]+)(\/provenance|\/publish-correction|\/actions)?$/.exec(path) ?? [];
    const known = jobId && loadOffline().jobs[jobId];
    if (!known) return null;
    if (rest === '/provenance') return ask(config, 'get', '/jobs/job-sandbox/provenance');
    const sample = await ask(config, 'get', '/jobs/job-sandbox');
    if (rest === '/publish-correction') {
      const job = await withOffline((state) => {
        const draft = state.drafts[String(body.draftId ?? known.draftId)];
        const next = publishHomework(state, known.lessonId, {
          ...contentOf(known),
          ...(draft
            ? {
                draftId: draft.id,
                artifact: draft.artifact,
                assignment: structuredClone(draft.assignment),
              }
            : {}),
          id: `job-${String(body.requestId ?? crypto.randomUUID())}`,
        });
        return jobOf(state, next, sample.data);
      });
      return { ...sample, data: { job } };
    }
    if (rest === '/actions') {
      if (body.type !== 'cancel' && body.type !== 'rerun') return null;
      const data = await withOffline((state) => {
        if (body.type === 'cancel') {
          const success = cancelPublication(state, state.jobs[jobId]!);
          const message = success ? 'Sharing cancelled.' : 'Job is no longer cancellable';
          return { success, jobId, message };
        }
        const id = `job-${crypto.randomUUID()}`;
        publishHomework(state, known.lessonId, { ...contentOf(known), id });
        return { success: true, jobId: id, message: 'Republishing started.' };
      });
      return { ...sample, data };
    }
    return method === 'get' ? { ...sample, data: jobOf(loadOffline(), known, sample.data) } : null;
  }

  /** The published list shows this business's homework instead of one fixed sample row. */
  async function jobList(config: InternalAxiosRequestConfig, response: AxiosResponse) {
    const state = loadOffline();
    const query = new URL(config.url ?? '/', 'http://sandbox.local').searchParams;
    for (const [key, value] of Object.entries(config.params ?? {}))
      if (value !== undefined && value !== null) query.set(key, String(value));
    const sample = (await ask(config, 'get', '/jobs/job-sandbox')).data;
    const jobs = [
      ...(response.data.jobs as { jobId: string }[]).filter((item) => item.jobId !== 'job-sandbox'),
      ...Object.values(state.jobs)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((item) => jobOf(state, item, sample)),
    ].filter(
      (item) =>
        !query.get('studentId') ||
        (item as { studentId?: string }).studentId === query.get('studentId'),
    );
    const offset = Number(query.get('offset') ?? 0);
    const limit = Number(query.get('limit') ?? 20);
    return {
      ...response,
      data: { jobs: jobs.slice(offset, offset + limit), total: jobs.length, limit, offset },
    };
  }
}

/** What a rerun or correction takes over from the publication it replaces. */
function contentOf(job: OfflineJob) {
  const { studentId, sessionId, draftId, artifact, assignment, transcript } = job;
  return {
    studentId,
    sessionId,
    draftId,
    artifact,
    assignment,
    transcript,
    sourceJobId: job.id,
  };
}

/** The learner's page. The seeded history keeps no text of its own, so it follows the lesson title. */
export function publishedPage(state: OfflineState, job: OfflineJob): AssignmentV1 {
  const lesson = state.lessons.find((item) => item.id === job.lessonId);
  return (
    job.assignment ??
    lessonHomeworkContent({
      lessonTitle: lesson?.title ?? null,
      studentName: studentName(state, job.studentId),
      take: 1,
    })
  );
}

function jobOf(state: OfflineState, job: OfflineJob, sample: object) {
  const done = job.state === 'succeeded';
  const finishedAt = done ? new Date(job.dueAt).toISOString() : null;
  const session = state.assignments[job.sessionId ?? '']?.session;
  return {
    ...sample,
    recordingId: session?.recordingId ?? null,
    transcriptId: session?.transcriptId ?? null,
    promptPackageId: session?.confirmed.create?.promptPackageId ?? null,
    draftId: job.draftId ?? session?.draftId ?? `published-${job.id}`,
    jobId: job.id,
    sourceJobId: job.sourceJobId,
    lessonId: job.lessonId,
    studentId: job.studentId,
    studentName: studentName(state, job.studentId),
    ...(job.sessionId ? { assignmentSessionId: job.sessionId } : {}),
    ...(job.artifact ? { assignmentArtifact: job.artifact } : {}),
    state: job.state === 'cancelled' ? 'failed' : job.state,
    error: job.state === 'cancelled' ? 'cancelled: Sharing was cancelled.' : null,
    htmlUrl: done ? worksheetUrl(job.id) : null,
    createdAt: job.createdAt,
    startedAt: job.createdAt,
    updatedAt: finishedAt ?? job.createdAt,
    finishedAt,
  };
}

/** The lesson, learner and material that a source's homework is made from. */
function homeworkOf(state: OfflineState, recordingId: string) {
  const session = Object.values(state.assignments).find(
    (item) => item.session.recordingId === recordingId,
  )?.session;
  const studentId = state.recordings[recordingId]?.studentId ?? session?.studentId ?? null;
  const material = session?.material;
  const context: AssignmentValidationContext = {
    studentName: studentName(state, studentId ?? ''),
    inputKind: material?.mode === 'authentic' ? 'authentic' : 'generate',
    suppliedUrls: material?.mode === 'authentic' && material.sourceUrl ? [material.sourceUrl] : [],
  };
  const lesson = state.lessons.find((item) => item.id === session?.lessonId);
  return { session, studentId, context, lesson };
}

/** The session after one of the backend's own transitions, or null for one unknown here. */
function advance(
  session: AssignmentSessionDto,
  action: string,
  body: Record<string, unknown>,
): AssignmentSessionDto | null {
  const next: AssignmentSessionDto = {
    ...session,
    revision: session.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  if (action === '/recovery') return Object.assign(next, body.patch);
  if (action === '/source-attachment')
    return Object.assign(next, { recordingId: body.recordingId, transcriptId: body.transcriptId });
  if (action === '/confirm')
    return confirm(next, body as unknown as ConfirmAssignmentSessionStepRequest);
  if (action === '/finish-transcript') {
    const completedAt = next.updatedAt;
    return {
      ...next,
      homeworkIntent: 'none',
      transcriptCompletedAt: completedAt,
      completionKind: 'transcript_only',
      transcriptCompletionHistory: [
        ...(session.transcriptCompletionHistory ?? []),
        {
          completedAt,
          expectedRevision: session.revision,
          resultingRevision: next.revision,
          studentId: session.studentId,
          source: sourceOf(body),
        },
      ],
      confirmed: { ...session.confirmed, source: sourceOf(body) },
      confirmedStep: 'source',
    };
  }
  if (action === '/start-homework')
    return { ...next, homeworkIntent: 'create', transcriptCompletedAt: null, completionKind: null };
  return null;
}

function sourceOf(
  body: Record<string, unknown>,
): NonNullable<AssignmentConfirmedSnapshot['source']> {
  const recording = loadOffline().recordings[String(body.recordingId)];
  return {
    lessonId: (body.lessonId as string | null) ?? null,
    recordingId: String(body.recordingId),
    transcriptId: String(body.transcriptId),
    transcriptWorkingVersion: Number(body.transcriptWorkingVersion),
    transcriptStorageUri: 'memory://sandbox/lesson-transcript.txt',
    transcriptHash: recording ? transcriptHash(recording) : 'd'.repeat(64),
  };
}

function confirm(
  next: AssignmentSessionDto,
  body: ConfirmAssignmentSessionStepRequest,
): AssignmentSessionDto {
  next.confirmedStep = body.step;
  if (body.step === 'source') {
    const source = sourceOf(body as unknown as Record<string, unknown>);
    next.confirmed = { ...next.confirmed, source, context: null, create: null };
  } else if (body.step === 'context') {
    const { teacherNotes, material, profileRevisionId, profileRevisionHash } = body;
    Object.assign(next, {
      teacherNotes,
      material,
      selectedProfileRevisionId: profileRevisionId,
      selectedProfileRevisionHash: profileRevisionHash,
    });
    next.confirmed = {
      ...next.confirmed,
      context: { teacherNotes, material, profileRevisionId, profileRevisionHash },
      create: null,
    } as AssignmentConfirmedSnapshot;
  } else {
    const { promptPackageId, draftId, draftWorkingVersion } = body;
    const draft = loadOffline().drafts[draftId];
    Object.assign(next, { promptPackageId, draftId });
    next.confirmed = {
      ...next.confirmed,
      create: {
        promptPackageId,
        draftId,
        draftWorkingVersion,
        draftStorageUri: draft?.storageUri ?? 'memory://sandbox/lesson-draft.json',
        draftHash: draft?.contentHash ?? 'b'.repeat(64),
        ...(draft ? { artifact: draft.artifact } : {}),
      },
    };
  }
  return next;
}

/** Shows the unfinished homework on its lesson, so Schedule and Your day offer to resume it. */
function markLesson(state: OfflineState, session: AssignmentSessionDto) {
  const lesson = state.lessons.find((item) => item.id === session.lessonId);
  if (!lesson || lesson.homework.htmlUrl || session.confirmedStep === 'share') return;
  const finished = session.completionKind === 'transcript_only';
  Object.assign(lesson.homework, {
    status: finished
      ? 'not_planned'
      : session.draftId
        ? 'draft_in_progress'
        : 'session_in_progress',
    assignmentSessionId: session.id,
    transcriptResultSessionId: finished ? session.id : null,
    updatedAt: session.updatedAt,
  });
}

const isOpen = (session: AssignmentSessionDto) =>
  session.confirmedStep !== 'share' && !session.completionKind;

function readBody(config: InternalAxiosRequestConfig): Record<string, unknown> {
  if (typeof config.data !== 'string') return (config.data as Record<string, unknown>) ?? {};
  try {
    return JSON.parse(config.data);
  } catch {
    return {};
  }
}
function readText(data: string): string {
  try {
    const body = JSON.parse(data);
    return typeof body === 'string' ? body : (body.text ?? data);
  } catch {
    return data;
  }
}
function readSession(data: unknown): AssignmentSessionDto | null {
  const body = data as { session?: AssignmentSessionDto; confirmed?: unknown } | null;
  return body?.session ?? (body?.confirmed ? (body as AssignmentSessionDto) : null);
}
function isMissing(error: unknown): boolean {
  const data = (error as { response?: { data?: { error?: string } } }).response?.data;
  return data?.error === 'sandbox_endpoint_not_implemented';
}

const transcriptHash = (item: OfflineRecording) => String(item.version).padStart(64, 'a');
const transcriptOf = (recordingId: string) => recordingId.replace('recording', 'transcript');

/** An upload is transcribed a few seconds after it arrives. */
function recordingDto(item: OfflineRecording): RecordingDto {
  const ready = item.source !== 'upload' || Date.now() - Date.parse(item.createdAt) > 4000;
  return {
    recordingId: item.id,
    status: ready ? 'transcribed' : 'transcribing',
    productState: ready ? 'ready' : 'transcribing',
    runState: ready ? 'succeeded' : 'submitting',
    transcriptId: ready ? transcriptOf(item.id) : null,
    error: null,
    errorCode: null,
    source: item.source,
    studentId: item.studentId,
    displayName: item.name,
    durationSec: item.source === 'upload' ? 2940 : null,
    channels: item.source === 'upload' ? 1 : null,
    audioTopology: null,
    audioLifecycle: 'not_retained',
    audioAvailable: false,
    bytes: item.bytes,
    createdAt: item.createdAt,
    updatedAt: item.createdAt,
  };
}

/** What the simulated transcription "hears" in any uploaded recording. */
const spokenLesson = (name: string) =>
  [
    'Tutor: How did the project update go on Monday?',
    `${name}: It was okay, but the team asked many questions. I didn't understood one of them.`,
    "Tutor: You didn't understand it. What did you say?",
    `${name}: I said "repeat, please". Maybe it is not so polite.`,
    'Tutor: You could say "Could you say that again, please?" or "Do you mean the test deadline?"',
    `${name}: Do you mean the test deadline? Yes, this is better.`,
  ].join('\n');
