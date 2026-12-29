import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';

import type { AssignmentLearnerContextDto, AssignmentSessionDto } from '@esl-pipeline/contracts';

import type { FoundationalProfile, ProfileContentResponse } from '../../utils/api';
import { loadOffline, type OfflineState, withOffline } from './state';

/**
 * Stands in for the backend's first-lesson analysis: the worker reads the confirmed lesson, then a
 * model writes the learner profile. Here no model runs. The findings are sentences picked from the
 * transcript by simple rules, so they show the flow and say nothing about real model quality.
 *
 * Kept from the backend: only a learner whose profile no lesson has filled yet is analysed, once per
 * confirmed transcript; the tutor's own text stays and empty fields are filled; a profile changed meanwhile
 * wins over the analysis; after a failure the next lesson tries again; an analysis that takes too
 * long can be left running, and it still fills the profile if it ends before the homework is shared.
 */
export type OfflineAnalysis = {
  studentId: string;
  sessionId: string;
  transcriptId: string;
  transcriptVersion: number;
  seedRevisionId: string | null;
  startedAt: number;
  result: 'running' | 'updated' | 'nothing_new' | 'failed' | 'superseded';
};

/** Long enough to see each stage at the page's five-second checks. */
const lessonReadMs = 8_000;
const profileWrittenMs = 18_000;
/** The backend waits two minutes before it offers to go on without the analysis. */
const overdueMs = 25_000;

const emptyProfile = (): FoundationalProfile => ({
  schemaVersion: 'foundational_profile_v1',
  overallLevel: null,
  primaryGoals: [],
  communicationContexts: [],
  interestsAndUsefulThemes: [],
  stableStrengths: [],
  persistentChallenges: [],
  studyPreferences: [],
  durableConstraints: [],
  teacherNotes: null,
});

const analysisOf = (state: OfflineState, session: AssignmentSessionDto) => {
  const source = session.confirmed.source;
  return state.analyses.find(
    (item) =>
      item.sessionId === session.id &&
      item.transcriptId === source?.transcriptId &&
      item.transcriptVersion === source.transcriptWorkingVersion,
  );
};

async function profileOf(base: AxiosAdapter, studentId: string) {
  const response = await base({
    method: 'get',
    url: `/students/${encodeURIComponent(studentId)}/surfaces/learning`,
    params: {},
    headers: {},
  } as unknown as InternalAxiosRequestConfig).catch(() => null);
  return (response?.data.profile ?? null) as ProfileContentResponse | null;
}

/** Runs when the tutor confirms a lesson source. */
export async function startAnalysis(
  base: AxiosAdapter,
  state: OfflineState,
  session: AssignmentSessionDto,
) {
  const source = session.confirmed.source;
  const student = state.students.find((item) => item.id === session.studentId);
  if (!source || !student || student.profileFromLesson || analysisOf(state, session)) return;
  for (const item of state.analyses)
    if (item.studentId === student.id && item.result === 'running') item.result = 'superseded';
  state.analyses.push({
    studentId: student.id,
    sessionId: session.id,
    transcriptId: source.transcriptId,
    transcriptVersion: source.transcriptWorkingVersion,
    seedRevisionId: (await profileOf(base, student.id))?.activeRevisionId ?? null,
    startedAt: Date.now(),
    result: 'running',
  });
}

const isDue = (item: OfflineAnalysis) =>
  item.result === 'running' && Date.now() - item.startedAt >= profileWrittenMs;

/** Finishes every analysis that is due by now, whichever page is open. */
export async function settleAnalyses(base: AxiosAdapter) {
  const { analyses, faults } = loadOffline();
  if (faults.analysis === 'never' || !analyses.some(isDue)) return;
  await withOffline(async (state) => {
    for (const item of state.analyses.filter(isDue)) {
      const current = await profileOf(base, item.studentId);
      const student = state.students.find((candidate) => candidate.id === item.studentId);
      const shared = state.assignments[item.sessionId]?.session.confirmedStep === 'share';
      if (!student || shared || (current?.activeRevisionId ?? null) !== item.seedRevisionId) {
        item.result = 'superseded';
        continue;
      }
      if (state.faults.analysis === 'fail') {
        item.result = 'failed';
        continue;
      }
      // An empty profile always takes the first lesson, as in the backend.
      if (state.faults.analysis === 'nothing_new' && current) {
        item.result = 'nothing_new';
        continue;
      }
      const text = state.recordings[item.transcriptId.replace('transcript', 'recording')]?.text;
      const next = addFindings(current?.structuredContent ?? null, text ?? '');
      if (!next) {
        item.result = 'nothing_new';
        continue;
      }
      const url = `/students/${encodeURIComponent(item.studentId)}/profile`;
      const data = JSON.stringify({
        expectedActiveRevisionId: item.seedRevisionId,
        content: '',
        structuredContent: next,
      });
      await base({ method: 'put', url, data, headers: {} } as InternalAxiosRequestConfig);
      state.journal.push({ method: 'put', url, data });
      student.profileFromLesson = true;
      item.result = 'updated';
    }
  });
}

export function analysisStatus(
  state: OfflineState,
  session: AssignmentSessionDto,
): Pick<
  AssignmentLearnerContextDto,
  | 'eligibility'
  | 'state'
  | 'operationState'
  | 'confirmationAvailable'
  | 'analysisOverdue'
  | 'pinned'
  | 'warning'
> {
  const analysis = analysisOf(state, session);
  const enriched = state.students.find((item) => item.id === session.studentId)?.profileFromLesson;
  const elapsed = analysis ? Date.now() - analysis.startedAt : 0;
  const running = analysis?.result === 'running';
  const context = session.confirmed.context;
  const failed = analysis?.result === 'failed';
  const done = analysis?.result === 'updated' || analysis?.result === 'nothing_new';
  return {
    eligibility: !session.confirmed.source
      ? 'no_confirmed_source'
      : enriched
        ? 'already_enriched'
        : 'eligible',
    state: running ? 'preparing' : done ? 'completed' : failed ? 'failed' : 'not_applicable',
    operationState: !analysis
      ? null
      : running
        ? elapsed < lessonReadMs || state.faults.analysis === 'never'
          ? 'waiting_evidence'
          : 'submitting'
        : done
          ? 'succeeded'
          : analysis.result === 'failed'
            ? 'failed'
            : 'superseded',
    confirmationAvailable: Boolean(session.confirmed.source) && (!running || Boolean(context)),
    analysisOverdue: running && elapsed >= overdueMs,
    pinned: context
      ? {
          profileId: null,
          revisionId: context.profileRevisionId,
          revisionHash: context.profileRevisionHash,
        }
      : null,
    warning: failed ? 'enrichment_failed' : null,
  };
}

/** Null when the lesson adds nothing to what the tutor already wrote. */
function addFindings(seed: FoundationalProfile | null, text: string): FoundationalProfile | null {
  const lines = text.split('\n').map((line) => line.trim());
  const said = lines
    .filter((line) => !/^(tutor|teacher)\s*:/i.test(line))
    .flatMap((line) => line.replace(/^[^:]{1,40}:\s*/, '').split(/(?<=[.!?])\s+/))
    .filter(Boolean);
  const pick = (pattern: RegExp) => said.filter((sentence) => pattern.test(sentence)).slice(0, 3);
  const contexts = pick(/\b(work|job|team|project|report|manager|client|meeting)s?\b/i);
  const interests = pick(/\bI (?:really )?(?:like|love|enjoy)\b/i);
  const known = seed ?? emptyProfile();
  const add = (before: string[], found: string[]) => [
    ...before,
    ...found.filter((value) => !before.includes(value)),
  ];
  const next: FoundationalProfile = {
    ...known,
    communicationContexts: add(known.communicationContexts, contexts),
    interestsAndUsefulThemes: add(known.interestsAndUsefulThemes, interests),
  };
  // Goals, challenges and notes are the model's own reading, which only an empty field takes.
  if (!known.primaryGoals.length)
    next.primaryGoals = pick(/\bI (?:want|need|hope|would like) to\b/i);
  if (!known.persistentChallenges.length)
    next.persistentChallenges = lines
      .filter((line) => /^(tutor|teacher)\s*:.*\b(not|past simple|correct)\b/i.test(line))
      .map((line) => line.replace(/^[^:]+:\s*/, ''))
      .slice(0, 2);
  if (!known.teacherNotes && JSON.stringify(next) !== JSON.stringify(known))
    next.teacherNotes = `Simulated from one lesson with ${said.length} learner sentences.`;
  return JSON.stringify(next) === JSON.stringify(known) ? null : next;
}
