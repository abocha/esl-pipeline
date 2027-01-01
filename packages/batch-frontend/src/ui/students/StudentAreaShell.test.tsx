import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider, useOutletContext } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StudioV2Provider } from '../studio-v2/StudioV2Context';
import { StudentAreaShell } from './StudentAreaShell';

const apiMocks = vi.hoisted(() => ({
  getStudentProfile: vi.fn(),
  saveStudentSettings: vi.fn(),
  getProfileContent: vi.fn(),
}));

vi.mock('../../utils/api', () => apiMocks);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

export function StudentShellProbe() {
  const context = useOutletContext<{
    student: { id: string } | null;
    studentId: string;
  }>();

  return (
    <div>
      <span data-testid="student-shell-student-id">{context.studentId}</span>
      <span data-testid="student-shell-record-id">{context.student?.id ?? 'none'}</span>
      <Outlet />
    </div>
  );
}

function renderStudentAreaShell(initialPath: string, studioV2 = false) {
  const router = createMemoryRouter(
    [
      {
        path: '/students/:studentId',
        element: (
          <StudioV2Provider enabled={studioV2}>
            <StudentAreaShell />
          </StudioV2Provider>
        ),
        children: [
          {
            path: 'overview',
            element: <StudentShellProbe />,
          },
          {
            path: 'history',
            element: <StudentShellProbe />,
          },
        ],
      },
    ],
    {
      initialEntries: [initialPath],
    },
  );

  const result = render(<RouterProvider router={router} />);
  return { router, ...result };
}

describe('StudentAreaShell', () => {
  it('edits only the selected identity, keeps failed input and preserves the current history link', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentProfile.mockResolvedValue({
      id: 'student-alex',
      student: 'Alex',
      email: 'alex@example.test',
    });
    apiMocks.saveStudentSettings
      .mockRejectedValueOnce(new Error('Name taken'))
      .mockResolvedValueOnce(undefined);
    const { router } = renderStudentAreaShell('/students/student-alex/history');
    await user.click(await screen.findByRole('button', { name: 'Actions for Alex' }));
    await user.click(screen.getByRole('menuitem', { name: 'Student settings' }));
    const display = screen.getByLabelText('Display name');
    await user.clear(display);
    await user.type(display, 'Alexander');
    await user.type(screen.getByLabelText(/Search aliases/), 'Саша{Enter}Sasha');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Name taken');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(apiMocks.saveStudentSettings).toHaveBeenLastCalledWith('student-alex', {
      displayName: 'Alexander',
      aliases: ['Саша', 'Sasha'],
      expected: { displayName: 'Alex', aliases: [] },
    });
    expect(await screen.findByRole('heading', { name: 'Alexander' })).toBeTruthy();
    expect(router.state.location.pathname).toBe('/students/student-alex/history');
  });

  it('keeps stale input until explicit reload and saves against the new snapshot', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentProfile
      .mockResolvedValueOnce({ id: 'student-alex', student: 'Alex' })
      .mockResolvedValueOnce({
        id: 'student-alex',
        student: 'Alex',
        displayName: 'Александр',
        aliases: ['Саша'],
      });
    apiMocks.saveStudentSettings.mockResolvedValueOnce('stale').mockResolvedValueOnce('saved');
    renderStudentAreaShell('/students/student-alex/history');
    await user.click(await screen.findByRole('button', { name: 'Actions for Alex' }));
    await user.click(screen.getByRole('menuitem', { name: 'Student settings' }));
    const input = screen.getByLabelText(/Search aliases/) as HTMLTextAreaElement;
    await user.type(input, 'Sasha');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const reload = await screen.findByRole('button', { name: 'Discard edits and reload' });
    expect(input.value).toBe('Sasha');
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    await user.click(reload);
    await waitFor(() => expect(input.value).toBe('Саша'));
    expect(screen.getByRole('heading', { name: 'Александр' })).toBeTruthy();
    await user.type(input, '{Enter}Sasha');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(apiMocks.saveStudentSettings).toHaveBeenLastCalledWith('student-alex', {
      displayName: 'Александр',
      aliases: ['Саша', 'Sasha'],
      expected: { displayName: 'Александр', aliases: ['Саша'] },
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('separates Schedule and Billing in v2 while preserving directory filters', async () => {
    apiMocks.getStudentProfile.mockResolvedValue({ id: 'student-alex', student: 'Alex' });
    apiMocks.getProfileContent.mockResolvedValue({
      studentId: 'student-alex',
      activeRevisionId: 'revision-1',
      currentRevisionId: 'revision-1',
      structuredContent: { overallLevel: 'B1' },
    });
    renderStudentAreaShell('/students/student-alex/overview?q=alex&focus=1', true);
    await screen.findByRole('heading', { name: 'Alex' });
    expect(screen.getByRole('link', { name: 'Schedule' }).getAttribute('href')).toBe(
      '/students/student-alex/schedule?q=alex&focus=1',
    );
    expect(screen.getByRole('link', { name: 'Billing' }).getAttribute('href')).toBe(
      '/students/student-alex/billing?q=alex&focus=1',
    );
    expect(screen.getByRole('link', { name: 'Materials' }).getAttribute('href')).toBe(
      '/students/student-alex/materials?q=alex&focus=1',
    );
    expect(screen.queryByRole('link', { name: 'Schedule & Billing' })).toBeNull();
  });

  it('renders the distilled shared student masthead and density wrapper', async () => {
    apiMocks.getStudentProfile.mockResolvedValue({
      id: 'student-alex-rivera',
      student: 'Alex Rivera',
    });

    renderStudentAreaShell('/students/student-alex-rivera/history');

    expect(
      (await screen.findByRole('link', { name: 'Back to students' })).getAttribute('href'),
    ).toBe('/students?section=history');
    expect(await screen.findByRole('heading', { name: 'Alex Rivera' })).toBeTruthy();
    expect(
      screen.queryByText(
        'A chronological teaching ledger for lessons, materials, and profile changes.',
      ),
    ).toBeNull();
    expect(screen.getByRole('link', { name: 'History' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('student-area-body').className).toContain(
      'student-area-body-reading',
    );
  });

  it('opens the student workspace before the optional level badge resolves', async () => {
    const level = createDeferred<{
      activeRevisionId: string;
      currentRevisionId: string;
      structuredContent: { overallLevel: string };
    }>();
    apiMocks.getStudentProfile.mockResolvedValue({ id: 'student-alex', student: 'Alex' });
    apiMocks.getProfileContent.mockReturnValue(level.promise);
    renderStudentAreaShell('/students/student-alex/history/', true);

    expect(await screen.findByRole('heading', { name: 'Alex' })).toBeTruthy();
    expect(screen.getByTestId('student-shell-record-id').textContent).toBe('student-alex');
    expect(screen.getByTestId('student-area-body').className).toContain(
      'student-area-body-reading',
    );
    expect(screen.queryByLabelText('Level B1')).toBeNull();

    await act(async () =>
      level.resolve({
        activeRevisionId: 'revision-1',
        currentRevisionId: 'revision-1',
        structuredContent: { overallLevel: 'B1' },
      }),
    );
    expect(screen.getByLabelText('Level B1')).toBeTruthy();
  });

  it('ignores stale student responses after route navigation', async () => {
    const studentA = createDeferred<{
      id: string;
      student: string;
    }>();
    const studentB = createDeferred<{
      id: string;
      student: string;
    }>();

    apiMocks.getStudentProfile.mockImplementation((studentId: string) => {
      if (studentId === 'student-a') return studentA.promise;
      if (studentId === 'student-b') return studentB.promise;
      throw new Error(`Unexpected studentId: ${studentId}`);
    });

    const { router } = renderStudentAreaShell('/students/student-a/overview');

    await act(async () => {
      await router.navigate('/students/student-b/overview');
    });

    await act(async () => {
      studentB.resolve({
        id: 'student-b',
        student: 'Bora',
      });
    });

    expect(await screen.findByRole('heading', { name: 'Bora' })).toBeTruthy();
    expect(screen.getByTestId('student-shell-student-id').textContent).toBe('student-b');
    expect(screen.getByTestId('student-shell-record-id').textContent).toBe('student-b');

    await act(async () => {
      studentA.resolve({
        id: 'student-a',
        student: 'Aiko',
      });
    });

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Bora' })).toBeTruthy();
      expect(screen.getByTestId('student-shell-student-id').textContent).toBe('student-b');
      expect(screen.getByTestId('student-shell-record-id').textContent).toBe('student-b');
    });
  });
});
