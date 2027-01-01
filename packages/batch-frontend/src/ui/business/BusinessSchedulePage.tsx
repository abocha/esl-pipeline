import { CalendarDays, ChevronDown, RefreshCw } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { useWorkspaceSettings, useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import {
  type BusinessScheduleSurface,
  getBusinessScheduleSurface,
  getStudentLesson,
  hideStudentLessonFollowupReminder,
  undoLatestHiddenStudentReminder,
  updateStudentLesson,
} from '../../utils/api';
import { dateTimeInputInTimezone } from '../../utils/scheduling-time';
import { normalizeTimezone, timezoneName } from '../../utils/timezones';
import { CalendarSchedulingPanel } from '../calendar/CalendarSchedulingPanel';
import { LearnerRequests } from '../calendar/LearnerRequests';
import {
  isUpcomingScheduledLesson,
  useCalendarLessonCancellation,
} from '../calendar/useCalendarLessonCancellation';
import { LessonPanel } from '../lessons/LessonPanel';
import { LessonRow } from '../lessons/LessonRow';
import { LessonSummary } from '../lessons/LessonSummary';
import { useScheduleStudent } from '../lessons/ScheduleStudentField';
import { usePublishingLessons, withPublishedHomework } from '../lessons/usePublishingLessons';
import {
  lessonChargeLabel,
  lessonHasEnded,
  useLessonChargeReview,
} from '../students/LessonChargeReview';
import { LessonHomeworkAction } from '../students/LessonHomeworkAction';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';
import { BusinessInfoHint } from './BusinessInfoHint';
import { formatDate, formatDateTime, formatMoney } from './business-format';

function formatReminderLessonDetail(
  summary?: BusinessScheduleSurface['reminders'][number]['lessonSummary'] | null,
  timezone?: string,
): string {
  if (!summary) return 'Lesson no longer available';
  const topic = summary.title?.trim();
  const date = summary.startsAt ? formatDateTime(summary.startsAt, timezone) : 'Not scheduled yet';
  return topic ? `${date} · ${topic}` : date;
}
interface BusinessSchedulePageProps {
  /** Set by a page that owns the Schedule lesson button. */
  scheduling?: boolean;
  onSchedulingClose?: () => void;
}
export const BusinessSchedulePage: React.FC<BusinessSchedulePageProps> = ({
  scheduling = false,
  onSchedulingClose,
}) => {
  const studioV2 = useStudioV2();
  const scheduleStudent = useScheduleStudent(scheduling);
  const [openTarget, setOpenTarget] = useState<{
    id: string;
    studentId: string;
    studentName: string;
  } | null>(null);
  // A follow-up can point to a lesson outside the agenda's date range.
  const [distantLesson, setDistantLesson] = useState<StudentLessonDto | null>(null);
  const calendarCancellation = useCalendarLessonCancellation();
  const { requestChargeReview, chargeReview } = useLessonChargeReview();
  const tutorTimezone = useWorkspaceTimezone();
  const { reconcileTimezone } = useWorkspaceSettings();
  const [fromOverride, setFromOverride] = useState<string | undefined>();
  const [toOverride, setToOverride] = useState<string | undefined>();
  const [surface, setSurface] = useState<BusinessScheduleSurface | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingLessonId, setSavingLessonId] = useState<string | null>(null);
  const [showOlderFollowups, setShowOlderFollowups] = useState(false);
  const [openLessonActionsId, setOpenLessonActionsId] = useState<string | null>(null);
  const surfaceRef = useRef<HTMLElement>(null);
  const latestLoadRequestRef = useRef(0);
  const from = fromOverride ?? surface?.from ?? '';
  const to = toOverride ?? surface?.to ?? '';
  useEffect(() => {
    if (openLessonActionsId === null) return;
    const menu = surfaceRef.current?.querySelector<HTMLElement>(
      '.business-status-actions:has(> button[aria-expanded="true"])',
    );
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu?.contains(event.target)) {
        setOpenLessonActionsId(null);
      }
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      menu?.querySelector<HTMLButtonElement>(':scope > button')?.focus();
      setOpenLessonActionsId(null);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [openLessonActionsId]);
  const load = useCallback(async () => {
    const requestId = latestLoadRequestRef.current + 1;
    latestLoadRequestRef.current = requestId;
    setLoading(true);
    setError(null);
    try {
      const range =
        fromOverride === undefined && toOverride === undefined
          ? {}
          : { from: fromOverride, to: toOverride };
      const nextSurface = await getBusinessScheduleSurface(range);
      if (latestLoadRequestRef.current !== requestId) return;
      await reconcileTimezone(nextSurface.settings.timezone);
      if (latestLoadRequestRef.current !== requestId) return;
      setSurface(nextSurface);
    } catch (loadError: unknown) {
      if (latestLoadRequestRef.current !== requestId) return;
      setError(loadError instanceof Error ? loadError.message : 'Business schedule failed.');
    } finally {
      if (latestLoadRequestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [fromOverride, toOverride, tutorTimezone, reconcileTimezone]);
  useEffect(() => {
    void load();
    return () => {
      latestLoadRequestRef.current += 1;
    };
  }, [load]);
  usePublishingLessons(
    [...(surface?.lessons ?? []), ...(distantLesson ? [distantLesson] : [])],
    (updated) => {
      setSurface(
        (current) =>
          current && { ...current, lessons: withPublishedHomework(current.lessons, updated) },
      );
      setDistantLesson(
        (current) => current && (withPublishedHomework([current], updated)[0] ?? current),
      );
    },
  );
  const runLessonStatus = async (
    lesson: StudentLessonDto,
    status: 'completed' | 'no_show',
    skipHomeworkFollowup = false,
  ) => {
    surfaceRef.current
      ?.querySelector<HTMLElement>('.business-status-actions > button[aria-expanded="true"]')
      ?.focus();
    setOpenLessonActionsId(null);
    setSavingLessonId(lesson.id);
    setError(null);
    try {
      const current = skipHomeworkFollowup
        ? await getStudentLesson(lesson.studentId, lesson.id)
        : lesson;
      if (skipHomeworkFollowup && (current.status !== 'scheduled' || !lessonHasEnded(current))) {
        await load();
        return;
      }
      const reviewed =
        status === 'completed' ? await requestChargeReview(lesson.studentId, current) : current;
      if (!reviewed) return;
      await updateStudentLesson(lesson.studentId, lesson.id, {
        status,
        expectedStatus: 'scheduled',
        ...(status === 'completed'
          ? { expectedPlannedCharge: reviewed.plannedCharge }
          : { consumesCredit: false }),
        ...(skipHomeworkFollowup ? { skipHomeworkFollowup: true } : {}),
      });
      await load();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : 'Unable to update lesson.');
    } finally {
      setSavingLessonId(null);
    }
  };
  const runHomework = async (lessonId: string, action: () => Promise<void>) => {
    if (!lessonId || savingLessonId !== null) return;
    setSavingLessonId(lessonId);
    setError(null);
    try {
      await action();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : 'Unable to start homework.');
    } finally {
      setSavingLessonId(null);
    }
  };
  const runHideReminder = async (
    reminder: NonNullable<BusinessScheduleSurface['reminders'][number]>,
  ) => {
    if (!reminder.lessonId) return;
    setSavingLessonId(reminder.lessonId);
    setError(null);
    try {
      await hideStudentLessonFollowupReminder(reminder.studentId, reminder.lessonId);
      await load();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : 'Unable to hide reminder.');
    } finally {
      setSavingLessonId(null);
    }
  };
  const runUndoHiddenReminder = async () => {
    const latest = surface?.latestHiddenReminder;
    if (!latest) return;
    setSavingLessonId(latest.lessonId);
    setError(null);
    try {
      await undoLatestHiddenStudentReminder(latest.studentId);
      await load();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : 'Unable to undo reminder.');
    } finally {
      setSavingLessonId(null);
    }
  };
  useEffect(() => {
    setDistantLesson(null);
    if (!openTarget || !surface || surface.lessons.some((item) => item.id === openTarget.id))
      return;
    let current = true;
    getStudentLesson(openTarget.studentId, openTarget.id).then(
      (lesson) => current && setDistantLesson(lesson),
      () => {
        if (!current) return;
        setError('Could not open this lesson. Try again.');
        setOpenTarget(null);
      },
    );
    return () => {
      current = false;
    };
  }, [openTarget, surface]);
  const saveLesson = async (
    lesson: StudentLessonDto,
    update: Parameters<typeof updateStudentLesson>[2],
  ) => {
    setSavingLessonId(lesson.id);
    try {
      await updateStudentLesson(lesson.studentId, lesson.id, update);
      await load();
      return null;
    } catch (failure: unknown) {
      return failure instanceof Error ? failure.message : 'Unable to update lesson.';
    } finally {
      setSavingLessonId(null);
    }
  };
  if (
    (loading && !surface) ||
    (surface && tutorTimezone && normalizeTimezone(surface.settings.timezone) !== tutorTimezone)
  ) {
    return (
      <section className="business-dashboard-surface">
        <header className="business-agenda-heading">
          <h2>Schedule</h2>
        </header>
        {error ? (
          <>
            <p className="business-empty" role="alert">
              {error}
            </p>
            <button type="button" onClick={() => void load()}>
              Retry
            </button>
          </>
        ) : (
          <LoadingPlaceholder label="Loading business schedule" kind="agenda" />
        )}
      </section>
    );
  }
  if (!surface) {
    return (
      <section className="business-dashboard-surface">
        <header className="business-agenda-heading">
          <h2>Schedule</h2>
        </header>
        <div className="business-empty" role="alert">
          <p>{error ?? 'Schedule unavailable.'}</p>
          <button type="button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      </section>
    );
  }
  const timezone = tutorTimezone ?? surface.settings.timezone;
  const timezoneDisplay = timezoneName(timezone);
  const dayKey = (value: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(value));
  const todayKey = dayKey(surface.generatedAt);
  const days = new Map<string, BusinessScheduleSurface['lessons']>();
  for (const lesson of surface.lessons) {
    if (lesson.status === 'canceled' && lesson.schedulingSource === 'calendar') continue;
    const key = dayKey(lesson.startsAt);
    const items = days.get(key) ?? [];
    items.push(lesson);
    days.set(key, items);
  }
  const followups = surface.reminders.filter((item) => item.type === 'lesson_followup');
  const otherReminders = surface.reminders.filter((item) => item.type !== 'lesson_followup');
  const visibleFollowups = showOlderFollowups ? followups : followups.slice(0, 4);
  const openLesson = openTarget
    ? (surface.lessons.find((item) => item.id === openTarget.id) ?? distantLesson)
    : null;
  const schedulePath = (studentId: string) => `/students/${encodeURIComponent(studentId)}/schedule`;
  const retainedPeriodNotice = `Showing lessons for ${surface.from} – ${surface.to}.`;
  return (
    <section ref={surfaceRef} className="business-dashboard-surface" aria-busy={loading}>
      {openLesson ? null : chargeReview}
      {calendarCancellation.dialog}
      <CalendarSchedulingPanel
        workspaceId={surface.workspaceId}
        timezone={timezone}
        onLedgerRefresh={load}
        onCalendarStatus={calendarCancellation.onCalendarStatus}
        {...(scheduling && studioV2
          ? {
              scheduling: {
                studentField: scheduleStudent.field,
                onClose: () => onSchedulingClose?.(),
              },
              studentId: scheduleStudent.student?.id,
              studentName: scheduleStudent.student?.name,
              invitationName: scheduleStudent.student?.invitationName,
              email: scheduleStudent.student?.email,
              defaultDurationMinutes: scheduleStudent.student?.defaultDurationMinutes,
              renderScheduled: (slot, close) => {
                const created = surface.lessons.find(
                  (item) =>
                    item.studentId === scheduleStudent.student?.id &&
                    dateTimeInputInTimezone(item.startsAt, timezone) ===
                      `${slot.startDate}T${slot.localTime}`,
                );
                return created ? (
                  <button
                    type="button"
                    className="product-button product-button--primary"
                    onClick={() => {
                      close();
                      setOpenTarget(created);
                    }}
                  >
                    Open lesson
                  </button>
                ) : (
                  // The lesson can sit outside the agenda's date range.
                  <Link
                    className="product-button product-button--secondary"
                    to={schedulePath(scheduleStudent.student!.id)}
                    onClick={close}
                  >
                    Student schedule
                  </Link>
                );
              },
            }
          : {})}
      />
      {openLesson ? (
        <LessonPanel
          key={openLesson.id}
          lesson={openLesson}
          studentName={openTarget?.studentName ?? ''}
          timezone={timezone}
          busy={savingLessonId !== null}
          error={error}
          chargeReview={chargeReview}
          cancellation={calendarCancellation}
          scheduleLink={schedulePath(openLesson.studentId)}
          homeworkAction={
            <LessonHomeworkAction
              lesson={openLesson}
              disabled={savingLessonId !== null}
              run={runHomework}
              reviewCharge={requestChargeReview}
              className="product-button product-button--primary"
            />
          }
          onComplete={(withoutHomework) =>
            void runLessonStatus(openLesson, 'completed', withoutHomework)
          }
          onNoShow={() => void runLessonStatus(openLesson, 'no_show')}
          onSave={(update) => saveLesson(openLesson, update)}
          onClose={() => setOpenTarget(null)}
        />
      ) : null}
      <LearnerRequests workspaceId={surface.workspaceId} timezone={timezone} />
      <div className="business-agenda-heading">
        <div className="business-schedule-title">
          <h2>Schedule</h2>
          <Link
            className="business-timezone"
            to="/business/settings"
            aria-label={`Time zone: ${timezoneDisplay}. Change in Business settings.`}
          >
            Time zone: {timezoneDisplay}
          </Link>
        </div>
        <form
          className="business-period-picker"
          aria-label="Schedule date range"
          onSubmit={(event) => {
            event.preventDefault();
            void load();
          }}
        >
          <div className="business-period-fields">
            <input
              aria-label="From"
              id="business-schedule-from"
              name="from"
              title="First day"
              type="date"
              value={from}
              onChange={(event) => {
                setFromOverride(event.target.value);
                setToOverride(to);
              }}
            />
            <span className="business-period-separator" aria-hidden="true">
              –
            </span>
            <input
              aria-label="To"
              id="business-schedule-to"
              name="to"
              title="Last day"
              type="date"
              value={to}
              onChange={(event) => {
                setFromOverride(from);
                setToOverride(event.target.value);
              }}
            />
          </div>
          <button
            type="submit"
            className="business-picker-action"
            aria-label="Refresh"
            title="Refresh schedule"
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="business-picker-action"
            aria-label="Today & next"
            title="Today & next"
            onClick={() => {
              setFromOverride(undefined);
              setToOverride(undefined);
              if (fromOverride === undefined && toOverride === undefined) void load();
            }}
          >
            <CalendarDays size={14} aria-hidden="true" />
          </button>
        </form>
      </div>
      {error ? (
        <p className="business-dashboard-error" role="alert">
          {error} {retainedPeriodNotice}
        </p>
      ) : from !== surface.from || to !== surface.to ? (
        <p className="business-muted" role="status">
          {retainedPeriodNotice}
        </p>
      ) : null}
      <section aria-label="Lesson agenda" className="business-agenda">
        {from <= todayKey && to >= todayKey && !days.has(todayKey) ? (
          <p className="business-today-empty">No lessons today.</p>
        ) : null}
        {Array.from(days, ([key, lessons]) => (
          <section className="business-day" key={key}>
            <h3>
              {key === todayKey
                ? 'Today'
                : new Intl.DateTimeFormat('en-US', {
                    weekday: 'long',
                    month: 'short',
                    day: 'numeric',
                    timeZone: timezone,
                  }).format(new Date(lessons[0]!.startsAt))}
            </h3>
            <div>
              {lessons.map((lesson) =>
                studioV2 ? (
                  <LessonRow
                    key={lesson.id}
                    lesson={lesson}
                    timezone={timezone}
                    studentName={lesson.studentName}
                    timeOnly
                    detail={calendarCancellation.statusIndicator(lesson.id)}
                    onOpen={() => setOpenTarget(lesson)}
                  >
                    <LessonHomeworkAction
                      lesson={lesson}
                      disabled={savingLessonId !== null}
                      run={runHomework}
                      reviewCharge={requestChargeReview}
                      className="product-button product-button--secondary"
                    />
                  </LessonRow>
                ) : (
                  <article
                    key={lesson.id}
                    className="business-lesson-row"
                    aria-label={`${lesson.studentName}, ${formatDateTime(lesson.startsAt, timezone)}`}
                  >
                    <time dateTime={lesson.startsAt}>
                      {new Intl.DateTimeFormat('en-US', {
                        hour: 'numeric',
                        minute: '2-digit',
                        timeZone: timezone,
                      }).format(new Date(lesson.startsAt))}
                    </time>
                    <div className="business-lesson-identity">
                      <Link to={lesson.studentScheduleBillingPath}>{lesson.studentName}</Link>
                      <span>
                        {lesson.durationMinutes} min · {lesson.status.replaceAll('_', ' ')}
                        {lesson.homework.status === 'not_planned' ? ' · No homework planned' : ''}
                      </span>
                      {calendarCancellation.statusIndicator(lesson.id)}
                    </div>
                    <div className="business-lesson-actions">
                      <LessonHomeworkAction
                        lesson={lesson}
                        disabled={savingLessonId !== null}
                        run={runHomework}
                        reviewCharge={requestChargeReview}
                      />
                      <div
                        className="business-status-actions"
                        onBlur={(event) => {
                          if (
                            event.relatedTarget &&
                            !event.currentTarget.contains(event.relatedTarget)
                          ) {
                            setOpenLessonActionsId(null);
                          }
                        }}
                      >
                        <button
                          type="button"
                          aria-expanded={openLessonActionsId === lesson.id}
                          aria-controls={`business-actions-${lesson.id}`}
                          aria-label={`Lesson actions for ${lesson.studentName}`}
                          onClick={(event) => {
                            event.preventDefault();
                            setOpenLessonActionsId((current) =>
                              current === lesson.id ? null : lesson.id,
                            );
                          }}
                        >
                          Actions
                          <ChevronDown size={14} aria-hidden="true" />
                        </button>
                        {openLessonActionsId === lesson.id ? (
                          <div id={`business-actions-${lesson.id}`}>
                            {lesson.status === 'scheduled' ? (
                              <>
                                <div className="business-complete-action">
                                  <button
                                    type="button"
                                    disabled={
                                      savingLessonId !== null ||
                                      new Date(lesson.startsAt).getTime() > Date.now()
                                    }
                                    title={
                                      new Date(lesson.startsAt).getTime() > Date.now()
                                        ? 'Available once the lesson starts'
                                        : lesson.plannedCharge == null
                                          ? 'Review lesson charge'
                                          : lessonChargeLabel(lesson)
                                    }
                                    aria-describedby={`business-complete-hint-${lesson.id}`}
                                    onClick={() => void runLessonStatus(lesson, 'completed')}
                                  >
                                    Complete
                                  </button>
                                  <BusinessInfoHint
                                    id={`business-complete-hint-${lesson.id}`}
                                    label="completing a lesson"
                                  >
                                    {lesson.plannedCharge == null
                                      ? 'Review lesson charge before completing.'
                                      : lessonChargeLabel(lesson)}
                                  </BusinessInfoHint>
                                </div>
                                {lessonHasEnded(lesson) ? (
                                  <button
                                    type="button"
                                    disabled={savingLessonId !== null}
                                    onClick={() => void runLessonStatus(lesson, 'completed', true)}
                                  >
                                    Complete without homework
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  disabled={
                                    savingLessonId !== null ||
                                    new Date(lesson.startsAt).getTime() > Date.now()
                                  }
                                  title="No charge"
                                  onClick={() => void runLessonStatus(lesson, 'no_show')}
                                >
                                  No-show
                                </button>
                              </>
                            ) : null}
                            {lesson.calendarEventUrl ? (
                              <a href={lesson.calendarEventUrl} target="_blank" rel="noreferrer">
                                {isUpcomingScheduledLesson(lesson)
                                  ? 'Reschedule in Google'
                                  : 'Open in Google'}
                              </a>
                            ) : (
                              lesson.schedulingSource !== 'calendar' && (
                                <small>Historical / unmanaged</small>
                              )
                            )}
                            {isUpcomingScheduledLesson(lesson) &&
                              lesson.schedulingSource === 'calendar' &&
                              calendarCancellation.canCancel && (
                                <button
                                  type="button"
                                  disabled={
                                    calendarCancellation.operationState(lesson.id) === 'pending'
                                  }
                                  onClick={() => {
                                    surfaceRef.current
                                      ?.querySelector<HTMLElement>(
                                        '.business-status-actions > button[aria-expanded="true"]',
                                      )
                                      ?.focus();
                                    setOpenLessonActionsId(null);
                                    calendarCancellation.open({
                                      workspaceId: surface.workspaceId,
                                      studentId: lesson.studentId,
                                      id: lesson.id,
                                      startsAt: lesson.startsAt,
                                      displayTime: formatDateTime(lesson.startsAt, timezone),
                                    });
                                  }}
                                >
                                  Cancel lesson
                                </button>
                              )}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </article>
                ),
              )}
            </div>
          </section>
        ))}
        {!days.size ? <p className="business-muted">No lessons in this range.</p> : null}
      </section>
      <section
        className="business-followups"
        hidden={studioV2 && !followups.length && !surface.latestHiddenReminder}
        aria-labelledby="business-followups-title"
      >
        <header className="business-section-heading">
          <h2 id="business-followups-title">Unfinished lesson follow-up</h2>
          <span>{followups.length}</span>
        </header>
        {visibleFollowups.map((reminder) => (
          <article
            key={`${reminder.studentId}-${reminder.lessonId}`}
            className={studioV2 ? 'lesson-row' : 'business-followup-row'}
          >
            {studioV2 && reminder.lessonSummary?.startsAt ? (
              <button
                type="button"
                className="lesson-row__open"
                aria-label={`Open lesson: ${reminder.studentName}, ${formatReminderLessonDetail(reminder.lessonSummary, timezone)}`}
                onClick={() =>
                  setOpenTarget({
                    id: reminder.lessonSummary!.lessonId,
                    studentId: reminder.studentId,
                    studentName: reminder.studentName,
                  })
                }
              >
                <LessonSummary
                  lesson={{
                    startsAt: reminder.lessonSummary.startsAt,
                    durationMinutes: reminder.lessonSummary.durationMinutes ?? 0,
                    title: reminder.lessonSummary.title,
                    status: reminder.lessonStatus ?? undefined,
                  }}
                  timezone={timezone}
                  studentName={reminder.studentName}
                />
              </button>
            ) : (
              <div>
                <Link to={reminder.studentScheduleBillingPath}>{reminder.studentName}</Link>
                <span>{formatReminderLessonDetail(reminder.lessonSummary, timezone)}</span>
              </div>
            )}
            <div className={studioV2 ? 'lesson-row__next' : 'business-actions'}>
              {reminder.actionIntent === 'complete_lesson_and_start_assignment' &&
              reminder.lessonId ? (
                <>
                  <LessonHomeworkAction
                    lesson={surface.lessons.find(
                      (item) =>
                        item.id === reminder.lessonId && item.studentId === reminder.studentId,
                    )}
                    followup={{
                      studentId: reminder.studentId,
                      lessonId: reminder.lessonId,
                      description: [
                        reminder.studentName,
                        reminder.lessonSummary &&
                          formatReminderLessonDetail(reminder.lessonSummary, timezone),
                      ]
                        .filter(Boolean)
                        .join(', '),
                    }}
                    disabled={savingLessonId !== null}
                    run={runHomework}
                    reviewCharge={requestChargeReview}
                    className={studioV2 ? 'product-button product-button--secondary' : undefined}
                  />
                  <button
                    type="button"
                    className={studioV2 ? 'product-button product-button--quiet' : 'business-quiet'}
                    disabled={savingLessonId !== null}
                    onClick={() => void runHideReminder(reminder)}
                  >
                    Hide
                  </button>
                </>
              ) : null}
            </div>
          </article>
        ))}
        {!followups.length ? (
          <p className="business-muted">No unfinished lesson follow-up.</p>
        ) : null}
        {followups.length > 4 ? (
          <button
            type="button"
            className="business-text-button"
            onClick={() => setShowOlderFollowups(!showOlderFollowups)}
          >
            {showOlderFollowups
              ? 'Show fewer'
              : `Show ${followups.length - 4} older ${followups.length === 5 ? 'follow-up' : 'follow-ups'}`}
          </button>
        ) : null}
        {surface.latestHiddenReminder ? (
          <div className="business-hidden-reminder">
            <span>
              Hidden: {surface.latestHiddenReminder.studentName} ·{' '}
              {formatReminderLessonDetail(surface.latestHiddenReminder.lessonSummary, timezone)}
            </span>
            <button
              type="button"
              disabled={savingLessonId !== null}
              onClick={() => void runUndoHiddenReminder()}
            >
              Undo hide
            </button>
          </div>
        ) : null}
      </section>
      {/* In v2 these belong to Business → Overview. */}
      {studioV2 ? null : (
        <>
          <details className="business-disclosure">
            <summary>
              Credits &amp; bookings <span>{otherReminders.length}</span>
            </summary>
            <p className="business-muted">
              Review balances and future bookings. Low credits do not necessarily mean a payment is
              due.
            </p>
            {otherReminders.map((reminder) => (
              <div key={`${reminder.studentId}-${reminder.type}`} className="business-followup-row">
                <div>
                  <Link to={reminder.studentScheduleBillingPath}>{reminder.studentName}</Link>
                  <span>
                    {reminder.type === 'no_next_lesson'
                      ? 'No next lesson booked'
                      : `${reminder.remainingCredits} lesson credits remaining`}
                  </span>
                </div>
                <details className="business-message">
                  <summary>Message draft</summary>
                  <textarea
                    aria-label={`Reminder copy for ${reminder.studentName}`}
                    id={`business-reminder-${reminder.studentId}-${reminder.type}`}
                    name="reminderCopy"
                    readOnly
                    value={reminder.copyText}
                  />
                </details>
              </div>
            ))}
            {!otherReminders.length ? (
              <p className="business-muted">No booking or credit suggestions.</p>
            ) : null}
          </details>
          <details className="business-disclosure">
            <summary>
              Recent payments <span>{surface.recentPayments.length}</span>
            </summary>
            {surface.recentPayments.map((payment, index) => (
              <Link
                key={`${payment.studentId}-${payment.receivedAt}-${index}`}
                className="business-payment-row"
                to={payment.studentScheduleBillingPath}
              >
                <strong>{payment.studentName}</strong>
                <span>{formatDate(payment.receivedAt)}</span>
                <b>{formatMoney(payment.amountMinor, payment.currency)}</b>
              </Link>
            ))}
            {!surface.recentPayments.length ? (
              <p className="business-muted">No recent payments.</p>
            ) : null}
          </details>
        </>
      )}
    </section>
  );
};
