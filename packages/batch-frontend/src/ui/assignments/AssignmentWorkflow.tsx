import {
  ArrowLeft,
  Check,
  ClipboardList,
  FileInput,
  Send,
  Sparkles,
  UserRound,
} from 'lucide-react';
import type React from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { LessonSummary } from '../lessons/LessonSummary';
import { lessonCompletionLabel, lessonHasEnded } from '../students/LessonChargeReview';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import { ProductButton } from '../system/ProductButton';
import type { AssignmentStepId, AssignmentWorkflowStep } from './assignment-workflow';

import './AssignmentWorkflow.css';

export interface AssignmentWorkflowProps {
  editorActive?: boolean;
  steps: readonly AssignmentWorkflowStep[];
  activeStep: AssignmentStepId;
  highestAvailableStep: AssignmentStepId;
  saveState: null | 'idle' | 'saving' | 'saved' | 'error' | 'conflict' | 'ambiguous';
  studentName?: string | null;
  lessonOnly?: boolean;
  /** The lesson this work belongs to, kept in view from entry to sharing. */
  lesson?: StudentLessonDto;
  /** Saves of this work still reach the lesson: the first one after its end completes it. */
  savesReachLesson?: boolean;
  timezone?: string | null;
  guidance?: React.ReactNode;
  postFooter?: React.ReactNode;
  support?: React.ReactNode;
  onStepRequest: (step: AssignmentStepId) => void;
  onBack: () => void;
  onContinue?: () => void;
  onRetrySave?: () => void;
  continueLabel?: string;
  continueDisabled?: boolean;
  continueFeedback?: React.ReactNode;
  onComplete?: () => void;
  completionLabel?: string;
  children: React.ReactNode;
}

const stepIcons = {
  student: UserRound,
  source: FileInput,
  context: ClipboardList,
  assignment: Sparkles,
  review: Send,
} as const;

const saveLabels = {
  idle: 'Unsaved changes',
  saving: 'Saving…',
  saved: 'All changes saved',
  error: 'Saving needs attention',
  conflict: 'Newer saved work found',
  ambiguous: 'Checking whether the change completed',
} as const;

export function AssignmentWorkflow({
  editorActive = false,
  steps,
  activeStep,
  saveState,
  studentName,
  lessonOnly = false,
  lesson,
  savesReachLesson = false,
  timezone = null,
  guidance,
  postFooter,
  support,
  onStepRequest,
  onBack,
  onContinue,
  onRetrySave,
  continueLabel,
  continueDisabled = false,
  continueFeedback,
  onComplete,
  completionLabel,
  children,
}: AssignmentWorkflowProps) {
  const studioV2 = useStudioV2();
  const root = useRef<HTMLElement>(null);
  const progress = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const host = root.current;
    const bar = progress.current;
    if (!editorActive || !host || !bar) return;
    const measure = () => {
      host.style.setProperty(
        '--assignment-progress-height',
        `${bar.getBoundingClientRect().height}px`,
      );
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      host.style.removeProperty('--assignment-progress-height');
    };
  }, [editorActive]);
  const shownStep = useRef(activeStep);
  useLayoutEffect(() => {
    if (shownStep.current === activeStep) return;
    shownStep.current = activeStep;
    // A new step starts at its lesson and title. Focus left on the footer button would let a second
    // Enter skip the step, and the browser would hold that button in place while the step loads.
    if (footer.current?.contains(document.activeElement))
      canvas.current?.focus({ preventScroll: true });
    const host = root.current;
    if (host && host.getBoundingClientRect().top < 0) host.scrollIntoView?.({ block: 'start' });
  }, [activeStep]);
  // The lesson can end while its homework is being written, and what a save does changes then.
  const [, setLessonEnded] = useState(0);
  const lessonEnd =
    lesson?.status === 'scheduled' && !lessonHasEnded(lesson)
      ? Date.parse(lesson.startsAt) + lesson.durationMinutes * 60_000
      : null;
  useEffect(() => {
    // Later than a day away, the page will have been opened again; long timers also overflow.
    if (lessonEnd === null || lessonEnd - Date.now() > 86_400_000) return;
    const timer = setTimeout(() => setLessonEnded((count) => count + 1), lessonEnd - Date.now());
    return () => clearTimeout(timer);
  }, [lessonEnd]);
  const completionNote =
    studioV2 && savesReachLesson && lesson?.status === 'scheduled' && lessonHasEnded(lesson)
      ? `Continuing completes this lesson · ${lessonCompletionLabel(lesson)}`
      : null;
  const lessonLink =
    studioV2 && lesson ? (
      <Link
        className="assignment-workflow__lesson"
        to={`/students/${encodeURIComponent(lesson.studentId)}/schedule#lesson-${encodeURIComponent(lesson.id)}`}
        aria-label={`Open the lesson for ${studentName?.trim() || 'this assignment'}`}
      >
        <LessonSummary lesson={lesson} timezone={timezone} studentName={studentName} />
      </Link>
    ) : null;
  return (
    <section
      ref={root}
      className={`assignment-workflow${editorActive ? ' assignment-workflow--editing' : ''}${studioV2 ? ' assignment-workflow--v2' : ''}`}
      aria-label="Assignment builder"
    >
      {(studioV2 || (!editorActive && (studentName?.trim() || saveState))) && (
        <div className="assignment-workflow__status">
          {studioV2 ? (
            <Link className="assignment-workflow__back-list" to="/">
              <ArrowLeft size={16} aria-hidden="true" />
              Assignments
            </Link>
          ) : null}
          {lessonLink ??
            (studentName?.trim() ? (
              <span className="assignment-workflow__identity">
                {lessonOnly ? 'Lesson' : 'Assignment'} for {studentName.trim()}
              </span>
            ) : null)}
          {completionNote ? (
            <span className="assignment-workflow__lesson-note" role="status">
              {completionNote}
            </span>
          ) : null}
          {/* The editor reports its own saves beside its controls. */}
          {saveState && !editorActive && (
            <span
              className={`assignment-workflow__save assignment-workflow__save--${saveState}`}
              role="status"
              aria-live="polite"
            >
              {saveState === 'saved' ? <Check aria-hidden="true" /> : null}
              {saveLabels[saveState]}
              {saveState === 'error' && onRetrySave ? (
                <button type="button" className="minimal-secondary" onClick={onRetrySave}>
                  Retry save
                </button>
              ) : null}
            </span>
          )}
        </div>
      )}

      <nav
        ref={progress}
        className="assignment-workflow__progress"
        aria-label="Assignment progress"
      >
        <ol>
          {steps.map((step, index) => {
            const Icon = stepIcons[step.id];
            const visualStatus = step.id === activeStep ? 'current' : step.status;
            const disabled = visualStatus === 'locked' || visualStatus === 'skipped';
            return (
              <li key={step.id} data-status={visualStatus}>
                <button
                  type="button"
                  disabled={disabled}
                  aria-current={step.id === activeStep ? 'step' : undefined}
                  onClick={() => onStepRequest(step.id)}
                >
                  <span className="assignment-workflow__step-icon">
                    {visualStatus === 'complete' ? (
                      <Check aria-hidden="true" />
                    ) : (
                      <Icon aria-hidden="true" />
                    )}
                  </span>
                  <span className="assignment-workflow__step-copy">
                    {!studioV2 || visualStatus === 'skipped' ? (
                      <small>{visualStatus === 'skipped' ? 'Skipped' : `Step ${index + 1}`}</small>
                    ) : null}
                    <strong>{step.label}</strong>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <div
        className={`assignment-workflow__layout${guidance ? '' : ' assignment-workflow__layout--single'}`}
      >
        <div ref={canvas} className="assignment-workflow__canvas" tabIndex={-1}>
          {children}
        </div>
        {guidance ? <aside className="assignment-workflow__guidance">{guidance}</aside> : null}
      </div>

      <footer ref={footer} className="assignment-workflow__footer">
        {activeStep !== 'student' ? (
          <ProductButton variant="quiet" icon={<ArrowLeft />} onClick={onBack}>
            Back
          </ProductButton>
        ) : null}
        <div className="assignment-workflow__footer-action">
          {continueFeedback ? (
            <div className="assignment-workflow__footer-feedback">{continueFeedback}</div>
          ) : null}
          {onComplete && completionLabel ? (
            <ProductButton variant="secondary" onClick={onComplete}>
              {completionLabel}
            </ProductButton>
          ) : !editorActive && onContinue && continueLabel ? (
            <ProductButton onClick={onContinue} disabled={continueDisabled}>
              {continueLabel}
            </ProductButton>
          ) : null}
        </div>
      </footer>

      {postFooter ? <div className="assignment-workflow__post-footer">{postFooter}</div> : null}

      {support ? <div className="assignment-workflow__support">{support}</div> : null}
    </section>
  );
}
