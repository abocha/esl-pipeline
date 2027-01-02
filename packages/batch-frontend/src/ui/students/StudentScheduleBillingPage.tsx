import { CalendarDays, Pencil, Plus, RefreshCw } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useMatch } from 'react-router-dom';

import {
  formatStudentPaymentAmount as formatMoney,
  parseStudentPaymentAmount,
  type StudentLessonWindow,
} from '@esl-pipeline/contracts';

import { useWorkspaceSettings, useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import {
  addStudentPackage,
  adjustStudentCredits,
  getStudentLesson,
  getStudentLessonPage,
  getStudentScheduleBillingSurface,
  hideStudentLessonFollowupReminder,
  recordStudentPayment,
  StudentLessonConflictApiError,
  type StudentScheduleBillingSurface,
  undoLatestHiddenStudentReminder,
  updateStudentLesson,
  updateStudentLessonPlan,
} from '../../utils/api';
import {
  isLegacyScheduledLesson,
  readHiddenLegacyLessonIds,
  saveHiddenLegacyLessonIds,
} from '../../utils/hidden-legacy-lessons';
import { dateTimeInputInTimezone } from '../../utils/scheduling-time';
import { normalizeTimezone, timezoneName } from '../../utils/timezones';
import { formatPlainDate, formatTutorTime } from '../../utils/tutor-time';
import { CalendarSchedulingPanel } from '../calendar/CalendarSchedulingPanel';
import { LearnerRequests } from '../calendar/LearnerRequests';
import {
  isUpcomingScheduledLesson,
  useCalendarLessonCancellation,
} from '../calendar/useCalendarLessonCancellation';
import { LessonPanel } from '../lessons/LessonPanel';
import { LessonRow } from '../lessons/LessonRow';
import { usePublishingLessons, withPublishedHomework } from '../lessons/usePublishingLessons';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { DiscardChangesPrompt } from '../system/DiscardChangesPrompt';
import { LoadingPlaceholder, PageLoading } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
import { lessonChargeLabel, lessonHasEnded, useLessonChargeReview } from './LessonChargeReview';
import { LessonHomeworkAction } from './LessonHomeworkAction';
import { useStudentAreaContext } from './StudentAreaContext';
import {
  StudentAreaActionLink,
  StudentAreaEmptyState,
  StudentAreaMetricCard,
  StudentAreaPanel,
  StudentAreaSectionLabel,
  StudentAreaStatusPill,
} from './StudentAreaDesignSystem';
import { StudentBillingActivity } from './StudentBillingActivity';
import { StudentBillingEntryDialog } from './StudentBillingEntryDialog';
import { StudentCreditAdjustmentDialog } from './StudentCreditAdjustmentDialog';
import './StudentScheduleBillingPage.css';
import './StudentScheduleBillingV2.css';

function formatDateTime(value: string | null | undefined, timezone: string | null): string {
  return formatTutorTime(value, timezone);
}

function formatCredits(value: number): string {
  return `${value} lesson credit${Math.abs(value) === 1 ? '' : 's'}`;
}

function formatReminderLessonDetail(
  summary: StudentScheduleBillingSurface['reminders'][number]['lessonSummary'] | null | undefined,
  timezone: string | null,
): string {
  if (!summary) return 'Lesson no longer available';
  const topic = summary.title?.trim() ? summary.title.trim() : 'Untitled lesson';
  const date = formatDateTime(summary.startsAt, timezone);
  return `${date} · ${topic}`;
}

export const StudentScheduleBillingPage: React.FC = () => {
  const { studentId } = useStudentAreaContext();
  return <StudentScheduleBillingContent key={studentId} />;
};

/** One controller stays mounted while the Schedule and Billing sibling routes change. */
export const StudentScheduleBillingLayout: React.FC = () => {
  const { studentId } = useStudentAreaContext();
  return (
    <>
      <StudentScheduleBillingContent key={studentId} split />
      <Outlet />
    </>
  );
};

const StudentScheduleBillingContent: React.FC<{ split?: boolean }> = ({ split = false }) => {
  const calendarCancellation = useCalendarLessonCancellation();
  const location = useLocation();
  const billingRoute = useMatch('/students/:studentId/billing');
  const billing = split && Boolean(billingRoute);
  const pageClassName = `student-schedule-billing-page student-area-theme${split ? ' student-operations-v2' : ''}`;
  const { student, studentId, studentLoading } = useStudentAreaContext();
  const studentName = student?.displayName ?? student?.student ?? 'this student';
  const { requestChargeReview, chargeReview } = useLessonChargeReview(studentId);
  const [surface, setSurface] = useState<StudentScheduleBillingSurface | null>(null);
  const linkedLessonId = /^#lesson-([0-9a-f-]{36})$/i.exec(location.hash)?.[1];
  const [linkedLesson, setLinkedLesson] = useState<
    StudentScheduleBillingSurface['lessons'][number] | null
  >(null);
  const [linkedLessonError, setLinkedLessonError] = useState(false);
  useEffect(() => {
    setLinkedLessonError(false);
    if (!linkedLessonId || !studentId || billing || !surface) return;
    if (
      [
        ...surface.lessonWindows.today,
        ...surface.lessonWindows.recent.items,
        ...surface.lessonWindows.upcoming.items,
      ].some((lesson) => lesson.id === linkedLessonId)
    )
      return;
    let current = true;
    void getStudentLesson(studentId, linkedLessonId).then(
      (lesson) => {
        if (current) setLinkedLesson(lesson);
      },
      () => {
        if (current) setLinkedLessonError(true);
      },
    );
    return () => {
      current = false;
    };
  }, [linkedLessonId, studentId, billing, surface]);
  const focusLinkedLesson = useCallback((row: HTMLElement | null) => {
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const [openLessonId, setOpenLessonId] = useState<string | null>(null);
  // A lesson link opens the lesson itself, not only the list around it.
  useEffect(() => {
    if (split && linkedLessonId && !billing) setOpenLessonId(linkedLessonId);
  }, [split, linkedLessonId, billing]);
  const [hiddenLessons, setHiddenLessons] = useState(() => readHiddenLegacyLessonIds(studentId));
  const [showHiddenLessons, setShowHiddenLessons] = useState(false);
  const setLegacyLessonHidden = (lessonId: string, hidden: boolean) => {
    const next = hidden
      ? [...hiddenLessons, lessonId]
      : hiddenLessons.filter((id) => id !== lessonId);
    setHiddenLessons(next);
    if (hidden || !next.length) setShowHiddenLessons(false);
    saveHiddenLegacyLessonIds(studentId, next);
  };
  const tutorTimezone = useWorkspaceTimezone();
  const { reconcileTimezone } = useWorkspaceSettings();
  const workspaceTimezone = tutorTimezone ?? surface?.lessonWindows.timezone ?? null;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(true);
  const [billingDialog, setBillingDialog] = useState<'entry' | 'defaults' | 'adjustment' | null>(
    null,
  );
  const [billingDialogError, setBillingDialogError] = useState<string | null>(null);
  const [confirmPlanDiscard, setConfirmPlanDiscard] = useState(false);
  const planDurationRef = useRef<HTMLInputElement>(null);
  const epoch = useRef(0);
  const active = useRef(true);
  const actionPending = useRef<Promise<void> | null>(null);
  const pageRequests = useRef({ recent: false, upcoming: false });
  const [pageState, setPageState] = useState<
    Record<StudentLessonWindow, { loading: boolean; error: string | null }>
  >({
    recent: { loading: false, error: null },
    upcoming: { loading: false, error: null },
  });

  const resetPages = useCallback(() => {
    epoch.current += 1;
    pageRequests.current = { recent: false, upcoming: false };
    setPageState({
      recent: { loading: false, error: null },
      upcoming: { loading: false, error: null },
    });
  }, []);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      epoch.current += 1;
    };
  }, []);
  const [planForm, setPlanForm] = useState({
    defaultDurationMinutes: '60',
    schedulingNotes: '',
  });
  const [packageForm, setPackageForm] = useState({
    lessons: '8',
    amountMajor: '',
    currency: 'USD',
    method: '',
    receiptReference: '',
    note: '',
  });
  const [paymentForm, setPaymentForm] = useState({
    amountMajor: '',
    currency: 'USD',
    method: '',
    receiptReference: '',
    note: '',
  });
  const [editingLessonId, setEditingLessonId] = useState<string | null>(null);
  const editLessonTrigger = useRef<HTMLButtonElement>(null);
  const [lessonEditForm, setLessonEditForm] = useState<{
    notes: string;
    consumesCredit: boolean | null;
  }>({
    notes: '',
    consumesCredit: true,
  });
  useEffect(() => {
    if (editingLessonId === null) {
      editLessonTrigger.current?.focus();
      editLessonTrigger.current = null;
    }
  }, [editingLessonId]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!studentId) return;
      resetPages();
      const requestEpoch = epoch.current;
      setSaving(null);
      setRefreshing(true);
      setError(null);
      try {
        const nextSurface = await getStudentScheduleBillingSurface(studentId);
        if (!active || requestEpoch !== epoch.current) return;
        await reconcileTimezone(nextSurface.lessonWindows.timezone);
        if (!active || requestEpoch !== epoch.current) return;
        setSurface(nextSurface);
        if (!split)
          setPlanForm({
            defaultDurationMinutes: String(nextSurface.lessonPlan.defaultDurationMinutes),
            schedulingNotes: nextSurface.lessonPlan.schedulingNotes ?? '',
          });
      } catch (loadError: unknown) {
        if (!active || requestEpoch !== epoch.current) return;
        setError(loadError instanceof Error ? loadError.message : 'Schedule and billing failed.');
      } finally {
        if (active && requestEpoch === epoch.current) {
          setRefreshing(false);
        }
      }
    };

    void load();
    return () => {
      active = false;
    };
  }, [studentId, refreshVersion, resetPages, tutorTimezone, reconcileTimezone, split]);

  usePublishingLessons(
    [
      ...(surface
        ? [
            ...surface.lessonWindows.today,
            ...surface.lessonWindows.recent.items,
            ...surface.lessonWindows.upcoming.items,
          ]
        : []),
      ...(linkedLesson ? [linkedLesson] : []),
    ],
    (updated) => {
      setSurface((current) => {
        if (!current) return current;
        const { today, recent, upcoming } = current.lessonWindows;
        return {
          ...current,
          lessonWindows: {
            ...current.lessonWindows,
            today: withPublishedHomework(today, updated),
            recent: { ...recent, items: withPublishedHomework(recent.items, updated) },
            upcoming: { ...upcoming, items: withPublishedHomework(upcoming.items, updated) },
          },
        };
      });
      setLinkedLesson(
        (current) => current && (withPublishedHomework([current], updated)[0] ?? current),
      );
    },
  );

  const loadPage = async (window: StudentLessonWindow) => {
    const cursor = surface?.lessonWindows[window].nextCursor;
    if (!cursor || pageRequests.current[window]) return;
    pageRequests.current[window] = true;
    const requestEpoch = epoch.current;
    setPageState((current) => ({ ...current, [window]: { loading: true, error: null } }));
    try {
      const page = await getStudentLessonPage(studentId, window, cursor);
      if (!active.current || requestEpoch !== epoch.current) return;
      setSurface((current) => {
        if (!current || current.lessonWindows[window].nextCursor !== cursor) return current;
        const previous = current.lessonWindows[window].items;
        const ids = new Set(previous.map((lesson) => lesson.id));
        return {
          ...current,
          lessonWindows: {
            ...current.lessonWindows,
            [window]: {
              ...page,
              items: [...previous, ...page.items.filter((lesson) => !ids.has(lesson.id))],
            },
          },
        };
      });
    } catch (failure) {
      if (!active.current || requestEpoch !== epoch.current) return;
      setPageState((current) => ({
        ...current,
        [window]: {
          loading: false,
          error: failure instanceof Error ? failure.message : 'Unable to load lessons.',
        },
      }));
    } finally {
      if (active.current && requestEpoch === epoch.current) {
        pageRequests.current[window] = false;
        setPageState((current) => ({
          ...current,
          [window]: { ...current[window], loading: false },
        }));
      }
    }
  };

  const runAction = async (
    key: string,
    action: () => Promise<StudentScheduleBillingSurface>,
    setFailureMessage: React.Dispatch<React.SetStateAction<string | null>> = setError,
  ): Promise<boolean> => {
    while (actionPending.current) await actionPending.current;
    if (!active.current) return false;
    let finishAction!: () => void;
    actionPending.current = new Promise((resolve) => {
      finishAction = resolve;
    });
    setSaving(key);
    resetPages();
    setRefreshing(false);
    const requestEpoch = epoch.current;
    setFailureMessage(null);
    try {
      const nextSurface = await action();
      await reconcileTimezone(nextSurface.lessonWindows.timezone);
      if (!active.current || requestEpoch !== epoch.current) return false;
      setSurface(nextSurface);
      return true;
    } catch (actionError: unknown) {
      if (active.current && requestEpoch === epoch.current)
        setFailureMessage(
          actionError instanceof Error && actionError.message.trim()
            ? actionError.message
            : key === 'adjustment'
              ? 'Could not confirm the adjustment. Retry the same adjustment or discard and refresh the balance.'
              : key === 'refresh-billing'
                ? 'Could not refresh the balance. Try again before discarding.'
                : 'Action failed. Please try again.',
        );
      return false;
    } finally {
      actionPending.current = null;
      finishAction();
      if (active.current && requestEpoch === epoch.current) setSaving(null);
    }
  };

  const completeLesson = (lesson: StudentScheduleBillingSurface['lessons'][number]) => {
    void runAction(lesson.id, () => {
      const complete = (reviewed: typeof lesson) =>
        updateStudentLesson(studentId, reviewed.id, {
          status: 'completed',
          expectedStatus: 'scheduled',
          expectedPlannedCharge: reviewed.plannedCharge,
        });
      if (lesson.plannedCharge != null) return complete(lesson);
      return requestChargeReview(studentId, lesson).then((reviewed) =>
        reviewed ? complete(reviewed) : surface!,
      );
    });
  };

  const markNoShow = (lessonId: string) => {
    void runAction(lessonId, () =>
      updateStudentLesson(studentId, lessonId, {
        status: 'no_show',
        consumesCredit: false,
        expectedStatus: 'scheduled',
      }),
    );
  };

  const completeWithoutHomework = async (lessonId: string) => {
    if (!surface) throw new Error('Schedule surface is not loaded.');
    const lesson = await getStudentLesson(studentId, lessonId);
    const refreshChangedLesson = async () => {
      const refreshed = await getStudentScheduleBillingSurface(studentId);
      setError('Lesson changed. The schedule has been refreshed.');
      return refreshed;
    };
    if (lesson.status !== 'scheduled' || !lessonHasEnded(lesson)) return refreshChangedLesson();
    const reviewed = await requestChargeReview(studentId, lesson);
    if (!reviewed) return surface;
    try {
      return await updateStudentLesson(studentId, reviewed.id, {
        status: 'completed',
        expectedStatus: 'scheduled',
        expectedPlannedCharge: reviewed.plannedCharge,
        skipHomeworkFollowup: true,
      });
    } catch (error) {
      if (error instanceof StudentLessonConflictApiError) return refreshChangedLesson();
      throw error;
    }
  };

  const hideReminder = async (
    reminder: StudentScheduleBillingSurface['reminders'][number],
  ): Promise<StudentScheduleBillingSurface> => {
    if (!reminder.lessonId) {
      throw new Error('Lesson follow-up is missing lesson context.');
    }
    return hideStudentLessonFollowupReminder(studentId, reminder.lessonId);
  };

  if (
    (refreshing && !surface) ||
    (split && studentLoading && !student) ||
    (surface &&
      tutorTimezone &&
      normalizeTimezone(surface.lessonWindows.timezone) !== tutorTimezone)
  ) {
    if (!error && split) return <PageLoading page={billing ? 'billing' : 'schedule'} />;
    return (
      <section className={pageClassName}>
        {error ? (
          <>
            <StudentAreaEmptyState>{error}</StudentAreaEmptyState>
            <button type="button" onClick={() => setRefreshVersion((value) => value + 1)}>
              Retry schedule
            </button>
          </>
        ) : (
          <LoadingPlaceholder label="Loading schedule and billing" />
        )}
      </section>
    );
  }

  if (!surface) {
    return (
      <section className={pageClassName}>
        <StudentAreaEmptyState>
          {error ?? 'Schedule and billing is unavailable.'}
        </StudentAreaEmptyState>
        <button type="button" onClick={() => setRefreshVersion((value) => value + 1)}>
          Retry schedule
        </button>
      </section>
    );
  }

  const runHomework = (lessonId: string, action: () => Promise<void>) => {
    void runAction(lessonId, async () => {
      await action();
      return surface;
    });
  };
  const loadedLessons = [
    ...surface.lessonWindows.today,
    ...surface.lessonWindows.recent.items,
    ...surface.lessonWindows.upcoming.items,
  ];
  const openLesson =
    split && !billing && openLessonId
      ? (loadedLessons.find((lesson) => lesson.id === openLessonId) ??
        (linkedLesson?.id === openLessonId ? linkedLesson : null))
      : null;
  const scheduleTimezone = tutorTimezone ?? surface.lessonWindows.timezone;
  const timezoneDisplay = timezoneName(scheduleTimezone);
  const refreshLessons = (
    <button
      type="button"
      className={split ? 'student-area-icon-button' : undefined}
      aria-label={split ? 'Refresh lessons' : undefined}
      title={split ? 'Refresh lessons' : undefined}
      disabled={Boolean(saving) || refreshing}
      onClick={() => setRefreshVersion((value) => value + 1)}
    >
      {split ? <RefreshCw size={16} aria-hidden="true" /> : 'Refresh lessons'}
    </button>
  );
  const creditTone = surface.creditSummary.isNegative
    ? 'warning'
    : surface.creditSummary.isLow
      ? 'attention'
      : 'success';

  const openBillingDialog = (dialog: 'entry' | 'defaults' | 'adjustment') => {
    if (dialog === 'defaults') {
      setConfirmPlanDiscard(false);
      setPlanForm({
        defaultDurationMinutes: String(surface.lessonPlan.defaultDurationMinutes),
        schedulingNotes: surface.lessonPlan.schedulingNotes ?? '',
      });
    }
    setError(null);
    setBillingDialogError(null);
    setBillingDialog(dialog);
  };
  const closeBillingDialog = () => {
    setBillingDialog(null);
    setBillingDialogError(null);
    setConfirmPlanDiscard(false);
  };
  // For a draft whose save got no reply: close only once the balance has been read again.
  const refreshAndCloseBillingDialog = async () => {
    const refreshed = await runAction(
      'refresh-billing',
      () => getStudentScheduleBillingSurface(studentId),
      setBillingDialogError,
    );
    if (refreshed) closeBillingDialog();
    return refreshed;
  };
  const requestClosePlan = () => {
    const edited =
      planForm.defaultDurationMinutes !== String(surface.lessonPlan.defaultDurationMinutes) ||
      planForm.schedulingNotes !== (surface.lessonPlan.schedulingNotes ?? '');
    if (edited) setConfirmPlanDiscard(true);
    else closeBillingDialog();
  };
  const closeLessonEditor = () => {
    setEditingLessonId(null);
  };
  const planFormContent = (
    <form
      className={
        split
          ? 'student-schedule-billing-form student-operations-v2-plan-form studio-v2-dialog__body'
          : 'student-schedule-billing-form'
      }
      onSubmit={async (event) => {
        event.preventDefault();
        if (confirmPlanDiscard) return;
        const updated = await runAction(
          'plan',
          () =>
            updateStudentLessonPlan(studentId, {
              defaultDurationMinutes: Number(planForm.defaultDurationMinutes),
              schedulingNotes: planForm.schedulingNotes || null,
            }),
          split ? setBillingDialogError : setError,
        );
        if (split && updated) closeBillingDialog();
      }}
    >
      <label>
        {split ? 'Default duration (minutes)' : 'Default duration'}
        <input
          ref={planDurationRef}
          type="number"
          min="1"
          max="1440"
          required={split}
          disabled={split && Boolean(saving)}
          value={planForm.defaultDurationMinutes}
          onChange={(event) =>
            setPlanForm({ ...planForm, defaultDurationMinutes: event.target.value })
          }
        />
      </label>
      <label>
        {split ? 'Scheduling notes' : 'Operational notes'}
        <textarea
          value={planForm.schedulingNotes}
          disabled={split && Boolean(saving)}
          onChange={(event) => setPlanForm({ ...planForm, schedulingNotes: event.target.value })}
        />
      </label>
      {split && billingDialogError && (
        <p className="student-schedule-billing-error" role="alert">
          {billingDialogError}
        </p>
      )}
      {split ? (
        confirmPlanDiscard ? (
          <DiscardChangesPrompt
            label="Unsaved lesson defaults"
            onKeepEditing={() => {
              setConfirmPlanDiscard(false);
              planDurationRef.current?.focus();
            }}
            onDiscard={closeBillingDialog}
          />
        ) : (
          <div className="studio-v2-dialog__actions">
            <button
              type="button"
              className="product-button product-button--quiet"
              disabled={Boolean(saving)}
              onClick={requestClosePlan}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="product-button product-button--primary"
              disabled={Boolean(saving)}
            >
              {saving === 'plan' ? 'Saving…' : 'Save defaults'}
            </button>
          </div>
        )
      ) : (
        <button type="submit" disabled={Boolean(saving)}>
          Save defaults
        </button>
      )}
    </form>
  );
  const requiresReceiptReference = surface.paymentReferenceRequired === true;
  const readPaymentAmount = (value: string) =>
    requiresReceiptReference ? parseStudentPaymentAmount(value) : Math.round(Number(value) * 100);
  const submitPackage = () => {
    const hasPayment = Boolean(packageForm.amountMajor.trim());
    const amount = hasPayment ? readPaymentAmount(packageForm.amountMajor) : null;
    if (hasPayment && amount === null) {
      setError('Enter an exact amount with up to two decimal places.');
      return;
    }
    const reference = requiresReceiptReference ? packageForm.receiptReference.trim() : '';
    return runAction('package', () =>
      addStudentPackage(studentId, {
        lessons: Number(packageForm.lessons),
        note: packageForm.note || null,
        payment:
          amount !== null
            ? {
                amountMinor: amount,
                currency: packageForm.currency.toUpperCase(),
                ...(reference ? { receiptReference: reference } : {}),
                method: packageForm.method || null,
                note: packageForm.note || null,
              }
            : null,
      }),
    );
  };
  const packageFormContent = (
    <form
      className="student-schedule-billing-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submitPackage();
      }}
    >
      <label>
        Lessons
        <input
          min="1"
          type="number"
          value={packageForm.lessons}
          onChange={(event) => setPackageForm({ ...packageForm, lessons: event.target.value })}
        />
      </label>
      <label>
        Amount
        <input
          inputMode="decimal"
          placeholder="120.00"
          value={packageForm.amountMajor}
          onChange={(event) => setPackageForm({ ...packageForm, amountMajor: event.target.value })}
        />
      </label>
      <label>
        Currency
        <input
          maxLength={3}
          value={packageForm.currency}
          onChange={(event) =>
            setPackageForm({ ...packageForm, currency: event.target.value.toUpperCase() })
          }
        />
      </label>
      <label>
        Method
        <input
          placeholder="Bank transfer"
          value={packageForm.method}
          onChange={(event) => setPackageForm({ ...packageForm, method: event.target.value })}
        />
      </label>
      {requiresReceiptReference && packageForm.amountMajor.trim() && (
        <label>
          Receipt reference
          <input
            maxLength={80}
            required
            value={packageForm.receiptReference}
            onChange={(event) =>
              setPackageForm({ ...packageForm, receiptReference: event.target.value })
            }
          />
        </label>
      )}
      <label className="student-schedule-billing-wide">
        Note
        <textarea
          value={packageForm.note}
          onChange={(event) => setPackageForm({ ...packageForm, note: event.target.value })}
        />
      </label>
      <button type="submit" disabled={Boolean(saving)}>
        Add package
      </button>
    </form>
  );
  const packagePanel = (
    <StudentAreaPanel className="student-schedule-billing-panel">
      <header>
        <StudentAreaSectionLabel>Package And Payment</StudentAreaSectionLabel>
        <p>Add paid lesson credits and optionally record the matching payment.</p>
      </header>
      {packageFormContent}
    </StudentAreaPanel>
  );
  const submitPayment = () => {
    const amount = readPaymentAmount(paymentForm.amountMajor);
    if (amount === null) {
      setError('Enter an exact amount with up to two decimal places.');
      return;
    }
    const reference = requiresReceiptReference ? paymentForm.receiptReference.trim() : '';
    return runAction('payment', () =>
      recordStudentPayment(studentId, {
        amountMinor: amount,
        currency: paymentForm.currency.toUpperCase(),
        ...(reference ? { receiptReference: reference } : {}),
        method: paymentForm.method || null,
        note: paymentForm.note || null,
      }),
    );
  };
  const paymentFormContent = (
    <form
      className="student-schedule-billing-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submitPayment();
      }}
    >
      <label>
        Amount
        <input
          inputMode="decimal"
          value={paymentForm.amountMajor}
          onChange={(event) => setPaymentForm({ ...paymentForm, amountMajor: event.target.value })}
        />
      </label>
      <label>
        Currency
        <input
          maxLength={3}
          value={paymentForm.currency}
          onChange={(event) =>
            setPaymentForm({ ...paymentForm, currency: event.target.value.toUpperCase() })
          }
        />
      </label>
      <label>
        Method
        <input
          value={paymentForm.method}
          onChange={(event) => setPaymentForm({ ...paymentForm, method: event.target.value })}
        />
      </label>
      {requiresReceiptReference && (
        <label>
          Receipt reference
          <input
            maxLength={80}
            required
            value={paymentForm.receiptReference}
            onChange={(event) =>
              setPaymentForm({ ...paymentForm, receiptReference: event.target.value })
            }
          />
        </label>
      )}
      <label className="student-schedule-billing-wide">
        Note
        <textarea
          value={paymentForm.note}
          onChange={(event) => setPaymentForm({ ...paymentForm, note: event.target.value })}
        />
      </label>
      <button type="submit" disabled={Boolean(saving)}>
        Record payment
      </button>
    </form>
  );
  const lowBalanceReminder = surface.reminders.find((reminder) => reminder.type === 'low_balance');
  const visibleReminders = split
    ? surface.reminders.filter((reminder) => {
        if (!billing)
          return reminder.type === 'no_next_lesson' || reminder.type === 'lesson_followup';
        if (reminder.type === 'low_balance') return true;
        return (
          reminder.type === 'payment_followup' &&
          !(
            lowBalanceReminder &&
            lowBalanceReminder.actionIntent === reminder.actionIntent &&
            lowBalanceReminder.channel === reminder.channel &&
            lowBalanceReminder.message === reminder.message &&
            lowBalanceReminder.copyText === reminder.copyText
          )
        );
      })
    : surface.reminders;

  const calendarPanel = surface.workspaceId && (
    <CalendarSchedulingPanel
      key={studentId}
      workspaceId={surface.workspaceId}
      studentId={studentId}
      studentName={studentName}
      invitationName={student?.student}
      email={student?.email ?? null}
      timezone={scheduleTimezone}
      presentationActive={!billing}
      routeHash={location.hash}
      onCalendarStatus={calendarCancellation.onCalendarStatus}
      renderScheduled={(slot, close) => {
        const created = loadedLessons.find(
          (lesson) =>
            dateTimeInputInTimezone(lesson.startsAt, scheduleTimezone) ===
            `${slot.startDate}T${slot.localTime}`,
        );
        return created ? (
          <button
            type="button"
            className="product-button product-button--primary"
            onClick={() => {
              close();
              setOpenLessonId(created.id);
            }}
          >
            Open lesson
          </button>
        ) : null;
      }}
      defaultDurationMinutes={surface.lessonPlan.defaultDurationMinutes}
      onLedgerRefresh={async () => {
        const refreshed = await runAction('calendar-refresh', () =>
          getStudentScheduleBillingSurface(studentId),
        );
        if (!refreshed) throw new Error('Unable to refresh lessons after Calendar sync.');
      }}
    />
  );

  return (
    <section className={pageClassName}>
      {openLesson ? null : chargeReview}
      {openLesson ? (
        <LessonPanel
          key={openLesson.id}
          lesson={openLesson}
          studentName={studentName}
          timezone={workspaceTimezone}
          busy={Boolean(saving)}
          error={error}
          chargeReview={chargeReview}
          cancellation={calendarCancellation}
          homeworkAction={
            <LessonHomeworkAction
              lesson={openLesson}
              disabled={Boolean(saving)}
              run={runHomework}
              reviewCharge={requestChargeReview}
              className="product-button product-button--primary"
            />
          }
          extraAction={
            isLegacyScheduledLesson(openLesson) ? (
              <button
                type="button"
                className="product-button product-button--quiet"
                disabled={Boolean(saving)}
                onClick={() =>
                  setLegacyLessonHidden(openLesson.id, !hiddenLessons.includes(openLesson.id))
                }
              >
                {hiddenLessons.includes(openLesson.id)
                  ? 'Restore to schedule list'
                  : 'Hide from schedule list'}
              </button>
            ) : null
          }
          onComplete={(withoutHomework) => {
            if (withoutHomework)
              void runAction(openLesson.id, () => completeWithoutHomework(openLesson.id));
            else completeLesson(openLesson);
          }}
          onNoShow={() => markNoShow(openLesson.id)}
          onSave={async (update) => {
            let failure: string | null = null;
            const saved = await runAction(
              openLesson.id,
              () => updateStudentLesson(studentId, openLesson.id, update),
              (message) => {
                if (typeof message === 'string') failure = message;
              },
            );
            return saved ? null : (failure ?? 'Lesson not saved. Try again.');
          }}
          onClose={() => setOpenLessonId(null)}
        />
      ) : null}
      {calendarCancellation.dialog}
      {error ? (
        <p className="student-schedule-billing-error" role="alert">
          {error}
        </p>
      ) : null}

      {!split ? (
        <div className="student-schedule-billing-grid">
          <StudentAreaMetricCard
            eyebrow="Next lesson"
            value={
              surface.nextLesson
                ? formatDateTime(surface.nextLesson.startsAt, workspaceTimezone)
                : 'Not scheduled'
            }
            detail={
              surface.nextLesson
                ? `${surface.nextLesson.durationMinutes} min`
                : 'Check Google Calendar setup and sync below.'
            }
          />
          <StudentAreaMetricCard
            eyebrow="Lesson credits"
            value={formatCredits(surface.creditSummary.remaining)}
            detail={`${surface.creditSummary.purchased} purchased, ${surface.creditSummary.consumed} used`}
            tone={creditTone}
          />
          <StudentAreaMetricCard
            eyebrow="Latest payment"
            value={
              surface.payments[0]
                ? formatMoney(surface.payments[0].amountMinor, surface.payments[0].currency)
                : 'Not tracked'
            }
            detail={
              surface.payments[0]
                ? formatPlainDate(surface.payments[0].receivedAt)
                : 'Record payment with a package.'
            }
          />
        </div>
      ) : null}

      {split ? (
        <header className="student-operations-v2-heading">
          <h1>{billing ? 'Billing' : 'Schedule'}</h1>
          {billing ? (
            <button
              type="button"
              className="product-button product-button--primary"
              onClick={() => openBillingDialog('entry')}
            >
              <Plus size={16} aria-hidden="true" />
              Add billing entry
            </button>
          ) : (
            <div className="student-schedule-heading-actions">
              <p>
                Time zone: {timezoneDisplay} ·{' '}
                <time dateTime={surface.lessonWindows.date}>{surface.lessonWindows.date}</time>
              </p>
              {refreshLessons}
            </div>
          )}
        </header>
      ) : null}
      {split ? (
        <div hidden={!billing} className="student-operations-v2-billing">
          <section
            className={`student-operations-v2-credit student-operations-v2-credit-${creditTone}`}
            aria-label="Lesson credits"
          >
            <div className="student-operations-v2-credit-overview">
              <div>
                <strong>{surface.creditSummary.remaining}</strong>
                <h2>Lesson credits</h2>
              </div>
              <button
                type="button"
                className="product-button product-button--secondary"
                onClick={() => openBillingDialog('adjustment')}
              >
                Adjust credits
              </button>
            </div>
            <p className="student-operations-v2-credit-detail">
              {surface.creditSummary.purchased} purchased · {surface.creditSummary.consumed} used
              {surface.creditSummary.adjustments !== 0
                ? ` · ${surface.creditSummary.adjustments} adjusted`
                : ''}
            </p>
            <div className="student-operations-v2-credit-footer">
              <Link
                to={{
                  pathname: `/students/${encodeURIComponent(studentId)}/schedule`,
                  search: location.search,
                }}
              >
                <CalendarDays size={16} aria-hidden="true" />
                View schedule
              </Link>
              <button
                type="button"
                className="product-button product-button--quiet student-operations-v2-defaults"
                aria-label="Edit lesson defaults"
                onClick={() => openBillingDialog('defaults')}
              >
                Lesson defaults
                <span>{surface.lessonPlan.defaultDurationMinutes} min</span>
                <Pencil size={16} aria-hidden="true" />
              </button>
            </div>
          </section>
        </div>
      ) : null}
      <div hidden={billing} className="student-operations-schedule-region">
        {!split && (
          <div className="student-schedule-billing-window-heading">
            <p>
              Time zone: {timezoneDisplay} · {surface.lessonWindows.date}
            </p>
            {refreshLessons}
          </div>
        )}
        {split ? calendarPanel : null}
        {surface.workspaceId && !billing ? (
          <LearnerRequests
            workspaceId={surface.workspaceId}
            timezone={scheduleTimezone}
            studentId={studentId}
          />
        ) : null}
        {linkedLessonError && <p role="alert">The linked lesson could not be opened.</p>}
        {hiddenLessons.length > 0 && (
          <button
            type="button"
            className={split ? 'product-button product-button--quiet' : undefined}
            aria-pressed={showHiddenLessons}
            onClick={() => setShowHiddenLessons((show) => !show)}
          >
            Show hidden legacy lessons
          </button>
        )}
        <div className="student-schedule-groups">
          {(
            [
              {
                key: 'today',
                title: 'Today',
                items: surface.lessonWindows.today,
                empty: 'No lessons today.',
              },
              {
                key: 'recent',
                title: 'Recent lessons',
                items:
                  linkedLesson &&
                  linkedLesson.id === linkedLessonId &&
                  !loadedLessons.some((lesson) => lesson.id === linkedLessonId)
                    ? [linkedLesson, ...surface.lessonWindows.recent.items]
                    : surface.lessonWindows.recent.items,
                empty: 'No earlier lessons.',
              },
              {
                key: 'upcoming',
                title: split
                  ? 'Upcoming'
                  : surface.lessonWindows.upcoming.items.length > 3
                    ? 'Upcoming occurrences'
                    : 'Upcoming · Next 3 occurrences',
                items: surface.lessonWindows.upcoming.items,
                empty: split ? 'No upcoming lessons.' : 'No upcoming occurrences.',
              },
            ] as const
          )
            .slice()
            .sort((a, b) =>
              split
                ? ['today', 'upcoming', 'recent'].indexOf(a.key) -
                  ['today', 'upcoming', 'recent'].indexOf(b.key)
                : 0,
            )
            .map((group) => ({
              ...group,
              items: group.items.filter(
                (lesson) =>
                  lesson.id === linkedLessonId ||
                  ((group.key === 'recent' ||
                    lesson.status !== 'canceled' ||
                    lesson.schedulingSource !== 'calendar') &&
                    (showHiddenLessons ||
                      !isLegacyScheduledLesson(lesson) ||
                      !hiddenLessons.includes(lesson.id))),
              ),
            }))
            .map((group) => (
              <StudentAreaPanel
                key={group.key}
                className={`student-schedule-billing-panel student-schedule-group--${group.key}`}
              >
                <header>
                  {split ? (
                    <h2 className="student-area-section-label">{group.title}</h2>
                  ) : (
                    <StudentAreaSectionLabel>{group.title}</StudentAreaSectionLabel>
                  )}
                  {!split && group.key === 'today' ? (
                    <p>Credits are consumed only when a completed lesson is marked chargeable.</p>
                  ) : null}
                  {!split ? (
                    <p>Time zone: {timezoneDisplay}. Change the time zone in Business settings.</p>
                  ) : null}
                </header>
                {group.items.length === 0 ? (
                  split ? (
                    <p className="student-operations-v2-empty-lessons">{group.empty}</p>
                  ) : (
                    <StudentAreaEmptyState>{group.empty}</StudentAreaEmptyState>
                  )
                ) : (
                  <div className="student-schedule-billing-list">
                    {group.items.map((lesson) =>
                      split ? (
                        <LessonRow
                          key={lesson.id}
                          lesson={lesson}
                          timezone={workspaceTimezone}
                          rowRef={lesson.id === linkedLessonId ? focusLinkedLesson : undefined}
                          detail={calendarCancellation.statusIndicator(lesson.id)}
                          onOpen={() => setOpenLessonId(lesson.id)}
                        >
                          <LessonHomeworkAction
                            lesson={lesson}
                            disabled={Boolean(saving)}
                            run={runHomework}
                            reviewCharge={requestChargeReview}
                            className="product-button product-button--secondary"
                          />
                        </LessonRow>
                      ) : (
                        <article
                          key={lesson.id}
                          id={`lesson-${lesson.id}`}
                          ref={lesson.id === linkedLessonId ? focusLinkedLesson : undefined}
                          tabIndex={-1}
                          className="student-schedule-billing-list-row"
                        >
                          <>
                            <span className="student-operations-lesson-title">
                              <strong>
                                {lesson.title || formatDateTime(lesson.startsAt, workspaceTimezone)}
                              </strong>
                              <small>
                                {formatDateTime(lesson.startsAt, workspaceTimezone)} ·{' '}
                                {lesson.durationMinutes} min
                              </small>
                            </span>
                            <StudentAreaStatusPill
                              tone={
                                lesson.status === 'completed'
                                  ? 'success'
                                  : lesson.status === 'scheduled'
                                    ? 'quiet'
                                    : 'attention'
                              }
                            >
                              {lesson.status.replace('_', ' ')}
                              {group.key === 'today' && lesson.status === 'scheduled'
                                ? Date.now() >= new Date(lesson.startsAt).getTime() &&
                                  Date.now() <
                                    new Date(lesson.startsAt).getTime() +
                                      lesson.durationMinutes * 60000
                                  ? ' · In progress'
                                  : Date.now() < new Date(lesson.startsAt).getTime()
                                    ? ' · Later today'
                                    : ' · Elapsed'
                                : ''}
                            </StudentAreaStatusPill>
                          </>
                          <>
                            {calendarCancellation.statusIndicator(lesson.id)}
                            <StudentAreaStatusPill tone="quiet">
                              {lesson.schedulingSource === 'calendar'
                                ? 'Google Calendar'
                                : 'Historical / unmanaged'}
                            </StudentAreaStatusPill>
                            <StudentAreaStatusPill
                              tone={
                                lesson.homework.status === 'published' ||
                                lesson.homework.status === 'memory_ready'
                                  ? 'success'
                                  : lesson.homework.status === 'not_started' ||
                                      lesson.homework.status === 'not_planned'
                                    ? 'quiet'
                                    : 'attention'
                              }
                            >
                              {lesson.homework.status === 'not_planned'
                                ? 'No homework planned'
                                : `homework ${lesson.homework.status.replaceAll('_', ' ')}`}
                            </StudentAreaStatusPill>
                          </>
                          <div className="student-schedule-billing-actions">
                            <LessonHomeworkAction
                              lesson={lesson}
                              disabled={Boolean(saving)}
                              run={runHomework}
                              reviewCharge={requestChargeReview}
                              legacy
                            />
                            {lesson.status === 'scheduled' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={
                                    Boolean(saving) ||
                                    new Date(lesson.startsAt).getTime() > Date.now()
                                  }
                                  title={
                                    new Date(lesson.startsAt).getTime() > Date.now()
                                      ? 'Available once the lesson starts'
                                      : lesson.plannedCharge == null
                                        ? 'Review lesson charge'
                                        : lessonChargeLabel(lesson)
                                  }
                                  onClick={() => {
                                    void completeLesson(lesson);
                                  }}
                                >
                                  Complete
                                </button>
                                <button
                                  type="button"
                                  disabled={
                                    Boolean(saving) ||
                                    new Date(lesson.startsAt).getTime() > Date.now()
                                  }
                                  title="No charge"
                                  onClick={() => {
                                    markNoShow(lesson.id);
                                  }}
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
                            ) : null}
                            {isUpcomingScheduledLesson(lesson) &&
                              lesson.schedulingSource === 'calendar' &&
                              surface.workspaceId &&
                              calendarCancellation.canCancel && (
                                <button
                                  type="button"
                                  disabled={
                                    calendarCancellation.operationState(lesson.id) === 'pending' ||
                                    Boolean(saving)
                                  }
                                  onClick={() =>
                                    calendarCancellation.open({
                                      workspaceId: surface.workspaceId!,
                                      studentId,
                                      id: lesson.id,
                                      startsAt: lesson.startsAt,
                                      displayTime: formatDateTime(
                                        lesson.startsAt,
                                        workspaceTimezone,
                                      ),
                                    })
                                  }
                                >
                                  Cancel lesson
                                </button>
                              )}
                            {isLegacyScheduledLesson(lesson) && (
                              <button
                                type="button"
                                disabled={Boolean(saving) || editingLessonId === lesson.id}
                                onClick={() =>
                                  setLegacyLessonHidden(
                                    lesson.id,
                                    !hiddenLessons.includes(lesson.id),
                                  )
                                }
                              >
                                {hiddenLessons.includes(lesson.id)
                                  ? 'Restore to schedule list'
                                  : 'Hide from schedule list'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={Boolean(saving)}
                              onClick={(event) => {
                                editLessonTrigger.current = event.currentTarget;
                                setEditingLessonId(lesson.id);
                                setLessonEditForm({
                                  notes: lesson.notes ?? '',
                                  consumesCredit:
                                    lesson.status === 'scheduled'
                                      ? lesson.plannedCharge
                                      : lesson.consumesCredit,
                                });
                              }}
                            >
                              Edit
                            </button>
                          </div>
                          {editingLessonId === lesson.id ? (
                            <form
                              className="student-schedule-billing-edit-form"
                              onSubmit={async (event) => {
                                event.preventDefault();
                                if (saving) return;
                                const updated = await runAction(lesson.id, () =>
                                  updateStudentLesson(studentId, lesson.id, {
                                    notes: lessonEditForm.notes || null,
                                    ...(lesson.status === 'scheduled'
                                      ? {
                                          ...(lessonEditForm.consumesCredit === null
                                            ? {}
                                            : { plannedCharge: lessonEditForm.consumesCredit }),
                                          expectedStatus: 'scheduled' as const,
                                          expectedPlannedCharge: lesson.plannedCharge,
                                        }
                                      : {
                                          consumesCredit:
                                            lessonEditForm.consumesCredit ?? lesson.consumesCredit,
                                        }),
                                  }),
                                );
                                if (updated) closeLessonEditor();
                              }}
                            >
                              <label>
                                Operational notes
                                <textarea
                                  disabled={Boolean(saving)}
                                  value={lessonEditForm.notes}
                                  onChange={(event) =>
                                    setLessonEditForm({
                                      ...lessonEditForm,
                                      notes: event.target.value,
                                    })
                                  }
                                />
                              </label>
                              {lesson.status === 'scheduled' && lesson.plannedCharge === null ? (
                                <label>
                                  Lesson charge
                                  <select
                                    disabled={Boolean(saving)}
                                    value={
                                      lessonEditForm.consumesCredit === null
                                        ? ''
                                        : String(lessonEditForm.consumesCredit)
                                    }
                                    onChange={(event) =>
                                      setLessonEditForm({
                                        ...lessonEditForm,
                                        consumesCredit:
                                          event.target.value === ''
                                            ? null
                                            : event.target.value === 'true',
                                      })
                                    }
                                  >
                                    <option value="">Not set</option>
                                    <option value="true">1 lesson credit</option>
                                    <option value="false">No charge</option>
                                  </select>
                                </label>
                              ) : (
                                <label>
                                  Chargeable
                                  <input
                                    type="checkbox"
                                    disabled={Boolean(saving)}
                                    checked={lessonEditForm.consumesCredit === true}
                                    onChange={(event) =>
                                      setLessonEditForm({
                                        ...lessonEditForm,
                                        consumesCredit: event.target.checked,
                                      })
                                    }
                                  />
                                </label>
                              )}
                              <>
                                <button type="submit" disabled={Boolean(saving)}>
                                  Save
                                </button>
                                <button type="button" onClick={closeLessonEditor}>
                                  Close
                                </button>
                              </>
                            </form>
                          ) : null}
                        </article>
                      ),
                    )}
                  </div>
                )}
                {group.key !== 'today' ? (
                  <div className="student-schedule-billing-paging">
                    {pageState[group.key].error ? (
                      <p role="alert">{pageState[group.key].error}</p>
                    ) : null}
                    {surface.lessonWindows[group.key].nextCursor ? (
                      <button
                        type="button"
                        className={split ? 'product-button product-button--secondary' : undefined}
                        disabled={pageState[group.key].loading || Boolean(saving) || refreshing}
                        onClick={() => {
                          void loadPage(group.key as StudentLessonWindow);
                        }}
                      >
                        {pageState[group.key].loading
                          ? 'Loading lessons…'
                          : pageState[group.key].error
                            ? 'Retry ' +
                              (group.key === 'recent' ? 'older lessons' : 'upcoming occurrences')
                            : group.key === 'recent'
                              ? 'Load older lessons'
                              : 'Load more upcoming occurrences'}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </StudentAreaPanel>
            ))}
        </div>
        {split ? (
          <footer className="student-operations-v2-schedule-footer">
            <span>{formatCredits(surface.creditSummary.remaining)}</span>
            <Link
              to={{
                pathname: `/students/${encodeURIComponent(studentId)}/billing`,
                search: location.search,
              }}
            >
              View billing
            </Link>
          </footer>
        ) : null}
      </div>
      {!split && (
        <details className="student-schedule-billing-management">
          <summary>Manage schedule, defaults and packages</summary>
          {calendarPanel}
          <div className="student-schedule-billing-columns">
            <StudentAreaPanel className="student-schedule-billing-panel">
              <StudentAreaSectionLabel>Lesson defaults and notes</StudentAreaSectionLabel>
              {planFormContent}
            </StudentAreaPanel>
            {packagePanel}
          </div>
        </details>
      )}

      {billing && (
        <StudentBillingActivity
          payments={surface.payments}
          creditEvents={surface.creditEvents}
          timezone={workspaceTimezone ?? surface.lessonWindows.timezone}
          studentId={studentId}
          lessonTitles={
            new Map(
              [
                ...surface.lessons,
                ...surface.lessonWindows.today,
                ...surface.lessonWindows.recent.items,
                ...surface.lessonWindows.upcoming.items,
              ].flatMap((lesson) => (lesson.title ? [[lesson.id, lesson.title] as const] : [])),
            )
          }
        />
      )}
      {!split && (
        <StudentAreaPanel className="student-schedule-billing-panel">
          <header>
            <StudentAreaSectionLabel>Payment History</StudentAreaSectionLabel>
            <p>
              Recorded payments are factual ledger entries, separate from lesson-credit packages.
            </p>
          </header>
          <details>
            <summary>Record a payment</summary>
            {paymentFormContent}
          </details>
          <div className="student-schedule-billing-list">
            {surface.payments.map((payment) => (
              <article key={payment.id} className="student-schedule-billing-list-row compact">
                <span>
                  <strong>{formatMoney(payment.amountMinor, payment.currency)}</strong>
                  <small>
                    {formatPlainDate(payment.receivedAt)}
                    {payment.method ? ` · ${payment.method}` : ''}
                  </small>
                </span>
                {payment.receiptReference && <small>Receipt {payment.receiptReference}</small>}
                {payment.note ? <small>{payment.note}</small> : null}
              </article>
            ))}
          </div>
        </StudentAreaPanel>
      )}
      {!split || visibleReminders.length > 0 || (surface.latestHiddenReminder && !billing) ? (
        <StudentAreaPanel className="student-schedule-billing-panel">
          <header>
            {split ? (
              <h2 className="student-area-section-label">Follow-ups</h2>
            ) : (
              <StudentAreaSectionLabel>Reminders</StudentAreaSectionLabel>
            )}
            {!split ? <p>Manual follow-ups; some include actions.</p> : null}
          </header>
          {visibleReminders.length === 0 ? (
            <StudentAreaEmptyState>No operational reminders are needed.</StudentAreaEmptyState>
          ) : (
            <div className="student-schedule-billing-list">
              {visibleReminders.map((reminder) => (
                <article
                  key={`${reminder.type}-${reminder.lessonId ?? 'none'}`}
                  className="student-schedule-billing-reminder"
                >
                  <StudentAreaStatusPill
                    tone={reminder.severity === 'urgent' ? 'warning' : 'attention'}
                  >
                    {reminder.channel}
                  </StudentAreaStatusPill>
                  <span>
                    <strong>{reminder.title}</strong>
                    <small>{reminder.message}</small>
                    {reminder.lessonSummary ? (
                      <small className="student-schedule-billing-reminder-detail">
                        {formatReminderLessonDetail(reminder.lessonSummary, workspaceTimezone)}
                      </small>
                    ) : null}
                  </span>
                  {reminder.actionIntent === 'complete_lesson_and_start_assignment' &&
                  reminder.lessonId ? (
                    <div className="student-schedule-billing-actions">
                      <LessonHomeworkAction
                        lesson={loadedLessons.find(
                          (item) => item.id === reminder.lessonId && item.studentId === studentId,
                        )}
                        followup={{
                          studentId,
                          lessonId: reminder.lessonId,
                          description: [
                            studentName,
                            reminder.lessonSummary &&
                              formatReminderLessonDetail(reminder.lessonSummary, workspaceTimezone),
                          ]
                            .filter(Boolean)
                            .join(', '),
                        }}
                        legacy={!split}
                        disabled={Boolean(saving)}
                        run={runHomework}
                        reviewCharge={requestChargeReview}
                      />
                      {reminder.lessonStatus === 'scheduled' ? (
                        <button
                          type="button"
                          disabled={Boolean(saving)}
                          onClick={() => {
                            const lessonId = reminder.lessonId;
                            if (lessonId) {
                              void runAction(lessonId, () => completeWithoutHomework(lessonId));
                            }
                          }}
                        >
                          Complete without homework
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={Boolean(saving)}
                        onClick={() => {
                          void runAction(`hide-${reminder.lessonId}`, () => hideReminder(reminder));
                        }}
                      >
                        Hide
                      </button>
                    </div>
                  ) : (
                    <textarea
                      aria-label={`Reminder copy for ${studentName}`}
                      readOnly
                      value={reminder.copyText}
                    />
                  )}
                </article>
              ))}
            </div>
          )}
          {surface.latestHiddenReminder && !billing ? (
            <div className="student-schedule-billing-hidden-reminder">
              <span>
                Hidden:{' '}
                {formatReminderLessonDetail(
                  surface.latestHiddenReminder.lessonSummary,
                  workspaceTimezone,
                )}
              </span>
              <button
                type="button"
                disabled={Boolean(saving)}
                onClick={() => {
                  void runAction('undo-hidden-reminder', () =>
                    undoLatestHiddenStudentReminder(studentId),
                  );
                }}
              >
                Undo hide
              </button>
            </div>
          ) : null}
          {!split ? (
            <StudentAreaActionLink to={`/students/${encodeURIComponent(studentId)}/overview`}>
              Back to overview
            </StudentAreaActionLink>
          ) : null}
        </StudentAreaPanel>
      ) : null}
      {split && (
        <StudentBillingEntryDialog
          key={studentId}
          open={billing && billingDialog === 'entry'}
          initialCurrency={surface.payments[0]?.currency ?? 'USD'}
          timezone={scheduleTimezone}
          paymentReferenceRequired={surface.paymentReferenceRequired}
          saving={Boolean(saving)}
          error={billingDialogError}
          onClose={closeBillingDialog}
          onDiscardAttempt={refreshAndCloseBillingDialog}
          onSave={async (entry) => {
            const saved = await runAction(
              entry.kind,
              () =>
                entry.kind === 'package'
                  ? addStudentPackage(studentId, entry.body)
                  : recordStudentPayment(studentId, entry.body),
              setBillingDialogError,
            );
            if (saved) closeBillingDialog();
            return saved;
          }}
        />
      )}
      {billing && billingDialog === 'defaults' ? (
        <StudioV2Dialog
          title="Edit lesson defaults"
          onClose={requestClosePlan}
          closeDisabled={Boolean(saving)}
        >
          {planFormContent}
        </StudioV2Dialog>
      ) : null}
      {billingDialog === 'adjustment' && (
        <StudentCreditAdjustmentDialog
          // Stays mounted off the Billing route, so Back and Forward keep the retry identity.
          open={billing}
          balance={surface.creditSummary.remaining}
          saving={Boolean(saving)}
          error={billingDialogError}
          onClose={closeBillingDialog}
          onDiscardAttempt={refreshAndCloseBillingDialog}
          onSave={async (adjustment) => {
            const saved = await runAction(
              'adjustment',
              () => adjustStudentCredits(studentId, adjustment),
              setBillingDialogError,
            );
            if (saved) closeBillingDialog();
          }}
        />
      )}
    </section>
  );
};
