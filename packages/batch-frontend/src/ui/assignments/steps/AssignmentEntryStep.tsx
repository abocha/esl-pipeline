import { AlertCircle, Check, ChevronDown, ChevronUp, FileCheck2, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { useWorkspaceTimezone } from '../../../context/WorkspaceTimezoneContext';
import type { StudentOption } from '../../../utils/api';
import { LessonSummary } from '../../lessons/LessonSummary';
import type {
  AssignmentEntryView,
  RecentAssignmentItem,
  RecentAssignmentLineage,
  RecentAssignmentState,
} from '../../minimal/MinimalAssignment.entry-state';
import { lessonCompletionLabel, lessonHasEnded } from '../../students/LessonChargeReview';
import { assignmentLink } from '../../students/LessonHomeworkAction';
import { LoadingPlaceholder } from '../../system/LoadingPlaceholder';
import { ProductButton } from '../../system/ProductButton';
import { ProductNotice } from '../../system/ProductNotice';
import { LessonSourceChoice, type LessonSourceMode } from './LessonSourceChoice';
import { StudentStep } from './StudentStep';

export interface AssignmentEntrySummary {
  learnerName: string;
  state: RecentAssignmentState;
  origin: 'new' | 'resume';
}

interface AssignmentEntryStepProps {
  view: AssignmentEntryView;
  recentLoading: boolean;
  recentError: string | null;
  recentLineages: RecentAssignmentLineage[];
  recentHasMore: boolean;
  recentLoadingMore: boolean;
  recentLoadMoreError: string | null;
  selectedRecentId: string;
  learners: StudentOption[];
  context?: {
    hasLesson: boolean;
    studentId: string;
    lessonId: string;
    lesson: StudentLessonDto | null;
    /** The workflow header already shows this exact lesson. */
    lessonInHeader?: boolean;
    /** The tutor opened the Student step; Continue leads back to this lesson's source. */
    reviewingStudent?: boolean;
    retrying: boolean;
    loading: boolean;
    onRetry: () => void;
  };
  learnerLoading: boolean;
  learnerError: string | null;
  selectedLearnerId: string;
  opening: boolean;
  starting: boolean;
  summary: AssignmentEntrySummary | null;
  onEnterResume: () => void;
  onEnterNew: () => void;
  onChangeChoice: () => void;
  onSelectRecent: (id: string) => void;
  onRetryRecent: () => Promise<unknown>;
  onLoadMoreRecent: () => Promise<void> | void;
  onOpenRecent: () => void;
  onSelectLearner: (id: string) => void;
  onRetryLearners: () => void;
  onStartNew: (
    displayed?: { lesson: StudentLessonDto; ended: boolean },
    source?: LessonSourceMode,
  ) => void;
  onChangeAssignment: () => void;
}

const INITIAL_LINEAGE_COUNT = 4;
const LINEAGE_REVEAL_COUNT = 8;

function RecentStateIcon({ item }: { item: RecentAssignmentItem }) {
  const iconProps = { size: 16, strokeWidth: 2 };
  if (item.state === 'published') return <Check {...iconProps} aria-hidden="true" />;
  if (item.state === 'ready-to-share') return <FileCheck2 {...iconProps} aria-hidden="true" />;
  if (item.state === 'in-progress') return <RefreshCw {...iconProps} aria-hidden="true" />;
  if (item.state === 'needs-attention') return <AlertCircle {...iconProps} aria-hidden="true" />;
  const stepNumber = {
    student: '1',
    source: '2',
    context: '3',
    assignment: '4',
    review: '5',
  } satisfies Record<RecentAssignmentItem['destination'], string>;
  return <span aria-hidden="true">{stepNumber[item.destination]}</span>;
}

function RecentState({ item }: { item: RecentAssignmentItem }) {
  return (
    <span className="assignment-entry-step__recent-state">
      <span className="assignment-entry-step__recent-state-icon">
        <RecentStateIcon item={item} />
      </span>
      <span>
        <strong>{item.statusLabel}</strong>
        <span>{item.timeLabel}</span>
      </span>
    </span>
  );
}

function formatSummaryState(state: RecentAssignmentState): string {
  if (state === 'in-progress') return 'In progress';
  if (state === 'ready-to-share') return 'Ready to share';
  if (state === 'needs-attention') return 'Needs attention';
  return state.charAt(0).toUpperCase() + state.slice(1);
}

export function AssignmentEntryStep({
  view,
  recentLoading,
  recentError,
  recentLineages,
  recentHasMore,
  recentLoadingMore,
  recentLoadMoreError,
  selectedRecentId,
  learners,
  context,
  learnerLoading,
  learnerError,
  selectedLearnerId,
  opening,
  starting,
  summary,
  onEnterResume,
  onEnterNew,
  onChangeChoice,
  onSelectRecent,
  onRetryRecent,
  onLoadMoreRecent,
  onOpenRecent,
  onSelectLearner,
  onRetryLearners,
  onStartNew,
  onChangeAssignment,
}: AssignmentEntryStepProps) {
  const timezone = useWorkspaceTimezone();
  const [visibleLineageCount, setVisibleLineageCount] = useState(INITIAL_LINEAGE_COUNT);
  const [expandedLineageIds, setExpandedLineageIds] = useState<Set<string>>(() => new Set());
  const [retryingRecent, setRetryingRecent] = useState(false);
  const [chosenSource, setChosenSource] = useState<LessonSourceMode | null>(null);
  const entryRef = useRef<HTMLElement>(null);
  const entryRegionProps = { ref: entryRef, tabIndex: -1, className: 'assignment-entry-step' };
  const recentItems = useMemo(
    () => recentLineages.flatMap((lineage) => [lineage.latest, ...lineage.olderVersions]),
    [recentLineages],
  );
  const selectedRecent = recentItems.find((item) => item.id === selectedRecentId) ?? null;
  const selectedLearner = learners.find((learner) => learner.id === selectedLearnerId) ?? null;
  const routeChangeDisabled = opening || starting;

  useEffect(() => {
    if (view !== 'resume') {
      setVisibleLineageCount(INITIAL_LINEAGE_COUNT);
      setExpandedLineageIds(new Set());
    }
  }, [view]);

  useEffect(() => {
    const selectedLineage = recentLineages.find((lineage) =>
      lineage.olderVersions.some((item) => item.id === selectedRecentId),
    );
    if (!selectedLineage) return;
    setExpandedLineageIds((current) => {
      if (current.has(selectedLineage.id)) return current;
      const next = new Set(current);
      next.add(selectedLineage.id);
      return next;
    });
  }, [recentLineages, selectedRecentId]);

  const revealMoreLineages = async () => {
    const nextCount = visibleLineageCount + LINEAGE_REVEAL_COUNT;
    setVisibleLineageCount(nextCount);
    if (nextCount > recentLineages.length && recentHasMore) await onLoadMoreRecent();
  };

  // Keep focus in the entry step when an action replaces or disables its trigger.
  const focusEntry = () => entryRef.current?.focus({ preventScroll: true });

  const changeEntryChoice = () => {
    focusEntry();
    onChangeChoice();
  };

  const retryRecent = async () => {
    focusEntry();
    setRetryingRecent(true);
    try {
      await onRetryRecent();
    } finally {
      setRetryingRecent(false);
    }
  };

  if (view === 'choice') {
    return (
      <section {...entryRegionProps} aria-label="Assignment entry">
        <div className="assignment-entry-step__choices">
          <ProductButton
            type="button"
            variant="secondary"
            disabled={recentLoading || (!recentError && recentItems.length === 0)}
            onClick={() => {
              focusEntry();
              onEnterResume();
            }}
          >
            Resume recent work
          </ProductButton>
          <ProductButton
            type="button"
            disabled={recentLoading}
            onClick={() => {
              focusEntry();
              onEnterNew();
            }}
          >
            Start new assignment
          </ProductButton>
        </div>
        {recentLoading || retryingRecent ? (
          <LoadingPlaceholder label="Loading recent work" kind="inline" count={1} />
        ) : recentError ? (
          <p className="assignment-entry-step__status" role="status">
            Could not load recent work.
          </p>
        ) : null}
      </section>
    );
  }

  if (view === 'resume') {
    return (
      <section {...entryRegionProps} aria-label="Resume recent work">
        <ProductButton
          type="button"
          variant="quiet"
          disabled={routeChangeDisabled}
          onClick={changeEntryChoice}
        >
          Change choice
        </ProductButton>
        {recentLoading ? (
          <LoadingPlaceholder label="Loading recent work" />
        ) : recentError ? (
          <ProductNotice
            className="assignment-entry-step__notice"
            tone="error"
            title="Could not load recent work"
          >
            <p>{recentError}</p>
            <ProductButton
              type="button"
              variant="secondary"
              busy={retryingRecent}
              onClick={() => void retryRecent()}
            >
              {retryingRecent ? 'Retrying…' : 'Try again'}
            </ProductButton>
          </ProductNotice>
        ) : (
          <>
            <fieldset className="assignment-entry-step__recent-list" aria-busy={recentLoadingMore}>
              <legend>Recent assignments</legend>
              {recentLineages.slice(0, visibleLineageCount).map((lineage) => {
                const { latest, olderVersions } = lineage;
                const expanded = expandedLineageIds.has(lineage.id);
                const versionCount = olderVersions.length + 1;
                const historyId = `assignment-lineage-${lineage.id}`;
                return (
                  <div key={lineage.id} className="assignment-entry-step__recent-lineage">
                    <div
                      className={`assignment-entry-step__recent-row assignment-entry-step__recent-row--${latest.statusTone}${latest.id === selectedRecentId ? ' is-selected' : ''}`}
                    >
                      <input
                        id={`recent-assignment-${latest.id}`}
                        type="radio"
                        name="recent-assignment"
                        aria-label={`${latest.learnerName}, ${latest.recoveryAnchor ?? latest.activityLabel}, ${latest.statusLabel}, ${latest.timeLabel}`}
                        checked={latest.id === selectedRecentId}
                        disabled={opening}
                        onChange={() => onSelectRecent(latest.id)}
                      />
                      <label
                        htmlFor={`recent-assignment-${latest.id}`}
                        className="assignment-entry-step__recent-learner"
                      >
                        {latest.learnerName}
                      </label>
                      <div className="assignment-entry-step__recent-anchor">
                        <label htmlFor={`recent-assignment-${latest.id}`}>
                          {latest.recoveryAnchor ?? latest.activityLabel}
                        </label>
                        {versionCount > 1 ? (
                          <span className="assignment-entry-step__version-disclosure">
                            <span>Latest rerun ·</span>
                            <button
                              type="button"
                              className="assignment-entry-step__version-pill"
                              aria-label={`${versionCount} versions`}
                              aria-expanded={expanded}
                              aria-controls={historyId}
                              onClick={() =>
                                setExpandedLineageIds((current) => {
                                  const next = new Set(current);
                                  if (expanded) next.delete(lineage.id);
                                  else next.add(lineage.id);
                                  return next;
                                })
                              }
                            >
                              {versionCount} versions
                              {expanded ? (
                                <ChevronUp size={15} aria-hidden="true" />
                              ) : (
                                <ChevronDown size={15} aria-hidden="true" />
                              )}
                            </button>
                          </span>
                        ) : latest.sourceJobId ? (
                          <span className="assignment-entry-step__version-note">Rerun</span>
                        ) : null}
                      </div>
                      <label
                        htmlFor={`recent-assignment-${latest.id}`}
                        className="assignment-entry-step__recent-state-cell"
                      >
                        <RecentState item={latest} />
                      </label>
                    </div>
                    {expanded ? (
                      <div
                        id={historyId}
                        className="assignment-entry-step__version-list"
                        role="group"
                        aria-label={`Versions for ${latest.learnerName}`}
                      >
                        {olderVersions.map((version) => {
                          const versionLabel = version.sourceJobId ? 'Previous rerun' : 'Original';
                          return (
                            <div
                              key={version.id}
                              className={`assignment-entry-step__version-row assignment-entry-step__recent-row--${version.statusTone}`}
                            >
                              <input
                                id={`recent-assignment-${version.id}`}
                                type="radio"
                                name="recent-assignment"
                                aria-label={`${versionLabel}, ${version.statusLabel}, ${version.timeLabel}`}
                                checked={version.id === selectedRecentId}
                                disabled={opening}
                                onChange={() => onSelectRecent(version.id)}
                              />
                              <label htmlFor={`recent-assignment-${version.id}`}>
                                {versionLabel}
                              </label>
                              <label
                                htmlFor={`recent-assignment-${version.id}`}
                                className="assignment-entry-step__recent-state-cell"
                              >
                                <RecentState item={version} />
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </fieldset>
            {visibleLineageCount < recentLineages.length || recentHasMore ? (
              <button
                type="button"
                className="product-button product-button--quiet assignment-entry-step__show-older"
                disabled={recentLoadingMore}
                onClick={() => void revealMoreLineages()}
              >
                {recentLoadingMore
                  ? 'Loading…'
                  : visibleLineageCount <= INITIAL_LINEAGE_COUNT
                    ? 'Show older assignments'
                    : 'Load more'}
              </button>
            ) : null}
            {recentLoadMoreError ? (
              <div className="assignment-entry-step__load-more-error" role="alert">
                <span>{recentLoadMoreError}</span>
                <button
                  type="button"
                  className="product-button product-button--quiet"
                  onClick={() => void onLoadMoreRecent()}
                >
                  Try again
                </button>
              </div>
            ) : null}
            <ProductButton
              busy={opening}
              disabled={!selectedRecent || opening}
              onClick={onOpenRecent}
            >
              {opening ? 'Opening…' : (selectedRecent?.actionLabel ?? 'Continue assignment')}
            </ProductButton>
          </>
        )}
      </section>
    );
  }

  if (view === 'new') {
    const changeChoice =
      context && !context.reviewingStudent && !starting ? (
        <Link className="product-button product-button--quiet" to="/assignments/new">
          Change choice
        </Link>
      ) : (
        <ProductButton
          type="button"
          variant="quiet"
          disabled={routeChangeDisabled}
          onClick={changeEntryChoice}
        >
          Change choice
        </ProductButton>
      );
    if (learnerError) {
      return (
        <section {...entryRegionProps} aria-label="Start new assignment">
          {changeChoice}
          <ProductNotice
            className="assignment-entry-step__notice"
            tone="error"
            title="Could not load learners"
          >
            <p>{learnerError}</p>
            <ProductButton
              type="button"
              variant="secondary"
              busy={learnerLoading}
              onClick={() => {
                focusEntry();
                onRetryLearners();
              }}
            >
              {learnerLoading ? 'Retrying…' : 'Try again'}
            </ProductButton>
          </ProductNotice>
        </section>
      );
    }
    if (
      context &&
      !context.reviewingStudent &&
      (context.hasLesson || !learners.some((learner) => learner.id === context.studentId))
    ) {
      const { lesson, studentId, lessonId } = context;
      const validLearner = selectedLearner && selectedLearner.id === studentId;
      const checking = learnerLoading || (validLearner && lessonId && context.loading);
      const verified =
        validLearner && lesson && lesson.id === lessonId && lesson.studentId === studentId;
      const available =
        verified &&
        (lesson.status === 'scheduled' || lesson.status === 'completed') &&
        (context.retrying || lesson.homework.status === 'not_started');
      const ended = Boolean(lesson && lessonHasEnded(lesson));
      const completesLesson = available && lesson.status === 'scheduled' && ended;
      const existing = verified ? assignmentLink(lesson) : null;
      if (available && !checking)
        return (
          <section
            {...entryRegionProps}
            className="assignment-step assignment-step--source"
            aria-label="Start new assignment"
          >
            <header className="lesson-source-header">
              <div>
                <h2>Add lesson source</h2>
                <p>
                  {completesLesson
                    ? `Choosing a source completes the lesson · ${lessonCompletionLabel(lesson)}`
                    : lesson.status === 'scheduled'
                      ? `The lesson stays scheduled for now. After it ends, continuing this assignment completes it · ${lessonCompletionLabel(lesson)}`
                      : 'Choosing a source does not change the lesson status or charge.'}
                </p>
              </div>
            </header>
            {context.lessonInHeader ? null : (
              <LessonSummary
                lesson={lesson}
                timezone={timezone}
                studentName={selectedLearner.name}
              />
            )}
            {/* Opening the link saves nothing. Choosing a source starts the assignment. */}
            <LessonSourceChoice
              mode={starting ? chosenSource : null}
              busy={starting}
              onChoose={(mode) => {
                setChosenSource(mode);
                onStartNew({ lesson, ended }, mode);
              }}
            />
          </section>
        );
      return (
        <section
          {...entryRegionProps}
          className="assignment-entry-step assignment-entry-step--lesson"
          aria-label="Start new assignment"
        >
          {changeChoice}
          {checking ? (
            <LoadingPlaceholder label="Checking lesson" count={1} />
          ) : !verified ? (
            <div className="assignment-entry-step__empty">
              <p role="alert">
                {!validLearner
                  ? 'This learner is unavailable.'
                  : 'Could not verify this lesson for the selected learner.'}
              </p>
              {validLearner && lessonId && (
                <ProductButton type="button" variant="secondary" onClick={context.onRetry}>
                  Try again
                </ProductButton>
              )}
            </div>
          ) : (
            <>
              {context.lessonInHeader ? null : (
                <LessonSummary
                  lesson={lesson}
                  timezone={timezone}
                  studentName={selectedLearner.name}
                />
              )}
              {existing ? (
                <>
                  <p role="alert">This lesson already has an assignment.</p>
                  <Link className="product-button product-button--primary" to={existing.to}>
                    {existing.label}
                  </Link>
                </>
              ) : (
                <p role="alert">
                  This lesson is no longer available for a new assignment.{' '}
                  <Link to={`/students/${encodeURIComponent(studentId)}/schedule`}>
                    Review schedule
                  </Link>
                </p>
              )}
            </>
          )}
        </section>
      );
    }
    return (
      <section {...entryRegionProps} aria-label="Start new assignment">
        {changeChoice}
        {!learnerLoading && learners.length === 0 ? (
          <div className="assignment-entry-step__empty">
            <p>No learners are available yet.</p>
            <Link to="/students">Manage learners</Link>
          </div>
        ) : (
          <>
            <StudentStep
              students={learners}
              selectedStudentId={selectedLearnerId}
              selectionLocked={starting}
              loading={learnerLoading}
              error={null}
              onSelect={onSelectLearner}
            />
            {!learnerLoading && (
              <ProductButton
                type="button"
                busy={starting}
                disabled={!selectedLearner}
                onClick={() => onStartNew()}
              >
                {starting ? 'Starting…' : 'Continue'}
              </ProductButton>
            )}
          </>
        )}
      </section>
    );
  }

  if (!summary) return null;
  return (
    <section
      className="assignment-entry-step assignment-entry-step__summary"
      aria-label="Current assignment"
    >
      <div>
        <p>{summary.origin === 'new' ? 'Started new assignment' : 'Reopened assignment'}</p>
        <h3>{summary.learnerName}</h3>
        <span>{formatSummaryState(summary.state)}</span>
      </div>
      <button
        type="button"
        className="product-button product-button--quiet"
        onClick={onChangeAssignment}
      >
        Change assignment
      </button>
    </section>
  );
}
