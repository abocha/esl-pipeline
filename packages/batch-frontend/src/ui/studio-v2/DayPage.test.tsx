import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createFrontendSandboxApiAdapter } from '../../dev/frontend-sandbox-api';
import { fetchStudentOptions, getStudentLesson, listAssignmentSessions } from '../../utils/api';
import DayPage from './DayPage';

vi.mock('../../utils/api', () => ({
  fetchStudentOptions: vi.fn(),
  getStudentLesson: vi.fn(),
  listAssignmentSessions: vi.fn(),
}));
vi.mock('../business/BusinessSchedulePage', () => ({
  BusinessSchedulePage: () => <h2>Real agenda controller</h2>,
}));
vi.mock('../../context/WorkspaceTimezoneContext', () => ({
  useWorkspaceTimezone: () => 'Asia/Bangkok',
}));

describe('Your day entry points', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchStudentOptions).mockResolvedValue({
      students: [{ id: 'student/alex', name: 'Alex' }],
    });
    vi.mocked(listAssignmentSessions).mockResolvedValue({ sessions: [], total: 0, limit: 4 });
  });
  function mount() {
    render(
      <MemoryRouter>
        <DayPage />
      </MemoryRouter>,
    );
  }

  it('offers older work on demand and resumes the latest draft before lesson details arrive', async () => {
    const sandbox = axios.create({
      adapter: createFrontendSandboxApiAdapter({ scenario: 'lesson-workflow' }),
    });
    const { data } = await sandbox.get<Awaited<ReturnType<typeof listAssignmentSessions>>>(
      '/api/user/assignment-sessions',
    );
    const latest = { ...data.sessions[0]!, lessonId: 'linked', id: 'latest' };
    const older = { ...latest, id: 'older', updatedAt: '2020-01-01T00:00:00Z' };
    vi.mocked(listAssignmentSessions).mockResolvedValue({
      sessions: [older, latest],
      total: 2,
      limit: 4,
    });
    vi.mocked(getStudentLesson).mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    const router = createMemoryRouter(
      [
        { path: '/day', element: <DayPage /> },
        { path: '/', element: <div /> },
      ],
      { initialEntries: ['/day'] },
    );
    const { container } = render(<RouterProvider router={router} />);
    await waitFor(() => expect(getStudentLesson).toHaveBeenCalledTimes(2));
    const resume = container.querySelector('a[href="/?sessionId=latest"]')!;
    const agenda = screen.getByRole('heading', { name: 'Real agenda controller' });
    expect(resume.compareDocumentPosition(agenda) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const disclosure = container.querySelector('details')!;
    expect(disclosure.open).toBe(false);
    await user.click(disclosure.querySelector('summary')!);
    expect(disclosure.open).toBe(true);
    expect(disclosure.querySelector('a')?.getAttribute('href')).toBe('/?sessionId=older');
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(resume);
    await user.keyboard('{Enter}');
    expect(router.state.location.search).toBe('?sessionId=latest');
  });

  it('keeps the agenda usable when assignment retrieval fails and retries independently', async () => {
    vi.mocked(listAssignmentSessions).mockRejectedValueOnce(new Error('Unavailable'));
    const user = userEvent.setup();
    mount();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Real agenda controller' })).toBeTruthy();
    expect(screen.queryByText('No unfinished assignments.')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(await screen.findByText('No unfinished assignments.')).toBeTruthy();
  });
});
