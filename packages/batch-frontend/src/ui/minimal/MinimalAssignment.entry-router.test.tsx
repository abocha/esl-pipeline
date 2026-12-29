import { act, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../App';
import {
  testApi as api,
  createMinimalUser,
  makeStudentLesson,
  setupMinimalAssignmentTest,
} from './MinimalAssignment.test-harness';

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'tutor', email: 'tutor@example.test', role: 'user', isActive: true },
    isAuthenticated: true,
    isLoading: false,
    logout: async () => undefined,
  }),
}));
vi.mock('../../context/WorkspaceTimezoneContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../context/WorkspaceTimezoneContext')>()),
  WorkspaceTimezoneProvider: ({ children }: { children: ReactNode }) => children,
  useWorkspaceTimezone: () => 'UTC',
}));

const linked = '/?studentId=student-alex&lessonId=lesson-2';
const lesson = makeStudentLesson({
  id: 'lesson-2',
  title: 'Second conversation',
  status: 'scheduled',
  plannedCharge: false,
  consumesCredit: false,
  startsAt: '2020-01-02T15:00:00Z',
});

let router: ReturnType<typeof createBrowserRouter>;
let unmount: () => void;

function load() {
  router = createBrowserRouter([{ path: '*', element: <App /> }]);
  ({ unmount } = render(<RouterProvider router={router} />));
}

function close() {
  unmount();
  router.dispose();
}

/** A new document: component state is gone, only the URL and server state remain. */
function reload() {
  close();
  load();
}

const go = (to: string | number) =>
  act(async () => {
    await (typeof to === 'number' ? router.navigate(to) : router.navigate(to));
  });

const chooseSource = /^Use an existing transcript/;

describe('V2 assignment entry in the browser router', () => {
  beforeEach(() => {
    setupMinimalAssignmentTest();
    vi.stubEnv('VITE_CALM_STUDIO_V2', 'true');
    vi.mocked(api.getStudentLesson).mockResolvedValue(lesson);
  });
  afterEach(() => {
    close();
    vi.unstubAllEnvs();
  });

  it.each([
    ['lesson', linked, chooseSource],
    ['student', '/?studentId=student-alex', 'Continue'],
  ])('reopens the saved session after a refresh from a %s link', async (_, path, start) => {
    history.replaceState(null, '', path);
    load();
    const user = createMinimalUser();
    await user.click(await screen.findByRole('button', { name: start }));
    await waitFor(() => expect(location.search).toBe('?sessionId=session-1'));

    reload();
    await screen.findByText('Assignment for Alex');
    expect(screen.queryByText(/no longer available/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(1);
  });

  it('keeps Back and Forward between the entry choice and the saved session', async () => {
    history.replaceState(null, '', '/assignments/new');
    load();
    await screen.findByRole('button', { name: 'Start new assignment' });
    await go(linked);
    const user = createMinimalUser();
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await waitFor(() => expect(location.search).toBe('?sessionId=session-1'));
    expect(history.state).toMatchObject({ idx: 1 });

    await go(-1);
    await screen.findByRole('button', { name: 'Start new assignment' });
    await go(1);
    await screen.findByText('Assignment for Alex');
    expect(location.search).toBe('?sessionId=session-1');
    expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(1);
  });

  it('asks before leaving an unsettled start and then drops the lesson', async () => {
    history.replaceState(null, '', '/assignments/new');
    load();
    await screen.findByRole('button', { name: 'Start new assignment' });
    await go(linked);
    vi.mocked(api.confirmStudentAssignmentSession).mockRejectedValueOnce(
      new Error('Lost response'),
    );
    const user = createMinimalUser();
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await screen.findByText(/Could not confirm that the assignment was saved/);

    const prompt = vi.mocked(globalThis.confirm).mockReturnValue(false);
    const chooseBella = async () => {
      await user.click(screen.getByRole('button', { name: 'Change student' }));
      await user.selectOptions(
        screen.getByRole('combobox', { name: 'Choose learner' }),
        'student-bella',
      );
    };
    // Looking at the student keeps the lesson. Only choosing someone else lets go of it.
    await user.click(screen.getByRole('button', { name: 'Student' }));
    expect(screen.getByRole('heading', { name: 'Alex' })).toBeTruthy();
    expect(prompt).not.toHaveBeenCalled();
    await chooseBella();
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    expect(prompt).toHaveBeenLastCalledWith(expect.stringContaining('may already be saved'));
    expect(screen.getByRole('heading', { name: 'Alex' })).toBeTruthy();
    await go(-1);
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(location.search).toContain('lessonId=lesson-2'));
    expect(screen.getByText(new RegExp(lesson.title!))).toBeTruthy();

    prompt.mockReturnValue(true);
    await chooseBella();
    await screen.findByRole('heading', { name: 'Bella' });
    expect(location.pathname + location.search).toBe('/?studentId=student-bella');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(api.confirmStudentAssignmentSession).toHaveBeenCalledTimes(2));
    const [first, second] = vi.mocked(api.confirmStudentAssignmentSession).mock.calls;
    expect(second![0].lessonId).toBeNull();
    expect(second![0].requestId).not.toBe(first![0].requestId);
  });

  it('does not rewrite the next page when a start settles after the tutor left', async () => {
    history.replaceState(null, '', linked);
    load();
    let settle!: () => void;
    const save = vi.mocked(api.confirmStudentAssignmentSession).getMockImplementation()!;
    vi.mocked(api.confirmStudentAssignmentSession).mockImplementationOnce(async (request) => {
      await new Promise<void>((resolve) => {
        settle = resolve;
      });
      return save(request);
    });
    const user = createMinimalUser();
    await user.click(await screen.findByRole('button', { name: chooseSource }));
    await screen.findByText('Saving…');
    await go('/assignments/new');
    await screen.findByRole('button', { name: 'Start new assignment' });
    expect(globalThis.confirm).toHaveBeenCalledTimes(1);
    await act(async () => settle());
    expect(location.pathname + location.search).toBe('/assignments/new');
  });
});
