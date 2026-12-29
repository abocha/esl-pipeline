import type {
  AssignmentArtifactReference,
  AssignmentConfirmedSnapshot,
  AssignmentMaterial,
  AssignmentV1,
  JobStatusDto,
} from '@esl-pipeline/contracts';
import { parseAssignmentV1, serializeAssignmentV1 } from '@esl-pipeline/contracts';

import { lessonHomeworkContent } from './lesson-homework-content';
import type { createLessonWorkflowSandbox } from './lesson-workflow-sandbox';
import { sandboxHandoutUrl, saveSandboxHandout } from './sandbox-handout-store';

// Everything after a lesson source: generation, saved draft, preview and sharing. All of it is
// simulated in memory. Nothing calls a model, stores a file, sends mail or reaches Google.
const TRANSCRIPTION_MS = 4000;
const GENERATION_MS = 6000;
const PUBLICATION_MS = 5000;

type Session = Record<string, unknown> & { id: string; studentId: string };
type Workflow = ReturnType<typeof createLessonWorkflowSandbox>;

interface StoredDraft {
  id: string;
  promptPackageId: string;
  workingVersion: number;
  assignment: AssignmentV1;
  createdAt: string;
  updatedAt: string;
}
interface StoredPackage {
  id: string;
  session: Session;
  notes: string | null;
  suppliedUrls: string[];
  inputKind: 'generate' | 'authentic';
  createdAt: string;
}
interface StoredJob {
  id: string;
  session: Session;
  assignment: AssignmentV1;
  artifact: AssignmentArtifactReference;
  draftId: string;
  createdAt: number;
  cancelled: boolean;
  sourceJobId: string | null;
}
interface StoredRecording {
  recording: Record<string, unknown> & { recordingId: string; transcriptId: string };
  text: string;
  workingVersion: number;
  createdAt: string;
  readyAt: number;
}

const iso = (time = Date.now()) => new Date(time).toISOString();

export function createLessonHomeworkSandbox(options: {
  workflow: Workflow;
  jobStatus: (overrides: Record<string, unknown>) => unknown;
}) {
  const { workflow } = options;
  const recordings = new Map<string, StoredRecording>();
  const packages = new Map<string, StoredPackage>();
  const drafts = new Map<string, StoredDraft>();
  const runs = new Map<string, { startedAt: number; result: Promise<unknown> }>();
  const jobs = new Map<string, StoredJob>();
  const takes = new Map<string, number>();
  let sequence = 0;
  const nextId = (kind: string) => `${kind}-lesson-${++sequence}`;

  // Distinct 64-digit values stand in for content hashes.
  const hash = (id: string, version: number) =>
    [...`${id}:${version}`]
      .map((char) => char.charCodeAt(0).toString(16).padStart(2, '0'))
      .join('')
      .padStart(64, '0')
      .slice(-64);

  const lessonOf = (session: Session) =>
    session.lessonId ? workflow.find(String(session.lessonId)) : undefined;
  const studentName = (session: Session) =>
    lessonOf(session)?.studentName ??
    (session.studentId === 'student-cora' ? 'Cora Preview' : 'Alex');

  const artifactOf = (draft: StoredDraft): AssignmentArtifactReference => ({
    format: 'assignment_v1',
    schemaVersion: 1,
    serializationVersion: 1,
    workingVersion: draft.workingVersion,
    storageUri: `memory://sandbox/${draft.id}/${draft.workingVersion}.json`,
    contentHash: hash(draft.id, draft.workingVersion),
  });
  const contextOf = (item: StoredPackage) => ({
    studentName: studentName(item.session),
    inputKind: item.inputKind,
    suppliedUrls: item.suppliedUrls,
  });
  const packageDto = (item: StoredPackage) => ({
    requestEnvelope: { promptVersion: 'assignment_v1', assignmentContext: contextOf(item) },
    id: item.id,
    recordingId: item.session.recordingId,
    transcriptId: item.session.transcriptId,
    studentId: item.session.studentId,
    lessonId: item.session.lessonId ?? null,
    profilePath: null,
    templateVersion: 'v1',
    notes: item.notes,
    storageUri: `memory://sandbox/${item.id}`,
    text: 'Sandbox prompt. It is never sent to a model.',
    createdAt: item.createdAt,
    updatedAt: item.createdAt,
  });
  const draftDto = (draft: StoredDraft) => {
    const item = packages.get(draft.promptPackageId)!;
    const artifact = artifactOf(draft);
    return {
      id: draft.id,
      promptPackageId: draft.promptPackageId,
      studentId: item.session.studentId,
      lessonId: item.session.lessonId ?? null,
      storageUri: artifact.storageUri,
      createdBy: 'sandbox-tutor',
      format: 'assignment_v1',
      assignment: draft.assignment,
      validationContext: contextOf(item),
      artifact,
      text: serializeAssignmentV1(draft.assignment),
      workingVersion: draft.workingVersion,
      contentHash: artifact.contentHash,
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt,
    };
  };

  const finishedAt = (job: StoredJob) => job.createdAt + PUBLICATION_MS;
  const stateOf = (job: StoredJob): JobStatusDto['state'] =>
    job.cancelled ? 'failed' : Date.now() >= finishedAt(job) ? 'succeeded' : 'running';
  const jobDto = (job: StoredJob) => {
    const state = stateOf(job);
    const done = state === 'succeeded';
    return options.jobStatus({
      jobId: job.id,
      assignmentSessionId: job.session.id,
      assignmentArtifact: job.artifact,
      studentId: job.session.studentId,
      studentName: studentName(job.session),
      lessonId: job.session.lessonId ?? null,
      recordingId: job.session.recordingId,
      transcriptId: job.session.transcriptId,
      promptPackageId: job.session.promptPackageId,
      draftId: job.draftId,
      htmlUrl: done ? sandboxHandoutUrl(job.id) : null,
      state,
      error: job.cancelled ? 'cancelled: Sharing was cancelled.' : null,
      createdAt: iso(job.createdAt),
      startedAt: iso(job.createdAt),
      updatedAt: iso(done ? finishedAt(job) : job.createdAt),
      finishedAt: done ? iso(finishedAt(job)) : null,
      sourceJobId: job.sourceJobId,
    });
  };

  /** Publication finishes on its own; the lesson shows it at the next read, as on the server. */
  const settle = () => {
    for (const job of jobs.values()) {
      const lesson = lessonOf(job.session);
      if (!lesson || job.cancelled) continue;
      const state = stateOf(job);
      // Later jobs win. A correction replaces the shared page only once it is published.
      if (job.sourceJobId && state !== 'succeeded') continue;
      Object.assign(lesson.homework, {
        status: state === 'succeeded' ? 'published' : 'publishing',
        assignmentSessionId: job.session.id,
        promptPackageId: job.session.promptPackageId,
        draftId: job.draftId,
        jobId: job.id,
        htmlUrl: state === 'succeeded' ? sandboxHandoutUrl(job.id) : null,
        updatedAt: iso(job.createdAt),
      });
    }
  };

  const publish = (
    id: string,
    session: Session,
    draft: StoredDraft,
    patch: Partial<StoredJob> = {},
  ) => {
    const known = jobs.get(id);
    if (known) return known;
    const job: StoredJob = {
      id,
      session,
      assignment: structuredClone(draft.assignment),
      artifact: artifactOf(draft),
      draftId: draft.id,
      createdAt: Date.now(),
      cancelled: false,
      sourceJobId: null,
      ...patch,
    };
    jobs.set(id, job);
    saveSandboxHandout(id, job.assignment);
    settle();
    return job;
  };

  const contentFor = (item: StoredPackage) => {
    const take = (takes.get(item.session.id) ?? 0) + 1;
    takes.set(item.session.id, take);
    return lessonHomeworkContent({
      lessonTitle: lessonOf(item.session)?.title ?? null,
      studentName: studentName(item.session),
      material: item.session.material as AssignmentMaterial | undefined,
      take,
    });
  };
  const createPackage = (session: Session) => {
    const material = session.material as AssignmentMaterial | undefined;
    const authentic = material?.mode === 'authentic';
    const item: StoredPackage = {
      id: nextId('prompt'),
      session,
      notes: (session.teacherNotes as string | null) ?? null,
      inputKind: authentic ? 'authentic' : 'generate',
      suppliedUrls: authentic && material.sourceUrl ? [material.sourceUrl] : [],
      createdAt: iso(),
    };
    packages.set(item.id, item);
    return item;
  };
  const createDraft = (promptPackageId: string, assignment: AssignmentV1) => {
    const time = iso();
    const draft: StoredDraft = {
      id: nextId('draft'),
      promptPackageId,
      workingVersion: 1,
      assignment,
      createdAt: time,
      updatedAt: time,
    };
    drafts.set(draft.id, draft);
    return draft;
  };
  const createSnapshot = (session: Session, promptPackageId: string, draft: StoredDraft) => {
    const artifact = artifactOf(draft);
    session.promptPackageId = promptPackageId;
    session.draftId = draft.id;
    session.confirmed = {
      ...(session.confirmed as AssignmentConfirmedSnapshot),
      create: {
        promptPackageId,
        draftId: draft.id,
        draftWorkingVersion: artifact.workingVersion,
        draftStorageUri: artifact.storageUri,
        draftHash: artifact.contentHash,
        artifact,
      },
    };
  };

  /** Finished homework for a past lesson, opened exactly like newly shared work. */
  const seedPublished = (session: Session, publishedAt: number) => {
    workflow.sessions.set(session.id, session);
    const item = createPackage(session);
    const draft = createDraft(item.id, contentFor(item));
    createSnapshot(session, item.id, draft);
    const job = publish(`job-${session.id}`, session, draft, { createdAt: publishedAt });
    Object.assign(session, { confirmedStep: 'share', shareJobId: job.id });
  };

  const recordingDto = ({ recording, readyAt }: StoredRecording) => {
    const ready = Date.now() >= readyAt;
    return {
      ...recording,
      transcriptId: ready ? recording.transcriptId : null,
      status: ready ? 'transcribed' : 'transcribing',
      productState: ready ? 'ready' : 'transcribing',
      errorCode: null,
      updatedAt: iso(),
    };
  };
  const transcriptDto = ({ recording, text, workingVersion, createdAt }: StoredRecording) => ({
    recordingId: recording.recordingId,
    transcriptId: recording.transcriptId,
    text,
    summaryJson:
      recording.source === 'upload' ? null : { provider: 'manual', origin: 'tutor_paste' },
    sttProvider: recording.source === 'upload' ? 'deepgram' : 'manual',
    model: recording.source === 'upload' ? 'nova-3' : 'manual-entry',
    language: 'en',
    mode: 'timeline',
    workingVersion,
    contentHash: hash(recording.transcriptId, workingVersion),
    createdAt,
    updatedAt: createdAt,
  });
  const addRecording = (
    source: 'upload' | 'manual_transcript',
    studentId: string,
    displayName: string,
    text: string,
  ) => {
    const recordingId = nextId('recording');
    const createdAt = iso();
    const stored: StoredRecording = {
      recording: {
        recordingId,
        transcriptId: recordingId.replace('recording', 'transcript'),
        error: null,
        source,
        studentId,
        displayName,
        durationSec: source === 'upload' ? 180 : null,
        channels: source === 'upload' ? 1 : null,
        bytes: new TextEncoder().encode(text).byteLength,
        createdAt,
      },
      text,
      workingVersion: 1,
      createdAt,
      readyAt: Date.now() + (source === 'upload' ? TRANSCRIPTION_MS : 0),
    };
    recordings.set(recordingId, stored);
    return recordingDto(stored);
  };

  const handle = async (
    method: string,
    path: string,
    body: Record<string, unknown>,
    params: Record<string, unknown>,
    data: unknown,
  ): Promise<unknown> => {
    settle();
    if (method === 'post' && path === '/recordings/transcript-source')
      return addRecording(
        'manual_transcript',
        String(body.studentId ?? 'student-alex'),
        String(body.displayName || 'Pasted lesson transcript'),
        String(body.text ?? '').trim(),
      );
    if (method === 'post' && path === '/recordings/upload') {
      const file = data instanceof FormData ? [...data.values()].find((v) => v instanceof File) : 0;
      return addRecording(
        'upload',
        String(params.studentId ?? 'student-alex'),
        file instanceof File ? file.name : 'lesson.mp3',
        'Tutor: What’s new since our last lesson?\nStudent: I have a new plan, but one thing changed.\nTutor: Tell me what changed and what you will do now.',
      );
    }
    const recordingRoute = /^\/recordings\/([^/]+)(\/transcript|\/prompt-package)?$/.exec(path);
    if (recordingRoute) {
      if (method === 'post' && recordingRoute[2] === '/prompt-package') {
        const session = workflow.sessions.get(String(body.assignmentSessionId));
        return session && packageDto(createPackage(session as Session));
      }
      const stored = recordings.get(recordingRoute[1]!);
      if (!stored) return undefined;
      if (recordingRoute[2] !== '/transcript')
        return method === 'get' ? recordingDto(stored) : undefined;
      if (Date.now() < stored.readyAt) return undefined;
      if (method === 'put') {
        stored.text = String(body.text ?? stored.text);
        stored.workingVersion += 1;
      }
      return transcriptDto(stored);
    }

    const packageRoute = /^\/prompt-packages\/([^/]+)(\/draft)?$/.exec(path);
    const item = packageRoute && packages.get(packageRoute[1]!);
    if (item) {
      if (method === 'get' && !packageRoute[2]) return packageDto(item);
      if (method === 'post' && packageRoute[2])
        return draftDto(
          createDraft(item.id, parseAssignmentV1(String(body.text), contextOf(item))),
        );
    }

    if (method === 'post' && path === '/generation/drafts') {
      const target = packages.get(String(body.promptPackageId));
      if (!target) return undefined;
      const startedAt = Date.now();
      const result = new Promise((resolve) => setTimeout(resolve, GENERATION_MS)).then(() => ({
        promptPackageId: target.id,
        format: 'assignment_v1',
        text: serializeAssignmentV1(contentFor(target)),
        validationContext: contextOf(target),
        provider: 'openai',
        model: 'sandbox',
        quota: { source: 'hybrid', lastUpdatedAt: iso() },
      }));
      runs.set(String(body.runId), { startedAt, result });
      return result;
    }
    // Leaving during generation keeps the run; returning reads its result here.
    const run = runs.get(/^\/generation\/drafts\/([^/]+)$/.exec(path)?.[1] ?? '');
    if (method === 'get' && run) {
      const durationMs = Date.now() - run.startedAt;
      return durationMs < GENERATION_MS
        ? { status: 'running', durationMs }
        : { status: 'succeeded', durationMs: GENERATION_MS, result: await run.result };
    }

    const draft = drafts.get(/^\/drafts\/([^/]+)$/.exec(path)?.[1] ?? '');
    if (draft) {
      if (method === 'put') {
        draft.assignment = parseAssignmentV1(
          String(body.text),
          contextOf(packages.get(draft.promptPackageId)!),
        );
        draft.workingVersion += 1;
        draft.updatedAt = iso();
      }
      return draftDto(draft);
    }

    if (method === 'post' && path === '/preview/html' && body.assignment) {
      const { renderSandboxHandout } = await import('./sandbox-handout');
      return { html: renderSandboxHandout(body.assignment as AssignmentV1, true) };
    }

    if (method === 'get' && path === '/user/jobs') {
      const { studentId, limit = 20, offset = 0 } = params;
      const matching = [...jobs.values()]
        .filter((job) => !studentId || job.session.studentId === studentId)
        .sort((left, right) => right.createdAt - left.createdAt);
      return {
        jobs: matching.slice(Number(offset), Number(offset) + Number(limit)).map(jobDto),
        total: matching.length,
        limit,
        offset,
      };
    }
    const jobRoute = /^\/jobs\/([^/]+)(\/publish-correction|\/actions|\/provenance)?$/.exec(path);
    const job = jobRoute && jobs.get(jobRoute[1]!);
    if (job) {
      const action = jobRoute[2];
      if (!action) return jobDto(job);
      const saved = drafts.get(job.draftId);
      if (action === '/publish-correction' && saved)
        return {
          job: jobDto(publish(String(body.requestId), job.session, saved, { sourceJobId: job.id })),
        };
      if (action === '/actions' && body.type === 'cancel') {
        if (stateOf(job) !== 'running')
          return { success: false, jobId: job.id, message: 'Job is no longer cancellable' };
        job.cancelled = true;
        if (!job.sourceJobId) workflow.freeHomework(String(job.session.lessonId));
        return { success: true, jobId: job.id, message: 'Sharing cancelled.' };
      }
      if (action === '/actions' && body.type === 'rerun' && saved) {
        const next = publish(nextId('job'), job.session, saved, { sourceJobId: job.id });
        return { success: true, jobId: next.id, message: 'Republishing started.' };
      }
      return undefined;
    }

    const sessionRoute = /^\/assignment-sessions\/([^/]+)\/(confirm|share)$/.exec(path);
    const session = sessionRoute && (workflow.sessions.get(sessionRoute[1]!) as Session);
    if (session && method === 'post') {
      if (sessionRoute[2] === 'confirm') {
        const confirmed = drafts.get(String(body.draftId));
        if (body.step !== 'create' || !confirmed) return undefined;
        createSnapshot(session, String(body.promptPackageId), confirmed);
        Object.assign(session, {
          confirmedStep: 'create',
          revision: Number(session.revision) + 1,
          updatedAt: iso(),
        });
        return { session, invalidated: [] };
      }
      const shared = drafts.get(String(session.draftId));
      if (!shared) return undefined;
      const started = publish(String(session.shareJobId ?? body.requestId), session, shared);
      if (session.confirmedStep !== 'share')
        Object.assign(session, {
          confirmedStep: 'share',
          shareJobId: started.id,
          revision: Number(session.revision) + 1,
          updatedAt: iso(),
        });
      return { session, job: jobDto(started) };
    }
    return undefined;
  };

  const transcriptHash = (recordingId: unknown) => {
    const stored = recordings.get(String(recordingId));
    return stored && hash(stored.recording.transcriptId, stored.workingVersion);
  };

  return { handle, seedPublished, transcriptHash };
}
