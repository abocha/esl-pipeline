import type { AssignmentGenerationSummary } from '@esl-pipeline/contracts';

import type { AssignmentSession, JobState } from '../../utils/api';
import type { AssignmentStepId } from '../assignments/assignment-workflow';
import { deriveResumeDestination } from './MinimalAssignment.confirmation';

export type AssignmentEntryView = 'choice' | 'resume' | 'new' | 'summary';

export type RecentAssignmentState =
  'unfinished' | 'in-progress' | 'ready-to-share' | 'published' | 'needs-attention';

export interface RecentAssignmentItem {
  id: string;
  kind: 'session' | 'job';
  sourceJobId: string | null;
  learnerName: string;
  lessonTitle?: string;
  recoveryAnchor: string | null;
  activityLabel: string;
  outcomeLabel: string;
  timeLabel: string;
  state: RecentAssignmentState;
  statusLabel: string;
  statusTone: 'success' | 'progress' | 'warning' | 'neutral';
  actionLabel:
    | 'View transcript'
    | 'Continue assignment'
    | 'Review progress'
    | 'Review assignment'
    | 'Open assignment'
    | 'Review issue';
  destination: AssignmentStepId;
  selected: boolean;
}

export interface RecentAssignmentLineage {
  id: string;
  latest: RecentAssignmentItem;
  olderVersions: RecentAssignmentItem[];
}

type RecentAssignmentPresentation = Omit<
  RecentAssignmentItem,
  | 'id'
  | 'kind'
  | 'sourceJobId'
  | 'learnerName'
  | 'lessonTitle'
  | 'recoveryAnchor'
  | 'timeLabel'
  | 'selected'
>;

export function getJobRecentAssignmentPresentation(
  state: JobState,
  isPublished: boolean,
): RecentAssignmentPresentation {
  if (state === 'queued' || state === 'running') {
    return {
      state: 'in-progress',
      activityLabel: 'Assignment generation in progress',
      outcomeLabel: 'Work is processing',
      statusLabel: 'In progress',
      statusTone: 'progress',
      actionLabel: 'Review progress',
      destination: 'review',
    };
  }
  if (state === 'awaiting_approval' || (state === 'succeeded' && !isPublished)) {
    return {
      state: 'ready-to-share',
      activityLabel: 'Assignment ready for review',
      outcomeLabel: 'Ready to share',
      statusLabel: 'Ready to share',
      statusTone: 'success',
      actionLabel: 'Review assignment',
      destination: 'review',
    };
  }
  if (state === 'succeeded') {
    return {
      state: 'published',
      activityLabel: 'Assignment published',
      outcomeLabel: 'Handout available',
      statusLabel: 'Published',
      statusTone: 'success',
      actionLabel: 'Open assignment',
      destination: 'review',
    };
  }
  return {
    state: 'needs-attention',
    activityLabel: 'Assignment needs review',
    outcomeLabel: 'Generation did not finish',
    statusLabel: 'Needs attention',
    statusTone: 'warning',
    actionLabel: 'Review issue',
    destination: 'review',
  };
}

export function isRunningGeneration(
  generation: AssignmentGenerationSummary | null | undefined,
): boolean {
  return isUnsettledGeneration(generation) && generation?.status !== 'set_aside';
}

/** The server is still working on this generation, or the tutor has to look at its outcome. */
export function isUnsettledGeneration(
  generation: AssignmentGenerationSummary | null | undefined,
): boolean {
  return Boolean(
    generation && generation.status !== 'failed' && generation.status !== 'interrupted',
  );
}

function describeGeneration(
  { status }: AssignmentGenerationSummary,
  hasDraft: boolean,
): Pick<RecentAssignmentPresentation, 'activityLabel' | 'statusLabel' | 'statusTone'> {
  const [activityLabel, statusLabel, statusTone] = (
    {
      running: ['Generating draft', 'Generating', 'progress'],
      checking: ['Checking generation', 'Generating', 'progress'],
      answered: ['Saving generated draft', 'Generating', 'progress'],
      // Without a draft the lesson or context changed before the answer arrived.
      set_aside: [
        hasDraft ? 'Two draft versions saved' : 'Lesson changed during generation',
        'Needs attention',
        'warning',
      ],
      failed: [hasDraft ? 'New version failed' : 'Generation failed', 'Needs attention', 'warning'],
      interrupted: [
        hasDraft ? 'New version interrupted' : 'Generation interrupted',
        'Needs attention',
        'warning',
      ],
    } as const
  )[status];
  return { activityLabel, statusLabel, statusTone };
}

export function getSessionRecentAssignmentPresentation(
  session: AssignmentSession,
): RecentAssignmentPresentation {
  if (session.homeworkIntent === 'none' && session.transcriptCompletedAt)
    return {
      state: 'published',
      activityLabel: 'Transcript confirmed',
      outcomeLabel: 'No homework planned',
      statusLabel: 'Finished',
      statusTone: 'success',
      actionLabel: 'View transcript',
      destination: 'review',
    };
  const destination = deriveResumeDestination(session);
  if (typeof destination !== 'string') {
    throw new Error('Completed Share sessions must be presented through their linked job');
  }
  const activityLabel =
    destination === 'source'
      ? 'Lesson source in progress'
      : destination === 'context'
        ? 'Teaching context in progress'
        : destination === 'assignment'
          ? session.draftId
            ? 'Draft ready'
            : 'Ready to generate'
          : destination === 'review'
            ? 'Ready to preview or share'
            : 'Learner selection in progress';
  return {
    state: 'unfinished',
    activityLabel,
    outcomeLabel: 'Existing work is preserved',
    statusLabel: 'Unfinished',
    statusTone: 'progress',
    actionLabel: 'Continue assignment',
    ...(session.generation &&
    (destination === 'assignment' ||
      destination === 'review' ||
      isRunningGeneration(session.generation))
      ? describeGeneration(session.generation, Boolean(session.draftId))
      : {}),
    destination,
  };
}
