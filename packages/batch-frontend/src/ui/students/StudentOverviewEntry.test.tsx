import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StudioV2Provider } from '../studio-v2/StudioV2Context';
import { StudentAreaShell } from './StudentAreaShell';
import { StudentOverviewPage } from './StudentOverviewPage';

const api = vi.hoisted(() => ({
  getStudentProfile: vi.fn(),
  getProfileContent: vi.fn(),
  getStudentOverviewSurface: vi.fn(),
  listUserJobs: vi.fn(),
}));
vi.mock('../../utils/api', () => api);
const workspace = vi.hoisted(() => ({ reconcileTimezone: async () => undefined }));
vi.mock('../../context/WorkspaceTimezoneContext', () => ({
  useWorkspaceTimezone: () => 'UTC',
  useWorkspaceSettings: () => workspace,
}));

const student = { id: 'student-alex', student: 'Alex' };
const surface = {
  profile: {
    studentId: student.id,
    updatedAt: '2026-04-23T10:30:00.000Z',
    structuredContent: {
      primaryGoals: ['Private learner goal'],
      communicationContexts: [],
      interestsAndUsefulThemes: [],
      stableStrengths: [],
      persistentChallenges: [],
    },
  },
  revisions: { items: [] },
  memory: null,
  pendingCandidates: { items: [] },
  recentTimeline: { items: [] },
  scheduleBilling: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function enterOverview() {
  const router = createMemoryRouter(
    [
      {
        path: '/students/:studentId',
        element: (
          <StudioV2Provider enabled={false}>
            <StudentAreaShell />
          </StudioV2Provider>
        ),
        children: [
          { path: 'overview', element: <StudentOverviewPage /> },
          { path: 'history', element: <p>History tab</p> },
        ],
      },
    ],
    { initialEntries: [`/students/${student.id}/overview`] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  api.listUserJobs.mockResolvedValue({ jobs: [] });
});

describe('entering a student Overview', () => {
  it('reads the student and overview together, once, and shows the body after both succeed', async () => {
    const identity = deferred<typeof student>();
    const overview = deferred<typeof surface>();
    api.getStudentProfile.mockReturnValue(identity.promise);
    api.getStudentOverviewSurface.mockReturnValue(overview.promise);
    const router = enterOverview();

    expect(api.getStudentProfile).toHaveBeenCalledTimes(1);
    expect(api.getStudentOverviewSurface).toHaveBeenCalledTimes(1);

    await act(async () => overview.resolve(surface));
    expect(screen.queryByText('Private learner goal')).toBeNull();

    await act(async () => identity.resolve(student));
    expect(screen.getAllByText('Private learner goal').length).toBeGreaterThan(0);
    expect(api.getStudentOverviewSurface).toHaveBeenCalledTimes(1);

    await act(() => router.navigate(`/students/${student.id}/history`));
    await act(() => router.navigate(`/students/${student.id}/overview`));
    expect(api.getStudentProfile).toHaveBeenCalledTimes(1);
    expect(api.getStudentOverviewSurface).toHaveBeenCalledTimes(2);
  });

  it('keeps an already received overview hidden when the student is refused, and retries both', async () => {
    const identity = deferred<typeof student>();
    api.getStudentProfile.mockReturnValueOnce(identity.promise).mockResolvedValue(student);
    api.getStudentOverviewSurface.mockResolvedValue(surface);
    enterOverview();

    await act(async () => identity.reject(new Error('Authentication required.')));
    expect(screen.queryByText('Private learner goal')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Retry student' }));
    expect((await screen.findAllByText('Private learner goal')).length).toBeGreaterThan(0);
    expect(api.getStudentProfile).toHaveBeenCalledTimes(2);
    expect(api.getStudentOverviewSurface).toHaveBeenCalledTimes(2);
  });
});
