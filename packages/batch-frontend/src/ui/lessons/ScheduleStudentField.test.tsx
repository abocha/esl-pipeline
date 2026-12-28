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
      {student ? <p>Scheduling for {student.name}</p> : null}
    </>
  );
}

describe('useScheduleStudent', () => {
  it('consumes the Enter that picks a student, so it cannot also book a lesson', async () => {
    vi.mocked(fetchStudentOptions).mockResolvedValue({
      students: [
        { id: 'alex', name: 'Alex' },
        { id: 'cora', name: 'Cora' },
      ],
    });
    vi.mocked(getStudentProfile).mockResolvedValue({ email: null } as never);
    vi.mocked(getStudentScheduleBillingSurface).mockResolvedValue({
      lessonPlan: { defaultDurationMinutes: 50 },
    } as never);
    render(<Harness />, { wrapper: MemoryRouter });
    await screen.findByRole('button', { name: 'Alex' });
    const search = screen.getByRole('searchbox', { name: 'Find a student' });
    fireEvent.change(search, { target: { value: 'al' } });
    const enter = createEvent.keyDown(search, { key: 'Enter' });
    fireEvent(search, enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(await screen.findByText('Scheduling for Alex')).toBeTruthy();
  });
});
