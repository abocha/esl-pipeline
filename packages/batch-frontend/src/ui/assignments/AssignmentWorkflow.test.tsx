import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { StudioV2Provider } from '../studio-v2/StudioV2Context';
import { AssignmentWorkflow } from './AssignmentWorkflow';
import type { AssignmentWorkflowStep } from './assignment-workflow';

const steps: AssignmentWorkflowStep[] = [
  { id: 'student', label: 'Student', status: 'complete' },
  { id: 'source', label: 'Lesson source', status: 'current' },
  { id: 'context', label: 'Teaching context', status: 'locked' },
  { id: 'assignment', label: 'Create', status: 'locked' },
  { id: 'review', label: 'Review & share', status: 'locked' },
];

describe('AssignmentWorkflow', () => {
  it('retains controller navigation, save recovery and locked steps in the v2 presentation', async () => {
    const onStepRequest = vi.fn();
    const onRetrySave = vi.fn();
    const onContinue = vi.fn();
    render(
      <MemoryRouter>
        <StudioV2Provider enabled>
          <AssignmentWorkflow
            steps={steps}
            activeStep="source"
            highestAvailableStep="source"
            saveState="error"
            onStepRequest={onStepRequest}
            onBack={vi.fn()}
            onRetrySave={onRetrySave}
            onContinue={onContinue}
            continueLabel="Confirm source"
          >
            Current transcript editor
          </AssignmentWorkflow>
        </StudioV2Provider>
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Assignments' }).getAttribute('href')).toBe('/');
    expect(screen.getByRole('button', { name: 'Lesson source' }).getAttribute('aria-current')).toBe(
      'step',
    );
    expect(
      (screen.getByRole('button', { name: 'Teaching context' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Student' }));
    await userEvent.click(screen.getByRole('button', { name: 'Retry save' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm source' }));
    expect(onStepRequest).toHaveBeenCalledWith('student');
    expect(onRetrySave).toHaveBeenCalledTimes(1);
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Current transcript editor')).toBeTruthy();
  });
  it('says that continuing completes the lesson from the moment the lesson ends', () => {
    vi.useFakeTimers({ now: new Date('2026-12-29T10:49:00.000Z') });
    const lesson = {
      id: 'lesson',
      studentId: 'student',
      status: 'scheduled',
      startsAt: '2026-12-29T10:00:00.000Z',
      durationMinutes: 50,
      plannedCharge: true,
      consumesCredit: false,
    } as StudentLessonDto;
    const view = (shown: StudentLessonDto, savesReachLesson = true) => (
      <MemoryRouter>
        <StudioV2Provider enabled>
          <AssignmentWorkflow
            steps={steps}
            activeStep="source"
            highestAvailableStep="source"
            saveState="saved"
            lesson={shown}
            savesReachLesson={savesReachLesson}
            onStepRequest={vi.fn()}
            onBack={vi.fn()}
          >
            Source
          </AssignmentWorkflow>
        </StudioV2Provider>
      </MemoryRouter>
    );
    try {
      const { rerender } = render(view(lesson));
      expect(screen.queryByText(/Continuing completes/)).toBeNull();
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText('Continuing completes this lesson · 1 lesson credit')).toBeTruthy();
      rerender(view({ ...lesson, plannedCharge: null }));
      expect(screen.getByText(/· Review charge first$/)).toBeTruthy();
      rerender(view({ ...lesson, plannedCharge: false }));
      expect(screen.getByText(/· No charge$/)).toBeTruthy();
      rerender(view(lesson, false));
      expect(screen.queryByText(/Continuing completes/)).toBeNull();
      rerender(view({ ...lesson, status: 'completed' }));
      expect(screen.queryByText(/Continuing completes/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it('renders semantic progress and focused content', () => {
    render(
      <AssignmentWorkflow
        steps={steps}
        activeStep="source"
        highestAvailableStep="source"
        saveState="saved"
        onStepRequest={vi.fn()}
        onBack={vi.fn()}
        onContinue={vi.fn()}
        continueLabel="Confirm and continue"
      >
        Lesson source content
      </AssignmentWorkflow>,
    );
    expect(screen.getByRole('navigation', { name: 'Assignment progress' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Lesson source/i }).getAttribute('aria-current'),
    ).toBe('step');
    expect(
      (screen.getByRole('button', { name: /Teaching context/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText('Lesson source content')).toBeTruthy();
  });

  it('keeps save status without repeating the active step in a page header', () => {
    render(
      <AssignmentWorkflow
        steps={steps}
        activeStep="source"
        highestAvailableStep="source"
        saveState="saved"
        onStepRequest={vi.fn()}
        onBack={vi.fn()}
      >
        Lesson source content
      </AssignmentWorkflow>,
    );

    expect(screen.getByRole('region', { name: 'Assignment builder' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('All changes saved');
    expect(screen.queryByText('Assignment builder')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Lesson source' })).toBeNull();
  });

  it('keeps the selected student visible in the workflow context', () => {
    render(
      <AssignmentWorkflow
        steps={steps}
        activeStep="source"
        highestAvailableStep="source"
        saveState="saved"
        studentName="Yulia G"
        onStepRequest={vi.fn()}
        onBack={vi.fn()}
      >
        Lesson source content
      </AssignmentWorkflow>,
    );

    expect(screen.getByText('Assignment for Yulia G')).toBeTruthy();
  });

  it('allows returning to a completed step without discarding work', async () => {
    const onStepRequest = vi.fn();
    render(
      <AssignmentWorkflow
        steps={steps}
        activeStep="source"
        highestAvailableStep="source"
        saveState="idle"
        onStepRequest={onStepRequest}
        onBack={vi.fn()}
        onContinue={vi.fn()}
        continueLabel="Confirm and continue"
      >
        Content
      </AssignmentWorkflow>,
    );
    await userEvent.click(screen.getByRole('button', { name: /Student/i }));
    expect(onStepRequest).toHaveBeenCalledWith('student');
  });
});
