import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { useAuth } from '../context/AuthContext';
import { WorkspaceTimezoneProvider } from '../context/WorkspaceTimezoneContext';
import { isFrontendSandboxEnabled, readFrontendSandboxScenario } from '../dev/frontend-sandbox';
import type { AuthMode } from './auth/AuthDialog';
import { CalmStudioShell } from './shell/CalmStudioShell';
import { StudioV2Provider, useStudioV2 } from './studio-v2/StudioV2Context';
import {
  BusinessOverviewLoading,
  LoadingPlaceholder,
  PageLoading,
} from './system/LoadingPlaceholder';
import './AppShell.css';

const CalmStudioV2 = import.meta.env.DEV
  ? lazy(() => import('../dev/calm-studio-v2/CalmStudioV2'))
  : null;
const SimulatedHandout = import.meta.env.DEV ? lazy(() => import('../dev/SimulatedHandout')) : null;

const AssignmentListPage = lazy(() => import('./studio-v2/AssignmentListPage'));
const DayPage = lazy(() => import('./studio-v2/DayPage'));
const StudentMaterialsPage = lazy(() => import('./students/StudentMaterialsPage'));
const StudentScheduleBillingLayout = lazy(async () => {
  const module = await import('./students/StudentScheduleBillingPage');
  return { default: module.StudentScheduleBillingLayout };
});

const assignmentContextKeys = ['sessionId', 'jobId', 'studentId', 'lessonId'];

function hasAssignmentContext(search: string) {
  const params = new URLSearchParams(search);
  return assignmentContextKeys.some((key) => params.has(key));
}

function AssignmentEntryRoute() {
  const v2 = useStudioV2();
  const { pathname, search } = useLocation();
  if (v2 && pathname === '/' && !hasAssignmentContext(search)) return <AssignmentListPage />;
  // A deliberate route change can open a different lesson on the same pathname.
  const params = new URLSearchParams(search);
  const entryKey = v2
    ? JSON.stringify([
        pathname,
        ...assignmentContextKeys.map((key) => params.getAll(key)),
        params.get('intent'),
      ])
    : undefined;
  return <MinimalAssignment key={entryKey} />;
}

function StudentScheduleRedirect({ target }: { target: 'schedule' | 'schedule-billing' }) {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: `../${target}`, search, hash }} replace />;
}

const AuthDialog = lazy(async () => {
  const module = await import('./auth/AuthDialog');
  return { default: module.AuthDialog };
});

const MinimalAssignment = lazy(async () => {
  const module = await import('./minimal/MinimalAssignment');
  return { default: module.MinimalAssignment };
});

const StudentWorkspace = lazy(async () => {
  const module = await import('./students/StudentWorkspace');
  return { default: module.StudentWorkspace };
});

const StudentWorkspaceEmpty = lazy(async () => {
  const module = await import('./students/StudentWorkspace');
  return { default: module.StudentWorkspaceEmpty };
});

const StudentAreaShell = lazy(async () => {
  const module = await import('./students/StudentAreaShell');
  return { default: module.StudentAreaShell };
});

const StudentOverviewPage = lazy(async () => {
  const module = await import('./students/StudentOverviewPage');
  return { default: module.StudentOverviewPage };
});

const StudentLearningPage = lazy(async () => {
  const module = await import('./students/StudentLearningPage');
  return { default: module.StudentLearningPage };
});

const StudentHistoryPage = lazy(async () => {
  const module = await import('./students/StudentHistoryPage');
  return { default: module.StudentHistoryPage };
});

const StudentScheduleBillingPage = lazy(async () => {
  const module = await import('./students/StudentScheduleBillingPage');
  return { default: module.StudentScheduleBillingPage };
});

const BusinessShell = lazy(async () => {
  const module = await import('./business/BusinessShell');
  return { default: module.BusinessShell };
});

const BusinessSchedulePage = lazy(async () => {
  const module = await import('./business/BusinessSchedulePage');
  return { default: module.BusinessSchedulePage };
});

const BusinessStatsPage = lazy(async () => {
  const module = await import('./business/BusinessStatsPage');
  return { default: module.BusinessStatsPage };
});

const BusinessOverviewPage = lazy(async () => {
  const module = await import('./business/BusinessOverviewPage');
  return { default: module.BusinessOverviewPage };
});

const CalendarSettingsPage = lazy(async () => {
  const module = await import('./calendar/CalendarSettingsPage');
  return { default: module.CalendarSettingsPage };
});

const BusinessSettingsPage = lazy(async () => {
  const module = await import('./business/BusinessSettingsPage');
  return { default: module.BusinessSettingsPage };
});

const HomeworkAdmin = lazy(() => import('./HomeworkAdmin'));

const PromptTemplatesPage = lazy(async () => {
  const module = await import('./prompts/PromptTemplatesPage');
  return { default: module.PromptTemplatesPage };
});

function extractInviteTokenFromLocation(location: Location): string | null {
  const hash = location.hash.replace(/^#/, '');
  const hashQuery = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : hash;
  const candidates = [hashQuery, location.search.replace(/^\?/, '')];

  for (const candidate of candidates) {
    const params = new URLSearchParams(candidate);
    const token = params.get('invite') ?? params.get('inviteToken');
    if (token?.trim()) return token.trim();
  }

  return null;
}

function oauthContinuation(location: Location): string | null {
  const candidate = new URLSearchParams(location.search).get('oauth_continue');
  return candidate && /^\/api\/oauth\/interaction\/[A-Za-z0-9_-]+$/.test(candidate)
    ? candidate
    : null;
}

export const App: React.FC = () => {
  if (
    CalmStudioV2 &&
    isFrontendSandboxEnabled() &&
    readFrontendSandboxScenario(window.location.search) === 'calm-studio-v2'
  ) {
    return (
      <Suspense fallback={<PageLoading label="Loading design sandbox" />}>
        <CalmStudioV2 />
      </Suspense>
    );
  }
  const handoutId =
    SimulatedHandout && new URLSearchParams(window.location.search).get('sandboxHandout');
  if (SimulatedHandout && handoutId && isFrontendSandboxEnabled()) {
    return (
      <Suspense fallback={<PageLoading label="Opening simulated handout" />}>
        <SimulatedHandout id={handoutId} />
      </Suspense>
    );
  }
  return <Application />;
};

const Application: React.FC = () => {
  const { user, isAuthenticated, isLoading, logout } = useAuth();
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [inviteToken, setInviteToken] = useState<string | null>(() =>
    extractInviteTokenFromLocation(window.location),
  );

  useEffect(() => {
    const continuation = oauthContinuation(window.location);
    if (!continuation || isLoading) return;
    if (isAuthenticated) {
      window.location.assign(continuation);
    } else {
      setAuthMode('login');
    }
  }, [isAuthenticated, isLoading]);

  useEffect(() => {
    const syncInviteToken = () => {
      const token = extractInviteTokenFromLocation(window.location);
      setInviteToken(token);
      setAuthMode(token ? 'register' : null);
    };

    syncInviteToken();
    window.addEventListener('hashchange', syncInviteToken);
    window.addEventListener('popstate', syncInviteToken);
    return () => {
      window.removeEventListener('hashchange', syncInviteToken);
      window.removeEventListener('popstate', syncInviteToken);
    };
  }, []);

  const handleLogout = useCallback(async () => {
    setLogoutError(null);
    try {
      await logout();
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'Unable to logout. Please try again.';
      setLogoutError(message);
    }
  }, [logout]);

  const handleRegistered = () => {
    if (extractInviteTokenFromLocation(window.location) !== inviteToken) return;
    setInviteToken(null);
    if (window.location.hash.includes('invite')) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
  };

  const authForm = (modal: boolean) => (
    <Suspense fallback={<LoadingPlaceholder label="Loading sign in" kind="inline" count={1} />}>
      <AuthDialog
        modal={modal}
        continuing={!!oauthContinuation(window.location)}
        mode={authMode ?? 'login'}
        inviteToken={inviteToken}
        onRegistered={handleRegistered}
        onClose={() => setAuthMode(null)}
        onSwitchMode={setAuthMode}
      />
    </Suspense>
  );

  let appBody: React.ReactNode = null;

  if (isLoading) {
    appBody = (
      <div className="auth-shell">
        <LoadingPlaceholder label="Restoring your session" kind="inline" count={1} />
      </div>
    );
  } else if (!isAuthenticated || !user) {
    appBody = (
      <main className="auth-shell">
        {authForm(false)}
        {logoutError && <p role="alert">{logoutError}</p>}
      </main>
    );
  } else {
    appBody = (
      <WorkspaceTimezoneProvider key={user.id} onLogout={handleLogout}>
        <StudioV2Provider enabled={import.meta.env.VITE_CALM_STUDIO_V2 === 'true'}>
          <AuthenticatedApp user={user} onLogout={handleLogout} logoutError={logoutError} />
        </StudioV2Provider>
      </WorkspaceTimezoneProvider>
    );
  }

  return (
    <>
      {appBody}
      {!isLoading && isAuthenticated && user && authMode && authForm(true)}
    </>
  );
};

interface AuthenticatedAppProps {
  user: ReturnType<typeof useAuth>['user'];
  onLogout: () => void;
  logoutError: string | null;
}

const AuthenticatedApp: React.FC<AuthenticatedAppProps> = ({ user, onLogout, logoutError }) => {
  const v2 = useStudioV2();
  if (!user) return null;
  return (
    <Routes>
      <Route
        path="/calendar/connection-result"
        element={<Navigate to={v2 ? '/business/calendar' : '/business/schedule'} replace />}
      />
      <Route
        element={
          <CalmStudioShell
            user={user}
            onLogout={onLogout}
            logoutError={logoutError}
            sandboxMode={isFrontendSandboxEnabled()}
          />
        }
      >
        <Route
          path="/"
          element={
            <Suspense fallback={<RouteLoadingFallback />}>
              <AssignmentEntryRoute />
            </Suspense>
          }
        />
        {v2 && (
          <Route
            path="/assignments/new"
            element={
              <Suspense fallback={<RouteLoadingFallback />}>
                <AssignmentEntryRoute />
              </Suspense>
            }
          />
        )}
        {v2 && (
          <Route
            path="/day"
            element={
              <Suspense fallback={<RouteLoadingFallback />}>
                <DayPage />
              </Suspense>
            }
          />
        )}
        <Route
          path="/business"
          element={
            <Suspense fallback={<RouteLoadingFallback />}>
              <BusinessShell />
            </Suspense>
          }
        >
          {v2 ? (
            <>
              <Route index element={<Navigate to="overview" replace />} />
              <Route path="schedule" element={<Navigate to="/day" replace />} />
              <Route path="stats" element={<Navigate to="/business/overview" replace />} />
              <Route
                path="overview"
                element={
                  <Suspense fallback={<BusinessOverviewLoading />}>
                    <BusinessOverviewPage />
                  </Suspense>
                }
              />
              <Route
                path="calendar"
                element={
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <CalendarSettingsPage />
                  </Suspense>
                }
              />
            </>
          ) : (
            <>
              <Route index element={<Navigate to="schedule" replace />} />
              <Route
                path="schedule"
                element={
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <BusinessSchedulePage />
                  </Suspense>
                }
              />
              <Route
                path="stats"
                element={
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <BusinessStatsPage />
                  </Suspense>
                }
              />
            </>
          )}
          <Route
            path="settings"
            element={
              <Suspense fallback={<RouteLoadingFallback />}>
                <BusinessSettingsPage />
              </Suspense>
            }
          />
        </Route>
        <Route
          path="/prompts"
          element={<Navigate to={user.role === 'admin' ? '/admin/prompts' : '/'} replace />}
        />
        <Route
          path="/admins"
          element={
            user.role === 'admin' ? (
              <Suspense fallback={<RouteLoadingFallback />}>
                <HomeworkAdmin />
              </Suspense>
            ) : (
              <Navigate to="/" replace />
            )
          }
        />
        <Route
          path="/admin/prompts"
          element={
            user.role === 'admin' ? (
              <Suspense fallback={<RouteLoadingFallback />}>
                <PromptTemplatesPage />
              </Suspense>
            ) : (
              <Navigate to="/" replace />
            )
          }
        />
        <Route
          path="/students"
          element={
            <Suspense fallback={<RouteLoadingFallback />}>
              <StudentWorkspace />
            </Suspense>
          }
        >
          <Route
            index
            element={
              <Suspense fallback={<RouteLoadingFallback />}>
                <StudentWorkspaceEmpty />
              </Suspense>
            }
          />
          <Route
            path=":studentId"
            element={
              <Suspense fallback={<RouteLoadingFallback />}>
                <StudentAreaShell />
              </Suspense>
            }
          >
            <Route index element={<Navigate to="overview" replace />} />
            <Route
              path="overview"
              element={
                <Suspense fallback={<RouteLoadingFallback studentTab />}>
                  <StudentOverviewPage />
                </Suspense>
              }
            />
            <Route
              path="learning"
              element={
                <Suspense fallback={<RouteLoadingFallback studentTab />}>
                  <StudentLearningPage />
                </Suspense>
              }
            />
            <Route
              path="history"
              element={
                <Suspense fallback={<RouteLoadingFallback studentTab />}>
                  <StudentHistoryPage />
                </Suspense>
              }
            />
            <Route
              path="materials"
              element={
                <Suspense fallback={<RouteLoadingFallback studentTab />}>
                  <StudentMaterialsPage />
                </Suspense>
              }
            />
            <Route
              path="schedule-billing"
              element={
                <Suspense fallback={<RouteLoadingFallback />}>
                  {v2 ? (
                    <StudentScheduleRedirect target="schedule" />
                  ) : (
                    <StudentScheduleBillingPage />
                  )}
                </Suspense>
              }
            />
            {v2 ? (
              <Route
                element={
                  <Suspense fallback={<RouteLoadingFallback studentTab />}>
                    <StudentScheduleBillingLayout />
                  </Suspense>
                }
              >
                <Route path="schedule" element={null} />
                <Route path="billing" element={null} />
              </Route>
            ) : (
              <>
                <Route
                  path="schedule"
                  element={<StudentScheduleRedirect target="schedule-billing" />}
                />
                <Route
                  path="billing"
                  element={<StudentScheduleRedirect target="schedule-billing" />}
                />
              </>
            )}
          </Route>
        </Route>
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
};

function RouteLoadingFallback({ studentTab = false }: { studentTab?: boolean }) {
  const studioV2 = useStudioV2();
  const { pathname, search } = useLocation();
  if (studioV2 && studentTab) {
    const tab = pathname.split('/').filter(Boolean).at(-1);
    if (
      tab === 'overview' ||
      tab === 'learning' ||
      tab === 'history' ||
      tab === 'schedule' ||
      tab === 'billing' ||
      tab === 'materials'
    )
      return <PageLoading page={tab} />;
  }
  if (studioV2 && pathname === '/day') return <PageLoading page="day" />;
  if (studioV2 && pathname === '/' && !hasAssignmentContext(search))
    return <PageLoading page="assignments" />;
  if (pathname === '/students') return <PageLoading page="students" />;
  if (pathname === '/business') return <PageLoading page="business" />;
  return <PageLoading />;
}
