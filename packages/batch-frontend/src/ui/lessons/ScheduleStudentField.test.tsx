import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import {
  fetchStudentOptions,
  getStudentProfile,
  getStudentScheduleBillingSurface,
} from '../../utils/api';
import { useScheduleStudent } from './ScheduleStudentField';

vi.mock('../../utils/api', () => ({
  fetchStudentOptions: vi.fn(),
  getStudentProfile: vi.fn(),
  getStudentScheduleBillingSurface: vi.fn(),
}));

function Harness() {
  const { student, field } = useScheduleStudent(true);
  return (
    <>
      {field}
      {student ? (
        <p>
          Scheduling for {student.name} (invite {student.invitationName})
        </p>
      ) : null}
    </>
  );
}

describe('useScheduleStudent', () => {
  it('consumes the Enter that picks a student, so it cannot also book a lesson', async () => {
    vi.mocked(fetchStudentOptions).mockResolvedValue({
      students: [
        { id: 'alex', name: 'Teacher label', originalName: 'Alex', aliases: ['Саша'] },
        { id: 'cora', name: 'Cora' },
      ],
    });
    vi.mocked(getStudentProfile).mockResolvedValue({
      id: 'alex',
      student: 'Alex',
      displayName: 'Teacher label',
      email: null,
    });
    vi.mocked(getStudentScheduleBillingSurface).mockResolvedValue({
      lessonPlan: { defaultDurationMinutes: 50 },
    } as never);
    render(<Harness />, { wrapper: MemoryRouter });
    await screen.findByRole('button', { name: 'Teacher label' });
    const search = screen.getByRole('searchbox', { name: 'Find a student' });
    fireEvent.change(search, { target: { value: 'САША' } });
    const enter = createEvent.keyDown(search, { key: 'Enter' });
    fireEvent(search, enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(await screen.findByText('Scheduling for Teacher label (invite Alex)')).toBeTruthy();
  });
});
