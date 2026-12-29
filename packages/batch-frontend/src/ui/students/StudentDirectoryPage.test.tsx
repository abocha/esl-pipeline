import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StudentDirectoryPage } from './StudentDirectoryPage';
import {
  foundationalProfileFormToStructuredContent,
  INITIAL_CREATE_STUDENT_FORM,
} from './StudentProfileUi.logic';

const apiMocks = vi.hoisted(() => ({
  archiveStudentProfile: vi.fn(),
  createStudentProfile: vi.fn(),
  getProfileContent: vi.fn(),
  listStudents: vi.fn(),
  restoreStudentProfile: vi.fn(),
}));

vi.mock('../../utils/api', () => apiMocks);

function renderDirectory() {
  return render(
    <MemoryRouter>
      <StudentDirectoryPage />
    </MemoryRouter>,
  );
}

describe('StudentDirectoryPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    apiMocks.listStudents.mockResolvedValue({
      items: [
        {
          id: 'student-alex-rivera',
          student: 'Alex Rivera',
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
      order: 'asc',
    });
    apiMocks.archiveStudentProfile.mockResolvedValue({
      id: 'student-alex-rivera',
      student: 'Alex Rivera',
      archivedAt: '2026-01-03T00:00:00.000Z',
    });
    apiMocks.restoreStudentProfile.mockResolvedValue({
      id: 'student-alex-rivera',
      student: 'Alex Rivera',
      archivedAt: null,
    });
  });

  it('renders compact learner links into the persistent workspace', async () => {
    renderDirectory();

    expect(await screen.findByText('AR')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Alex Rivera' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Alex Rivera' }).getAttribute('href')).toBe(
      '/students/student-alex-rivera/overview',
    );
    expect(screen.queryByRole('link', { name: /Open Overview/i })).toBeNull();
  });

  it('keeps the loaded roster in place when only the student tab changes', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/students/student-alex-rivera/overview']}>
        <StudentDirectoryPage />
        <Link to="/students/student-alex-rivera/billing">Open Billing</Link>
      </MemoryRouter>,
    );
    const row = await screen.findByRole('link', { name: 'Alex Rivera' });

    await user.click(screen.getByRole('link', { name: 'Open Billing' }));

    expect(screen.getByRole('link', { name: 'Alex Rivera' })).toBe(row);
    expect(screen.queryByRole('status', { name: 'Loading students' })).toBeNull();
    expect(apiMocks.listStudents).toHaveBeenCalledTimes(1);
  });

  it('shows the student-list error without normal empty-state copy', async () => {
    apiMocks.listStudents.mockRejectedValueOnce(new Error('Student directory unavailable.'));

    renderDirectory();

    expect(await screen.findByText('Student directory unavailable.')).toBeTruthy();
    expect(screen.queryByText(/No students yet/i)).toBeNull();
    expect(screen.queryByText(/No archived students/i)).toBeNull();
  });

  it('shows the active empty state after a successful empty response', async () => {
    apiMocks.listStudents.mockResolvedValueOnce({
      items: [],
      total: 0,
      limit: 200,
      offset: 0,
      order: 'asc',
    });

    renderDirectory();

    expect(await screen.findByText('No students yet.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Add your first student' }));
    expect(screen.getByRole('dialog', { name: 'Add student' })).toBeTruthy();
  });

  it('uses the same student-owned create form without loading profile options', async () => {
    const user = userEvent.setup();
    apiMocks.createStudentProfile.mockResolvedValue({
      id: 'student-nadia',
      student: 'Nadia',
    });

    renderDirectory();

    await user.click(screen.getByRole('button', { name: /Add student/i }));
    expect(screen.queryByLabelText(/Initial Profile/i)).toBeNull();
    expect(screen.queryByText(/Advanced fields/i)).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Nadia' } });
    fireEvent.change(screen.getByLabelText(/Stable Strengths/i), {
      target: { value: 'Comfortable with prepared speaking.' },
    });
    await user.click(
      within(screen.getByRole('dialog', { name: 'Add student' })).getByRole('button', {
        name: 'Add student',
      }),
    );

    expect(apiMocks.createStudentProfile).toHaveBeenCalledWith({
      student: 'Nadia',
      starterProfile: {
        stableStrengths: 'Comfortable with prepared speaking.',
      },
    });
  });

  it('clears create-student validation when the tutor edits the form', async () => {
    const user = userEvent.setup();

    renderDirectory();

    await user.click(screen.getByRole('button', { name: /Add student/i }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Add student' })).getByRole('button', {
        name: 'Add student',
      }),
    );

    expect(screen.getByText('Student name is required.')).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Mina' } });

    expect(screen.queryByText('Student name is required.')).toBeNull();
  });

  it('keeps archived tab results when the active tab load resolves later', async () => {
    const user = userEvent.setup();
    let resolveActiveLoad: (value: {
      items: { id: string; student: string; archivedAt?: string }[];
      total: number;
      limit: number;
      offset: number;
      order: string;
    }) => void = () => {};
    apiMocks.listStudents
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveActiveLoad = resolve;
          }),
      )
      .mockResolvedValueOnce({
        items: [
          {
            id: 'student-archived-rivera',
            student: 'Archived Rivera',
            archivedAt: '2026-01-03T00:00:00.000Z',
          },
        ],
        total: 1,
        limit: 200,
        offset: 0,
        order: 'asc',
      });

    renderDirectory();

    await user.click(screen.getByRole('button', { name: /Archived/i }));
    expect(await screen.findByText('Archived Rivera')).toBeTruthy();

    resolveActiveLoad({
      items: [
        {
          id: 'student-active-rivera',
          student: 'Active Rivera',
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
      order: 'asc',
    });

    expect(await screen.findByText('Archived Rivera')).toBeTruthy();
    expect(screen.queryByText('Active Rivera')).toBeNull();
  });

  it.each(['active', 'archived'] as const)(
    'never reuses %s learners or actions after a failed status switch',
    async (initialStatus) => {
      const user = userEvent.setup();
      const loadedPage = {
        items: [
          {
            id: 'learner',
            student: 'Loaded Learner',
            archivedAt: initialStatus === 'archived' ? '2026-01-03' : null,
          },
        ],
        total: 1,
        limit: 200,
        offset: 0,
        order: 'asc',
      };
      if (initialStatus === 'archived') {
        apiMocks.listStudents.mockResolvedValueOnce({ ...loadedPage, items: [] });
      }
      apiMocks.listStudents
        .mockResolvedValueOnce(loadedPage)
        .mockRejectedValueOnce(new Error('Directory unavailable.'));
      renderDirectory();
      if (initialStatus === 'archived') {
        await screen.findByText(/No students yet/);
        await user.click(screen.getByRole('button', { name: 'Archived' }));
      }
      await screen.findByText('Loaded Learner');
      await user.click(
        screen.getByRole('button', { name: initialStatus === 'active' ? 'Archived' : 'Active' }),
      );
      await screen.findByText('Directory unavailable.');
      expect(screen.queryByText('Loaded Learner')).toBeNull();
      expect(screen.queryByRole('button', { name: /Restore student|Student actions/ })).toBeNull();
      expect(apiMocks.archiveStudentProfile).not.toHaveBeenCalled();
      expect(apiMocks.restoreStudentProfile).not.toHaveBeenCalled();
    },
  );

  it('submits creation from the focused name field and returns focus on cancel', async () => {
    const user = userEvent.setup();
    apiMocks.createStudentProfile.mockResolvedValue({ id: 'student-nadia', student: 'Nadia' });
    renderDirectory();
    await user.click(screen.getByRole('button', { name: 'Add student' }));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }));
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Student name is required.',
    );
    expect(screen.getByRole('textbox', { name: 'Name' }).getAttribute('aria-invalid')).toBe('true');
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Nadia{Enter}');
    await waitFor(() =>
      expect(apiMocks.createStudentProfile).toHaveBeenCalledWith({ student: 'Nadia' }),
    );
    await user.click(screen.getByRole('button', { name: 'Add student' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add student' }));
  });

  it('asks before dropping a typed new student and keeps the text when editing continues', async () => {
    const user = userEvent.setup();
    renderDirectory();
    await user.click(screen.getByRole('button', { name: 'Add student' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Nadia');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('group', { name: 'Unsaved new student' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    const name = screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' });
    expect(name.value).toBe('Nadia');
    expect(document.activeElement).toBe(name);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add student' }));
    expect(apiMocks.createStudentProfile).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Add student' }));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('');
  });

  describe('when the answer to adding a student is a refusal or never comes', () => {
    const failure = (status?: number) =>
      new Error('Request failed.', {
        cause: new AxiosError(
          'failed',
          undefined,
          undefined,
          {},
          status ? ({ status } as never) : undefined,
        ),
      });
    const roster = (...items: { id: string; student: string; archivedAt?: string }[]) => ({
      items,
      total: items.length,
    });
    async function submit(user: ReturnType<typeof userEvent.setup>) {
      render(
        <MemoryRouter>
          <StudentDirectoryPage />
          <Routes>
            <Route path="/" element={null} />
            <Route path="/students/:id/learning" element={<p>Learning</p>} />
          </Routes>
        </MemoryRouter>,
      );
      await user.click(screen.getByRole('button', { name: 'Add student' }));
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'nadia  petrova');
      await user.type(screen.getByRole('textbox', { name: 'Current Level' }), 'B1{Enter}');
    }

    it('opens the student when the lost answer turns out to have been stored', async () => {
      const user = userEvent.setup();
      apiMocks.createStudentProfile.mockRejectedValueOnce(failure());
      apiMocks.listStudents.mockResolvedValue(roster({ id: 'nadia', student: 'nadia petrova' }));
      apiMocks.getProfileContent.mockResolvedValue({
        structuredContent: {
          ...foundationalProfileFormToStructuredContent(INITIAL_CREATE_STUDENT_FORM),
          overallLevel: 'B1',
        },
      });
      await submit(user);
      expect(await screen.findByText('Learning')).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('keeps the entries and allows another try when nothing was stored', async () => {
      const user = userEvent.setup();
      apiMocks.createStudentProfile
        .mockRejectedValueOnce(failure(502))
        .mockResolvedValue({ id: 'nadia', student: 'nadia petrova' });
      await submit(user);
      expect((await screen.findByRole('alert')).textContent).toMatch(/couldn’t confirm/);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Current Level' }).value).toBe(
        'B1',
      );
      await user.keyboard('{Enter}');
      expect(await screen.findByText('Learning')).toBeTruthy();
    });

    it('offers the archived student who has the name, and asks before dropping new notes', async () => {
      const user = userEvent.setup();
      apiMocks.createStudentProfile.mockRejectedValue(failure(409));
      apiMocks.listStudents.mockResolvedValue(
        roster({ id: 'nadia', student: 'Nadia Petrova', archivedAt: '2026-01-03' }),
      );
      apiMocks.restoreStudentProfile.mockResolvedValue({ id: 'nadia', student: 'Nadia Petrova' });
      await submit(user);
      await user.click(await screen.findByRole('button', { name: 'Restore Nadia Petrova' }));
      expect(apiMocks.restoreStudentProfile).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Discard changes' }));
      expect(await screen.findByText('Learning')).toBeTruthy();
      expect(apiMocks.restoreStudentProfile).toHaveBeenCalledExactlyOnceWith('nadia');
    });
  });

  it('opens billing after creating a name-only student', async () => {
    const user = userEvent.setup();
    apiMocks.createStudentProfile.mockResolvedValue({ id: 'student-sam', student: 'Sam' });
    render(
      <MemoryRouter>
        <StudentDirectoryPage />
        <Routes>
          <Route path="/" element={null} />
          <Route path="/students/student-sam/billing" element={<p>Billing for Sam</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: 'Add student' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Sam');
    await user.click(screen.getByRole('button', { name: 'Add and open billing' }));
    expect(await screen.findByText('Billing for Sam')).toBeTruthy();
    expect(apiMocks.createStudentProfile).toHaveBeenCalledExactlyOnceWith({ student: 'Sam' });
    // The directory stays mounted beside the new student, so it must load them.
    expect(apiMocks.listStudents).toHaveBeenCalledTimes(2);
  });

  it('searches names, reaches later pages, and distinguishes no matches from an empty roster', async () => {
    const user = userEvent.setup();
    apiMocks.listStudents
      .mockResolvedValueOnce({
        items: [{ id: 'alex', student: 'Alex Rivera' }],
        total: 201,
        limit: 200,
        offset: 0,
        order: 'asc',
      })
      .mockResolvedValueOnce({
        items: [{ id: 'zoe', student: 'Zoe' }],
        total: 201,
        limit: 200,
        offset: 200,
        order: 'asc',
      })
      .mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0, order: 'asc' });
    renderDirectory();
    await screen.findByText('Alex Rivera');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Zoe');
    expect(apiMocks.listStudents).toHaveBeenLastCalledWith({
      limit: 200,
      offset: 200,
      order: 'asc',
      status: 'active',
    });
    await user.type(screen.getByRole('searchbox', { name: 'Search students' }), 'Missing');
    expect(await screen.findByText(/No students match/)).toBeTruthy();
    expect(screen.queryByText(/No students yet/)).toBeNull();
    expect(apiMocks.listStudents).toHaveBeenLastCalledWith({
      q: 'Missing',
      limit: 200,
      offset: 0,
      order: 'asc',
      status: 'active',
    });
    expect(screen.getByRole('button', { name: 'Active' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('returns to an existing page when the final page becomes empty', async () => {
    const user = userEvent.setup();
    const firstPage = {
      items: [{ id: 'alex', student: 'Alex' }],
      total: 201,
      limit: 200,
      offset: 0,
      order: 'asc',
    };
    apiMocks.listStudents
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce({ ...firstPage, items: [], total: 200, offset: 200 })
      .mockResolvedValueOnce({ ...firstPage, total: 200 });
    renderDirectory();
    await screen.findByText('Alex');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(apiMocks.listStudents).toHaveBeenCalledTimes(3));
    await screen.findByText('Alex');
    expect(apiMocks.listStudents).toHaveBeenLastCalledWith({
      limit: 200,
      offset: 0,
      order: 'asc',
      status: 'active',
    });
    expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();
  });

  it('refreshes the current directory after an action finishes across a status switch', async () => {
    const user = userEvent.setup();
    let finishRestore!: () => void;
    apiMocks.restoreStudentProfile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRestore = resolve;
        }),
    );
    apiMocks.listStudents
      .mockResolvedValueOnce({ items: [], total: 0 })
      .mockResolvedValueOnce({
        items: [{ id: 'archived', student: 'Archived Learner', archivedAt: '2026-01-03' }],
        total: 1,
      })
      .mockResolvedValue({ items: [{ id: 'active', student: 'Active Learner' }], total: 1 });
    renderDirectory();
    await screen.findByText(/No students yet/);
    await user.click(screen.getByRole('button', { name: 'Archived' }));
    await screen.findByText('Archived Learner');
    await user.click(screen.getByRole('button', { name: 'Restore student' }));
    await user.click(screen.getByRole('button', { name: 'Active' }));
    await screen.findByText('Active Learner');
    finishRestore();
    await waitFor(() => expect(apiMocks.listStudents).toHaveBeenCalledTimes(4));
    expect(apiMocks.listStudents).toHaveBeenLastCalledWith({
      limit: 200,
      offset: 0,
      order: 'asc',
      status: 'active',
    });
  });
});
