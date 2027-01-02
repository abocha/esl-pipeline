import { ArrowRight, CalendarDays, Plus } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { formatStudentPaymentAmount, type StudentLifetimeTotals } from '@esl-pipeline/contracts';

import { useWorkspaceSettings, useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import {
  type FoundationalProfile,
  getStudentOverviewSurface,
  type ProfileContentResponse,
  type ProfileRevisionSummaryResponse,
  type StudentMemoryOverviewResponse,
  type StudentProfileCandidate,
  type StudentScheduleBillingSurface,
  type StudentTimelineItem,
} from '../../utils/api';
import { timezoneName } from '../../utils/timezones';
import { formatPlainDate, formatTutorTime } from '../../utils/tutor-time';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import { PageLoading } from '../system/LoadingPlaceholder';
import { LearnerGoals } from './LearnerGoals';
import { StudentAccess } from './StudentAccess';
import { useStudentAreaContext } from './StudentAreaContext';
import { getActionableDraftRevisions } from './StudentProfileUi.logic';
import { StudentRecentAssignments } from './StudentRecentAssignments';
import './StudentOverviewPage.css';

/** One or two short goals open the page as a headline. Anything longer is read as a list. */
const HEADLINE_GOALS_LENGTH = 160;

interface OverviewData {
  lifetimeTotals?: StudentLifetimeTotals;
  profile: ProfileContentResponse | null;
  revisions: ProfileRevisionSummaryResponse[];
  memory: StudentMemoryOverviewResponse | null;
  pendingCandidates: StudentProfileCandidate[];
  timeline: StudentTimelineItem[];
  scheduleBilling: StudentScheduleBillingSurface | null;
}

const EMPTY_OVERVIEW_DATA: OverviewData = {
  profile: null,
  revisions: [],
  memory: null,
  pendingCandidates: [],
  timeline: [],
  scheduleBilling: null,
};

function createOverviewKey(studentId: string): string {
  return studentId;
}

function formatCredits(surface: StudentScheduleBillingSurface | null): string {
  if (!surface) return 'Not configured yet';
  const remaining = surface.creditSummary.remaining;
  return `${remaining} lesson credit${Math.abs(remaining) === 1 ? '' : 's'}`;
}

function formatLatestPayment(surface: StudentScheduleBillingSurface | null): string {
  const payment = surface?.payments[0];
  if (!payment) return 'Not tracked yet';
  const major = payment.amountMinor / 100;
  return `${payment.currency} ${major.toLocaleString('en-US', {
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
  })} · ${formatPlainDate(payment.receivedAt)}`;
}

function compactList(values: readonly string[], limit = 2): string[] {
  return values
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, limit);
}

function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  const candidate = trimmed.slice(0, maxLength - 3);
  const lastSpaceIndex = candidate.lastIndexOf(' ');
  const truncated =
    lastSpaceIndex > Math.floor(maxLength * 0.55) ? candidate.slice(0, lastSpaceIndex) : candidate;
  return `${truncated.trimEnd()}...`;
}

function compactDisplayText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  const firstSentenceMatch = trimmed.match(/^(.+?[.!?])(?:\s|$)/);
  const firstSentence = firstSentenceMatch?.[1]?.trim();
  if (firstSentence && firstSentence.length >= 36 && firstSentence.length <= maxLength) {
    return firstSentence;
  }
  return truncateText(trimmed, maxLength);
}

function getStudentSummary(profile: FoundationalProfile | null | undefined): string {
  const goal = compactList(profile?.primaryGoals ?? [], 1)[0];
  const context = compactList(profile?.communicationContexts ?? [], 1)[0];
  if (goal) return compactDisplayText(goal, 145);
  if (context) return compactDisplayText(`Practicing English for ${context.toLowerCase()}.`, 130);
  return 'Learner context is available to review and update in Learning.';
}

function getProfileStatus(args: {
  profile: ProfileContentResponse | null;
  revisions: readonly ProfileRevisionSummaryResponse[];
  pendingCandidates: readonly StudentProfileCandidate[];
}): {
  label: string;
  detail: string;
  tone: 'good' | 'attention' | 'quiet';
} {
  if (!args.profile) {
    return {
      label: 'Needs first profile',
      detail: 'Create the active learner profile in Learning.',
      tone: 'attention',
    };
  }

  const draftCount = getActionableDraftRevisions({
    profile: args.profile,
    revisions: args.revisions,
  }).length;
  if (draftCount > 0) {
    return {
      label: 'Draft waiting',
      detail: `${draftCount} profile draft${draftCount === 1 ? '' : 's'} ready for review.`,
      tone: 'attention',
    };
  }

  if (args.pendingCandidates.length > 0) {
    return {
      label: 'Profile has suggestions',
      detail: `${args.pendingCandidates.length} candidate fact${
        args.pendingCandidates.length === 1 ? '' : 's'
      } waiting.`,
      tone: 'attention',
    };
  }

  return {
    label: 'Active profile',
    detail: 'Learner context is available. Review or update it in Learning.',
    tone: 'quiet',
  };
}

function getMemoryUnavailableNotice(memory: StudentMemoryOverviewResponse | null) {
  if (memory?.availability?.state === 'repair_required') {
    return {
      title: 'Memory repair required',
      detail:
        'Stored memory history requires explicit repair. New lessons do not restore it automatically.',
    };
  }
  if (memory?.availability?.state === 'repository_unavailable') {
    return {
      title: 'Memory unavailable',
      detail: 'Memory could not be retrieved. Existing history is unknown.',
    };
  }
  return null;
}

function getSuggestedFocus(memory: StudentMemoryOverviewResponse | null): {
  title: string;
  detail: string;
  badge: string;
  generatedAt: string | null;
} {
  const unavailable = getMemoryUnavailableNotice(memory);
  if (unavailable) {
    return {
      title: 'Suggested focus unavailable',
      detail: unavailable.detail,
      badge: unavailable.title,
      generatedAt: null,
    };
  }
  const snapshot = memory?.latestReadyStudentMemorySnapshot;
  const assignmentDirection = snapshot?.recommendedAssignmentDirections[0];
  if (assignmentDirection) {
    return {
      title: assignmentDirection.direction,
      detail: assignmentDirection.rationale,
      badge: 'Latest ready snapshot',
      generatedAt: snapshot.generatedAt,
    };
  }

  const unresolvedIssue = snapshot?.unresolvedIssues[0];
  if (unresolvedIssue) {
    return {
      title: unresolvedIssue.label,
      detail: unresolvedIssue.note,
      badge: 'Latest ready snapshot',
      generatedAt: snapshot.generatedAt,
    };
  }

  const progressSignal = snapshot?.recentProgress[0];
  if (progressSignal) {
    return {
      title: progressSignal.label,
      detail: progressSignal.note,
      badge: 'Latest ready snapshot',
      generatedAt: snapshot.generatedAt,
    };
  }

  if (snapshot) {
    return {
      title: 'No suggested focus yet',
      detail: 'No focus signal was included in the latest ready memory snapshot.',
      badge: 'Latest ready snapshot',
      generatedAt: snapshot.generatedAt,
    };
  }

  return {
    title: 'No suggested focus yet',
    detail: 'A suggested focus will appear after a ready memory snapshot is available.',
    badge: 'No memory snapshot',
    generatedAt: null,
  };
}

function getAttentionItem(args: {
  profile: ProfileContentResponse | null;
  revisions: readonly ProfileRevisionSummaryResponse[];
  pendingCandidates: readonly StudentProfileCandidate[];
  memory: StudentMemoryOverviewResponse | null;
}): { label: string; detail: string; target: 'learning' | 'schedule-billing' } {
  if (!args.profile) {
    return {
      label: 'Profile needed',
      detail: 'Create the first learner profile before relying on generated lesson context.',
      target: 'learning',
    };
  }

  const draft = getActionableDraftRevisions({
    profile: args.profile,
    revisions: args.revisions,
  })[0];
  if (draft) {
    return {
      label: 'Profile draft waiting',
      detail: `${draft.versionLabel ?? 'Draft revision'} is ready for teacher review.`,
      target: 'learning',
    };
  }

  if (args.pendingCandidates.length > 0) {
    return {
      label: 'Learning facts need review',
      detail: `${args.pendingCandidates.length} candidate profile update${
        args.pendingCandidates.length === 1 ? '' : 's'
      } waiting.`,
      target: 'learning',
    };
  }

  const unavailable = getMemoryUnavailableNotice(args.memory);
  if (unavailable || !args.memory?.latestReadyStudentMemorySnapshot) {
    return {
      label: unavailable?.title ?? 'No memory snapshot yet',
      detail:
        unavailable?.detail ?? 'No established memory snapshot is available for this learner.',
      target: 'learning',
    };
  }

  return {
    label: 'No profile review items',
    detail: 'There are no profile drafts or candidate updates waiting.',
    target: 'learning',
  };
}

function getActivityLabel(item: StudentTimelineItem): string {
  if (item.displayName.trim()) return item.displayName;
  return item.type.replaceAll('_', ' ');
}

function StudentOverviewPendingCanvas({
  errorMessage,
  onRetry,
}: {
  errorMessage: string | null;
  onRetry: () => void;
}): React.JSX.Element {
  if (errorMessage) {
    return (
      <section className="student-overview-page student-area-theme" aria-live="polite">
        <div className="student-area-frame student-overview-frame">
          <article
            className="student-area-panel student-area-empty-state"
            data-testid="student-overview-unavailable"
          >
            <h2>Overview unavailable</h2>
            <p role="alert">{errorMessage}</p>
            <button type="button" className="workspace-secondary-btn" onClick={onRetry}>
              Retry
            </button>
          </article>
        </div>
      </section>
    );
  }

  return (
    <section className="student-overview-page student-area-theme" aria-busy="true">
      <div
        className="student-area-frame student-overview-frame"
        data-testid="student-overview-pending-canvas"
      >
        <span className="student-overview-sr-only" role="status">
          Loading student overview
        </span>

        {errorMessage ? (
          <p className="student-overview-error" role="alert">
            {errorMessage}
          </p>
        ) : null}

        <div className="student-overview-control-row" aria-hidden="true">
          <div className="student-overview-status-panel">
            <span className="student-overview-skeleton skeleton-kicker" />
            <span className="student-overview-skeleton skeleton-copy skeleton-copy-wide" />
            <span className="student-overview-skeleton skeleton-copy" />
            <div className="student-overview-pending-status">
              <span className="student-overview-skeleton skeleton-dot" />
              <span className="student-overview-skeleton skeleton-copy skeleton-copy-status" />
            </div>
          </div>

          <aside className="student-overview-operations student-overview-pending-operations">
            <span className="student-overview-skeleton skeleton-kicker" />
            {['one', 'two', 'three', 'four'].map((row) => (
              <div key={row} className="student-overview-pending-operation-row">
                <span className="student-overview-skeleton skeleton-operation-icon" />
                <span>
                  <span className="student-overview-skeleton skeleton-copy skeleton-copy-short" />
                  <span className="student-overview-skeleton skeleton-copy skeleton-copy-tiny" />
                </span>
              </div>
            ))}
          </aside>
        </div>

        <div className="student-overview-body student-overview-pending-body" aria-hidden="true">
          <div className="student-area-panel student-overview-panel student-overview-pending-panel pending-large">
            <span className="student-overview-skeleton skeleton-kicker" />
            <span className="student-overview-skeleton skeleton-copy skeleton-copy-wide" />
            <span className="student-overview-skeleton skeleton-copy" />
            <span className="student-overview-skeleton skeleton-copy skeleton-copy-short" />
          </div>
          <div className="student-area-panel student-overview-panel student-overview-pending-panel">
            <span className="student-overview-skeleton skeleton-kicker" />
            <span className="student-overview-skeleton skeleton-heading" />
            <span className="student-overview-skeleton skeleton-copy skeleton-copy-wide" />
            <span className="student-overview-skeleton skeleton-copy" />
          </div>
          <div className="student-overview-side-stack">
            <div className="student-overview-attention student-overview-pending-attention">
              <span className="student-overview-skeleton skeleton-dot" />
              <span className="student-overview-skeleton skeleton-copy skeleton-copy-wide" />
            </div>
            <div className="student-area-panel student-overview-panel student-overview-pending-panel">
              <span className="student-overview-skeleton skeleton-kicker" />
              <span className="student-overview-skeleton skeleton-copy skeleton-copy-wide" />
              <span className="student-overview-skeleton skeleton-copy" />
              <span className="student-overview-skeleton skeleton-copy skeleton-copy-short" />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export const StudentOverviewPage: React.FC = () => {
  const studioV2 = useStudioV2();
  const { student, studentId, studentLoading, studentError, studentReload, refreshStudent } =
    useStudentAreaContext();
  const [overviewData, setOverviewData] = useState<OverviewData>(EMPTY_OVERVIEW_DATA);
  const workspaceTimezone = useWorkspaceTimezone();
  const { reconcileTimezone, settings } = useWorkspaceSettings();
  const formatDateTime = (value?: string | null) =>
    formatTutorTime(value, workspaceTimezone, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [loadedOverviewKey, setLoadedOverviewKey] = useState<string | null>(null);
  const [overviewRetryCount, setOverviewRetryCount] = useState(0);
  const latestOverviewRequestRef = useRef(0);
  const currentOverviewKey = createOverviewKey(studentId);

  // Read beside the shell's student check instead of after it. The body waits for both.
  useEffect(() => {
    const requestId = latestOverviewRequestRef.current + 1;
    latestOverviewRequestRef.current = requestId;

    if (!studentId) {
      setOverviewData(EMPTY_OVERVIEW_DATA);
      setOverviewLoading(false);
      setOverviewError('Student ID is required.');
      setLoadedOverviewKey(null);
      return undefined;
    }

    const requestOverviewKey = createOverviewKey(studentId);
    setOverviewLoading(true);
    setOverviewError(null);

    const loadOverview = async () => {
      try {
        const surface = await getStudentOverviewSurface(studentId);
        if (latestOverviewRequestRef.current !== requestId) {
          return;
        }
        await reconcileTimezone(surface.scheduleBilling?.lessonWindows?.timezone);

        if (latestOverviewRequestRef.current !== requestId) {
          return;
        }

        setOverviewData({
          lifetimeTotals: surface.lifetimeTotals,
          profile: surface.profile,
          revisions: surface.revisions.items,
          memory: surface.memory,
          pendingCandidates: surface.pendingCandidates.items,
          timeline: surface.recentTimeline.items,
          scheduleBilling: surface.scheduleBilling ?? null,
        });
        setLoadedOverviewKey(requestOverviewKey);
        setOverviewError(null);
      } catch (error: unknown) {
        if (latestOverviewRequestRef.current !== requestId) {
          return;
        }
        setLoadedOverviewKey(null);
        setOverviewError(
          error instanceof Error ? error.message : 'Some overview context could not be loaded.',
        );
      } finally {
        if (latestOverviewRequestRef.current === requestId) {
          setOverviewLoading(false);
        }
      }
    };

    void loadOverview();

    return () => {
      latestOverviewRequestRef.current += 1;
    };
  }, [overviewRetryCount, studentId, studentReload, workspaceTimezone, reconcileTimezone]);

  // `student` is set only once this learner's own check has succeeded.
  const overviewReady =
    !studentLoading &&
    student !== null &&
    loadedOverviewKey === currentOverviewKey &&
    !overviewLoading;
  const shellLoading = studentLoading || !overviewReady;
  const studentAreaPath = (
    section: 'learning' | 'history' | 'schedule-billing' | 'schedule' | 'billing',
  ): string =>
    `/students/${encodeURIComponent(studentId)}/${studioV2 && section === 'schedule-billing' ? 'schedule' : section}`;

  if (!overviewReady) {
    // An overview failure waits for the student check, which names the more basic problem.
    const errorMessage = studentLoading ? null : (studentError ?? overviewError);
    if (studioV2 && !errorMessage) return <PageLoading page="overview" />;
    return (
      <StudentOverviewPendingCanvas
        errorMessage={errorMessage}
        onRetry={() => {
          if (studentError) void refreshStudent();
          else setOverviewRetryCount((current) => current + 1);
        }}
      />
    );
  }

  const renderedOverviewData = overviewData;
  const scheduleBilling = renderedOverviewData.scheduleBilling;
  const nextLessonTime = scheduleBilling?.nextLesson
    ? [
        formatDateTime(scheduleBilling.nextLesson.startsAt),
        workspaceTimezone && `Time zone: ${timezoneName(workspaceTimezone)}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : null;
  const profile = renderedOverviewData.profile?.structuredContent ?? null;
  const profileStatus = getProfileStatus({
    profile: renderedOverviewData.profile,
    revisions: renderedOverviewData.revisions,
    pendingCandidates: renderedOverviewData.pendingCandidates,
  });
  const suggestedFocus = getSuggestedFocus(renderedOverviewData.memory);
  const attentionItem = getAttentionItem({
    profile: renderedOverviewData.profile,
    revisions: renderedOverviewData.revisions,
    pendingCandidates: renderedOverviewData.pendingCandidates,
    memory: renderedOverviewData.memory,
  });
  const goals = compactList(profile?.primaryGoals ?? [], 1);
  const contexts = compactList(profile?.communicationContexts ?? [], 1);
  const strengths = compactList(profile?.stableStrengths ?? [], 2);
  const challenges = compactList(profile?.persistentChallenges ?? [], 2);
  const profileUpdatedAt = formatTutorTime(
    renderedOverviewData.profile?.updatedAt,
    workspaceTimezone,
    { month: 'short', day: 'numeric' },
  );

  const totals = renderedOverviewData.lifetimeTotals;
  const lifetimeStats = totals && (
    <section className="student-lifetime" aria-label="All-time student totals">
      <strong>All time</strong>
      <span>
        Completed lessons <b>{totals.completedLessons}</b>
      </span>
      <span>
        Payments received{' '}
        <b>
          {totals.payments
            .map((payment) => formatStudentPaymentAmount(payment.amountMinor, payment.currency))
            .join(' · ') || 'None recorded'}
        </b>
      </span>
    </section>
  );
  const portalAccess = (
    <StudentAccess
      key={studentId}
      studentId={studentId}
      workspaceId={settings?.workspaceId}
      archived={Boolean(student?.archivedAt)}
    />
  );
  if (studioV2) {
    const memoryUnavailable = getMemoryUnavailableNotice(renderedOverviewData.memory);
    const nextLesson = scheduleBilling?.nextLesson;
    const allGoals = profile?.primaryGoals ?? [];
    const goalsReadAsHeadline =
      allGoals.length <= 2 && allGoals.join(' ').length <= HEADLINE_GOALS_LENGTH;
    return (
      <section className="student-overview-page student-v2" aria-busy={shellLoading}>
        <header className="student-v2-overview-heading">
          <h2>Overview</h2>
          <Link
            className="product-button product-button--primary student-v2-start-assignment"
            to={`/?studentId=${encodeURIComponent(studentId)}`}
          >
            <Plus size={18} aria-hidden="true" />
            Start assignment
          </Link>
        </header>
        {(studentError || overviewError) && <p role="alert">{studentError ?? overviewError}</p>}
        {lifetimeStats}
        {portalAccess}
        <div className="student-v2-overview-composition">
          <section className="student-v2-overview-story" aria-label="Learner profile">
            <h3>What we are working toward</h3>
            {goalsReadAsHeadline ? (
              <p className="student-v2-overview-lead">
                {allGoals.length
                  ? allGoals.join('\n')
                  : profile
                    ? getStudentSummary(profile)
                    : 'Add learner context in Learning.'}
              </p>
            ) : (
              <LearnerGoals key={studentId} goals={allGoals} />
            )}
            <dl>
              <div className="student-v2-overview-focus">
                <dt>Current focus</dt>
                <dd>{suggestedFocus.title}</dd>
                {suggestedFocus.detail && (suggestedFocus.generatedAt || memoryUnavailable) && (
                  <dd
                    className="student-v2-overview-detail"
                    role={memoryUnavailable ? 'status' : undefined}
                  >
                    {suggestedFocus.detail}
                  </dd>
                )}
                {suggestedFocus.generatedAt && (
                  <dd className="student-v2-overview-provenance">
                    Updated {formatDateTime(suggestedFocus.generatedAt)}
                  </dd>
                )}
              </div>
              <div>
                <dt>Worth remembering</dt>
                <dd>{challenges.join(' · ') || 'No recurring challenges recorded yet.'}</dd>
              </div>
              <div>
                <dt>Interests</dt>
                <dd>
                  {compactList(profile?.interestsAndUsefulThemes ?? [], 3).join(' · ') ||
                    'No interests recorded yet.'}
                </dd>
              </div>
            </dl>
          </section>
          <aside className="student-v2-overview-practical" aria-label="At a glance">
            <h3>At a glance</h3>
            <div className="student-v2-overview-glance-item">
              <div className="student-v2-overview-credit">
                <span className="student-v2-overview-label">Lesson credits</span>
                {scheduleBilling ? (
                  <strong>{scheduleBilling.creditSummary.remaining}</strong>
                ) : (
                  <span>Not configured</span>
                )}
              </div>
              <Link to={studentAreaPath('billing')}>View billing</Link>
            </div>
            <div className="student-v2-overview-glance-item">
              <Link to={studentAreaPath('learning')}>Learner profile</Link>
              <p>{profileStatus.label}</p>
              {profileStatus.tone === 'attention' && (
                <p className="student-v2-overview-detail">{attentionItem.detail}</p>
              )}
            </div>
            <div className="student-v2-overview-glance-item">
              <span className="student-v2-overview-label">Latest payment</span>
              <p>{formatLatestPayment(scheduleBilling)}</p>
            </div>
          </aside>
          <section className="student-v2-overview-work" aria-label="Current work">
            <header>
              <h3>Current work</h3>
              <Link to={studentAreaPath('schedule')}>
                View schedule <ArrowRight size={16} aria-hidden="true" />
              </Link>
            </header>
            {nextLesson ? (
              <Link
                className="student-v2-overview-next-lesson"
                to={`${studentAreaPath('schedule')}#lesson-${nextLesson.id}`}
              >
                <CalendarDays size={21} aria-hidden="true" />
                <div>
                  <span className="student-v2-overview-label">Next lesson</span>
                  <time dateTime={nextLesson.startsAt}>{formatDateTime(nextLesson.startsAt)}</time>
                  <p>
                    {nextLesson.durationMinutes} min
                    {workspaceTimezone && ` · Time zone: ${timezoneName(workspaceTimezone)}`}
                  </p>
                </div>
                <ArrowRight size={16} aria-hidden="true" />
              </Link>
            ) : (
              <p>No upcoming lesson.</p>
            )}
            <StudentRecentAssignments
              key={studentId}
              studentId={studentId}
              studentName={student?.displayName ?? student?.student ?? 'Student'}
            />
          </section>
          <section className="student-v2-overview-activity" aria-label="Recent activity">
            <header>
              <h3>Recent activity</h3>
              <Link to={studentAreaPath('history')}>
                View history <ArrowRight size={16} aria-hidden="true" />
              </Link>
            </header>
            {renderedOverviewData.timeline.length ? (
              <ol>
                {renderedOverviewData.timeline.slice(0, 3).map((item) => (
                  <li key={`${item.type}-${item.createdAt}-${item.displayName}`}>
                    <span>{getActivityLabel(item)}</span>
                    <time dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time>
                  </li>
                ))}
              </ol>
            ) : (
              <p>No recorded activity yet.</p>
            )}
          </section>
        </div>
      </section>
    );
  }

  return (
    <section
      className={`student-overview-page student-area-theme${studioV2 ? ' student-v2' : ''}`}
      aria-busy={shellLoading}
    >
      <div
        className="student-area-frame student-overview-frame"
        data-testid="student-overview-layout"
      >
        {studentError || overviewError ? (
          <p className="student-overview-error" role="alert">
            {studentError ?? overviewError}
          </p>
        ) : null}

        {lifetimeStats}
        {portalAccess}
        <div className="student-overview-control-row">
          <article
            className="student-overview-status-panel"
            role="region"
            aria-label="Learner profile"
            data-overview-section="learner-profile"
            data-testid="student-overview-primary-story"
          >
            <p className="student-overview-section-label">Learner profile</p>
            <p>{getStudentSummary(profile)}</p>
            <Link
              className={`student-overview-status status-${profileStatus.tone}`}
              to={studentAreaPath('learning')}
              data-testid="student-overview-status-callout"
            >
              <span>
                <strong>{profileStatus.label}</strong>
                <small>{profileStatus.detail}</small>
              </span>
              <span className="student-overview-status-action">Open Learning</span>
            </Link>
          </article>

          <aside
            className="student-overview-operations"
            role="region"
            aria-label="Operations"
            data-overview-section="operations"
            data-overview-emphasis="secondary"
            data-testid="student-overview-secondary-operations"
          >
            <p className="student-overview-section-label">Operations</p>
            <Link
              to={studentAreaPath(studioV2 ? 'schedule' : 'schedule-billing')}
              className="student-overview-operation-row"
            >
              <span className="student-overview-operation-icon">Cal</span>
              <span>
                <strong>Next lesson</strong>
                <small>{nextLessonTime ?? 'Not scheduled yet'}</small>
              </span>
            </Link>
            <Link
              to={studentAreaPath(studioV2 ? 'billing' : 'schedule-billing')}
              className="student-overview-operation-row"
            >
              <span className="student-overview-operation-icon">Cr</span>
              <span>
                <strong>Lesson credits</strong>
                <small>{formatCredits(scheduleBilling)}</small>
              </span>
            </Link>
            <Link
              to={studentAreaPath(studioV2 ? 'billing' : 'schedule-billing')}
              className="student-overview-operation-row"
            >
              <span className="student-overview-operation-icon">Inv</span>
              <span>
                <strong>Latest payment</strong>
                <small>{formatLatestPayment(scheduleBilling)}</small>
              </span>
            </Link>
          </aside>
        </div>

        <div className="student-overview-body">
          <article
            className="student-area-panel student-overview-panel learner-snapshot"
            role="region"
            aria-label="Learner Snapshot"
            data-overview-section="learner-snapshot"
          >
            <header>
              <p className="student-overview-section-label">Learner Snapshot</p>
              <Link to={studentAreaPath('learning')}>View full profile</Link>
            </header>
            <div className="student-overview-profile-grid">
              <div>
                <span>Level</span>
                <strong className={studioV2 ? 'student-v2-level' : undefined}>
                  {profile?.overallLevel ?? 'Not set'}
                </strong>
              </div>
              <div>
                <span>Main goal</span>
                <p>
                  {goals[0]
                    ? compactDisplayText(goals[0], 92)
                    : contexts[0]
                      ? compactDisplayText(contexts[0], 92)
                      : 'Add the durable learning goal in Learning.'}
                </p>
              </div>
            </div>
            <div className="student-overview-signal-grid">
              <div>
                <span>Strengths</span>
                <ul>
                  {(strengths.length > 0 ? strengths : ['Add stable strengths']).map((item) => (
                    <li key={item}>{truncateText(item, 88)}</li>
                  ))}
                </ul>
              </div>
              <div>
                <span>Challenges</span>
                <ul>
                  {(challenges.length > 0 ? challenges : ['Add persistent challenges']).map(
                    (item) => (
                      <li key={item}>{truncateText(item, 88)}</li>
                    ),
                  )}
                </ul>
              </div>
            </div>
            <p className="student-overview-meta">Profile record updated {profileUpdatedAt}</p>
          </article>

          <article
            className="student-area-panel student-overview-panel suggested-focus"
            role="region"
            aria-label="Suggested focus"
            data-overview-section="suggested-focus"
          >
            <header>
              <p className="student-overview-section-label">Suggested focus</p>
              <span>{suggestedFocus.badge}</span>
            </header>
            <h3>{suggestedFocus.title}</h3>
            <p>{suggestedFocus.detail}</p>
            {suggestedFocus.generatedAt ? (
              <small className="student-overview-focus-provenance">
                Memory-generated suggestion · Snapshot generated{' '}
                {formatDateTime(suggestedFocus.generatedAt)}
              </small>
            ) : null}
            <Link to={studentAreaPath('learning')}>Open Learning</Link>
          </article>

          <aside className="student-overview-side-stack">
            <Link
              to={studentAreaPath(attentionItem.target)}
              className="student-overview-attention"
              data-overview-section="attention"
            >
              <span aria-hidden="true">!</span>
              <span>
                <strong>{attentionItem.label}</strong>
                <small>{attentionItem.detail}</small>
              </span>
            </Link>

            <article
              className="student-area-panel student-overview-panel recent-activity"
              role="region"
              aria-label="Recent Activity"
              data-overview-section="recent-activity"
            >
              <header>
                <p className="student-overview-section-label">Recent Activity</p>
                <Link to={studentAreaPath('history')}>View history</Link>
              </header>
              {renderedOverviewData.timeline.length > 0 ? (
                <ol>
                  {renderedOverviewData.timeline.slice(0, 3).map((item) => (
                    <li key={`${item.type}-${item.createdAt}-${item.displayName}`}>
                      <time dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time>
                      <span>{getActivityLabel(item)}</span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="student-overview-muted">
                  Lesson and profile events will collect here as this student works through the new
                  flow.
                </p>
              )}
            </article>
          </aside>
        </div>

        {!studioV2 && (
          <p className="student-overview-note">Small, regular steps create real progress.</p>
        )}
      </div>
    </section>
  );
};
