// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthContextType } from '../context/AuthContext';
import { App } from './App';

vi.mock('../utils/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/api')>()),
  getBusinessSettings: vi
    .fn()
    .mockResolvedValue({ workspaceId: 'workspace-1', timezone: 'Asia/Ho_Chi_Minh' }),
}));

const useAuthMock = vi.hoisted(() => vi.fn());
const sandboxModeMock = vi.hoisted(() => vi.fn(() => false));
const UI_WAIT_TIMEOUT_MS = 10_000;

vi.mock('../context/AuthContext', () => ({
  useAuth: useAuthMock,
}));

vi.mock('../dev/frontend-sandbox', () => ({
  isFrontendSandboxEnabled: sandboxModeMock,
  readFrontendSandboxScenario: () => 'default',
}));

vi.mock('./minimal/MinimalAssignment', () => ({
  MinimalAssignment: () => <div>Minimal assignment content</div>,
}));

vi.mock('./studio-v2/AssignmentListPage', () => ({
  default: () => <div>Assignment list content</div>,
}));

vi.mock('./studio-v2/DayPage', () => ({
  default: () => <div>Your day content</div>,
}));

vi.mock('./students/StudentDirectoryPage', () => ({
  StudentDirectoryPage: () => <div>Student directory content</div>,
}));

vi.mock('./students/StudentAreaShell', () => ({
  StudentAreaShell: () => (
    <div>
      Student area shell
      <Outlet />
    </div>
  ),
}));

vi.mock('./students/StudentOverviewPage', () => ({
  StudentOverviewPage: () => <div>Student overview content</div>,
}));

vi.mock('./students/StudentLearningPage', () => ({
  StudentLearningPage: () => <div>Student learning content</div>,
}));

vi.mock('./students/StudentHistoryPage', () => ({
  StudentHistoryPage: () => <div>Student history content</div>,
}));

vi.mock('./students/StudentScheduleBillingPage', () => ({
  StudentScheduleBillingPage: () => {
    const { search, hash } = useLocation();
    return (
      <div>
        Student schedule content{search}
        {hash}
      </div>
    );
  },
  StudentScheduleBillingLayout: () => (
    <div>
      Student schedule billing layout
      <Outlet />
    </div>
  ),
}));

vi.mock('./business/BusinessShell', () => ({
  BusinessShell: () => (
    <div>
      Business shell
      <Outlet />
    </div>
  ),
}));

vi.mock('./business/BusinessSchedulePage', () => ({
  BusinessSchedulePage: () => <div>Business schedule content</div>,
}));

vi.mock('./business/BusinessStatsPage', () => ({
  BusinessStatsPage: () => <div>Business stats content</div>,
}));

vi.mock('./business/BusinessOverviewPage', () => ({
  BusinessOverviewPage: () => <div>Business overview content</div>,
}));

vi.mock('./calendar/CalendarSettingsPage', () => ({
  CalendarSettingsPage: () => <div>Calendar settings content</div>,
}));

vi.mock('./business/BusinessSettingsPage', () => ({
  BusinessSettingsPage: () => <div>Business settings content</div>,
}));

vi.mock('./prompts/PromptTemplatesPage', () => ({
  PromptTemplatesPage: () => <div>Prompt templates content</div>,
}));

function createAuthState(overrides: Partial<AuthContextType> = {}): AuthContextType {
  return {
    user: null,
    isAuthenticated: false,
    isLoading: false,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
    setUserFromProfile: vi.fn(),
    ...overrides,
  };
}

function renderApp(initialEntries: string[] = ['/']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <App />
    </MemoryRouter>,
  );
}

describe('App', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('VITE_CALM_STUDIO_V2', 'false');
    sandboxModeMock.mockReturnValue(false);
    window.history.replaceState(null, '', '/');
  });

  it.each([
    ['/', 'Assignment list content'],
    ['/assignments/new', 'Minimal assignment content'],
    ['/?sessionId=session-1', 'Minimal assignment content'],
    ['/?jobId=job-1', 'Minimal assignment content'],
    ['/?studentId=student-1&lessonId=lesson-1', 'Minimal assignment content'],
    ['/day', 'Your day content'],
    ['/students/student-1/schedule', 'Student schedule billing layout'],
    ['/students/student-1/billing', 'Student schedule billing layout'],
    ['/students/student-1/schedule-billing', 'Student schedule billing layout'],
    ['/business', 'Business overview content'],
    ['/business/stats', 'Business overview content'],
    ['/business/schedule', 'Your day content'],
    ['/business/calendar', 'Calendar settings content'],
    ['/calendar/connection-result', 'Calendar settings content'],
  ])('opens v2 %s with the existing authentication gate', async (route, content) => {
    vi.stubEnv('VITE_CALM_STUDIO_V2', 'true');
    useAuthMock.mockReturnValue(
      createAuthState({
        user: { id: 'user-1', email: 'teacher@example.com', role: 'user', isActive: true },
        isAuthenticated: true,
      }),
    );
    renderApp([route]);
    expect(await screen.findByText(content)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Your day' }).getAttribute('href')).toBe('/day');
  });

  it.each(['billing', 'schedule'])(
    'keeps the v2 %s bookmark working with v1 selected',
    async (tab) => {
      useAuthMock.mockReturnValue(
        createAuthState({
          user: { id: 'user-1', email: 'teacher@example.com', role: 'user', isActive: true },
          isAuthenticated: true,
        }),
      );
      renderApp([`/students/student-1/${tab}?focus=1#teaching-calendar`]);
      expect(
        await screen.findByText('Student schedule content?focus=1#teaching-calendar'),
      ).toBeTruthy();
    },
  );

  it('keeps v2 behind sign in', async () => {
    vi.stubEnv('VITE_CALM_STUDIO_V2', 'true');
    useAuthMock.mockReturnValue(createAuthState());
    renderApp(['/day']);
    expect(await screen.findByRole('heading', { name: /Tutor sign in/i })).toBeTruthy();
    expect(screen.queryByText('Your day content')).toBeNull();
  });

  it('shows the loading panel while session restore is in progress', () => {
    useAuthMock.mockReturnValue(createAuthState({ isLoading: true }));

    renderApp();

    expect(screen.getByText(/Restoring your session/i)).toBeTruthy();
  });

  it('retries a failed sign-in from the deep link without exposing the workspace', async () => {
    const user = userEvent.setup();
    const login = vi.fn().mockRejectedValueOnce(new Error('Invalid credentials'));
    useAuthMock.mockReturnValue(createAuthState({ login }));
    renderApp(['/day']);
    await user.type(await screen.findByLabelText('Email'), 'tutor@example.test');
    await user.tab();
    await user.keyboard('first attempt{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('Invalid credentials');
    expect(screen.queryByText('Your day content')).toBeNull();
    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'second attempt{Enter}');
    expect(login).toHaveBeenLastCalledWith('tutor@example.test', 'second attempt');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('opens registration when an invite token is present in the URL fragment', async () => {
    window.history.replaceState(null, '', '/#invite=invite-token');
    useAuthMock.mockReturnValue(createAuthState());

    renderApp();

    expect(await screen.findByRole('heading', { name: /Create account/i })).toBeTruthy();
  });

  it('explains the pending access request for an OAuth continuation', async () => {
    window.history.replaceState(
      null,
      '',
      '/?oauth_continue=%2Fapi%2Foauth%2Finteraction%2Fuid_123',
    );
    useAuthMock.mockReturnValue(createAuthState());

    renderApp();

    expect(await screen.findByText(/review the access request/i)).toBeTruthy();
  });

  it('ignores an OAuth continuation outside the fixed interaction path', async () => {
    window.history.replaceState(null, '', '/?oauth_continue=https%3A%2F%2Fexample.test%2F');
    useAuthMock.mockReturnValue(createAuthState());

    renderApp();

    await screen.findByLabelText('Email');
    expect(screen.queryByText(/review the access request/i)).toBeNull();
  });

  it('clears credentials when the invitation changes or is removed', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/#invite=one');
    useAuthMock.mockReturnValue(createAuthState());
    renderApp();
    await user.type(await screen.findByLabelText('Email'), 'tutor@example.test');
    await user.type(screen.getByLabelText('Password'), 'first invite');
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    window.history.replaceState(null, '', '/#invite=two');
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.queryByDisplayValue('tutor@example.test')).toBeNull();
    expect(screen.queryByDisplayValue('first invite')).toBeNull();
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    window.history.replaceState(null, '', '/');
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.queryByLabelText('Confirm password')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('keeps keyboard focus inside an invitation opened over a signed-in workspace', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/#invite=one');
    useAuthMock.mockReturnValue(
      createAuthState({
        user: { id: 'user-1', email: 'teacher@example.com', role: 'user', isActive: true },
        isAuthenticated: true,
      }),
    );
    renderApp(['/day']);
    const dialog = await screen.findByRole(
      'dialog',
      { name: 'Create account' },
      { timeout: UI_WAIT_TIMEOUT_MS },
    );
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByLabelText('Email')).toBe(document.activeElement);
    for (let index = 0; index < 10; index++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.classList.contains('dialog-open')).toBe(false);
  });

  it('renders the authenticated shell and assignment route', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp();

    expect(
      (await screen.findByRole('link', { name: /Skip to main content/i })).getAttribute('href'),
    ).toBe('#main-content');
    expect(screen.getByRole('link', { name: /Assignments/i })).toBeTruthy();
    expect(screen.getByText('teacher@example.com')).toBeTruthy();
    expect(await screen.findByText('Minimal assignment content')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Business/i })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Prompts/i })).toBeNull();
    expect(document.querySelector('style')?.textContent ?? '').not.toContain('.app-shell::before');

    await user.click(await screen.findByRole('link', { name: /Skip to main content/i }));

    expect(document.activeElement).toBe(document.getElementById('main-content'));
  });

  it('marks authenticated screens when the dev sandbox is active', async () => {
    sandboxModeMock.mockReturnValue(true);
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'sandbox-tutor',
          email: 'sandbox.tutor@example.test',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp();

    expect(await screen.findByText('Minimal assignment content')).toBeTruthy();
    expect(screen.getByLabelText(/Frontend sandbox mode/i).textContent).toContain('Mock data');
  });

  it('navigates to the student directory route from shell navigation', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp();

    await user.click(await screen.findByRole('link', { name: /Students/i }));

    expect(await screen.findByText('Student directory content')).toBeTruthy();
  });

  it('renders the prompt templates route for an admin', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'admin',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp();

    await user.click(await screen.findByRole('link', { name: /Prompts/i }));

    expect(await screen.findByText('Prompt templates content')).toBeTruthy();
  });

  it.each([
    { role: 'user', route: '/admins' },
    { role: 'viewer', route: '/admins' },
    { role: 'user', route: '/admin/prompts' },
    { role: 'viewer', route: '/admin/prompts' },
    { role: 'user', route: '/prompts' },
    { role: 'viewer', route: '/prompts' },
  ] as const)('redirects $role away from $route', async ({ role, route }) => {
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role,
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp([route]);

    expect(await screen.findByText('Minimal assignment content')).toBeTruthy();
    expect(screen.queryByText('Prompt templates content')).toBeNull();
  });

  it('redirects /business to the business schedule route', async () => {
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp(['/business']);

    expect(await screen.findByText('Business schedule content')).toBeTruthy();
  });

  it('renders the business stats route', async () => {
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp(['/business/stats']);

    expect(await screen.findByText('Business stats content')).toBeTruthy();
  });

  it('redirects /students/:studentId to the overview page', async () => {
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp(['/students/student-1']);

    expect(await screen.findByText('Student overview content')).toBeTruthy();
  });

  it('renders the dedicated learning route', async () => {
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
      }),
    );

    renderApp(['/students/student-1/learning']);

    expect(await screen.findByText('Student learning content')).toBeTruthy();
  });

  it('keeps a failed logout visible and clears the error on retry', async () => {
    const user = userEvent.setup();
    const logout = vi
      .fn()
      .mockRejectedValueOnce(new Error('Session service unavailable'))
      .mockResolvedValue(undefined);
    useAuthMock.mockReturnValue(
      createAuthState({
        user: { id: 'user-1', email: 'teacher@example.com', role: 'user', isActive: true },
        isAuthenticated: true,
        logout,
      }),
    );
    renderApp();
    await screen.findByText('Minimal assignment content');
    await user.click(screen.getByRole('button', { name: /Logout/i }));
    expect((await screen.findByRole('alert')).textContent).toBe('Session service unavailable');
    await screen.findByText('Minimal assignment content');
    await user.click(screen.getByRole('button', { name: /Logout/i }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(logout).toHaveBeenCalledTimes(2);
  });

  it('logs out when requested', async () => {
    const user = userEvent.setup();
    const logout = vi.fn(async () => {});
    useAuthMock.mockReturnValue(
      createAuthState({
        user: {
          id: 'user-1',
          email: 'teacher@example.com',
          role: 'user',
          isActive: true,
        },
        isAuthenticated: true,
        logout,
      }),
    );

    renderApp();

    await screen.findByText('Minimal assignment content');

    await user.click(screen.getByRole('button', { name: /Logout/i }));

    await waitFor(() => {
      expect(logout).toHaveBeenCalledTimes(1);
    });
  });
});
