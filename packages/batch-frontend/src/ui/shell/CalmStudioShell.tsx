import {
  BookOpen,
  CalendarDays,
  ChartNoAxesCombined,
  FileText,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  SlidersHorizontal,
  Users,
  X,
} from 'lucide-react';
import React, {
  type MouseEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import {
  Link,
  NavLink,
  Outlet,
  UNSAFE_DataRouterContext,
  useBlocker,
  useLocation,
  useNavigate,
} from 'react-router-dom';

import type { User } from '../../context/AuthContext';
import { LegalLinks } from '../LegalLinks';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import {
  AssignmentNavigationGuardContext,
  type NavigationGuard,
  type NavigationGuardRegistration,
} from './assignment-navigation-guard';
import './CalmStudioShell.css';
import '../studio-v2/StudioV2.css';

export interface CalmStudioShellProps {
  user: User;
  onLogout: () => void;
  logoutError?: string | null;
  sandboxMode?: boolean;
  children?: React.ReactNode;
}

const workspaceLinks = [
  { to: '/', label: 'Assignments', icon: BookOpen, end: true },
  { to: '/students', label: 'Students', icon: Users },
  { to: '/business', label: 'Business', icon: ChartNoAxesCombined },
] as const;

function AssignmentRouterNavigationBlocker({
  guardRef,
}: {
  guardRef: RefObject<NavigationGuard | null>;
}) {
  const blocker = useBlocker(() => guardRef.current !== null);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    const guard = guardRef.current;
    if (!guard) {
      blocker.proceed();
      return;
    }
    let active = true;
    void guard(blocker.location.pathname).then((allowed) => {
      if (!active) return;
      if (allowed) blocker.proceed();
      else blocker.reset();
    });
    return () => {
      active = false;
    };
  }, [blocker, guardRef]);

  return null;
}

export function CalmStudioShell({
  user,
  onLogout,
  sandboxMode = false,
  logoutError,
  children,
}: CalmStudioShellProps) {
  const v2 = useStudioV2();
  const links = v2
    ? [{ to: '/day', label: 'Your day', icon: CalendarDays, end: true }, ...workspaceLinks]
    : workspaceLinks;
  const [menuOpen, setMenuOpen] = useState(false);
  const [railExpanded, setRailExpanded] = useState(() => {
    try {
      const saved = localStorage.getItem('workspace-rail-expanded');
      if (saved !== null) return saved === 'true';
    } catch {
      /* Storage is optional. */
    }
    return window.innerWidth > 900;
  });
  const pathname = useLocation().pathname;
  const isStudents = pathname.startsWith('/students');
  useEffect(() => {
    if (v2) document.getElementById('main-content')?.focus({ preventScroll: isStudents });
  }, [pathname, v2, isStudents]);
  const toggleRail = () =>
    setRailExpanded((current) => {
      try {
        localStorage.setItem('workspace-rail-expanded', String(!current));
      } catch {
        /* Storage is optional. */
      }
      return !current;
    });
  useEffect(() => {
    const media = window.matchMedia?.('(max-width:900px)');
    if (!media) return;
    const respond = () => {
      try {
        if (localStorage.getItem('workspace-rail-expanded') !== null) return;
      } catch {
        /* Use responsive default. */
      }
      setRailExpanded(!media.matches);
    };
    media.addEventListener('change', respond);
    return () => media.removeEventListener('change', respond);
  }, []);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuCloseRef = useRef<HTMLButtonElement>(null);
  // Commit first: focus cannot enter the drawer or the page behind it while either is inert/hidden.
  const openMenu = () => {
    flushSync(() => setMenuOpen(true));
    menuCloseRef.current?.focus();
  };
  const closeMenu = useCallback(() => {
    flushSync(() => setMenuOpen(false));
    menuButtonRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu();
    };
    // The drawer exists only at this width; leaving it open would keep the wider page inert.
    const media = window.matchMedia?.('(max-width: 720px)');
    const onWidthChange = () => {
      if (!media?.matches) setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    media?.addEventListener('change', onWidthChange);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      media?.removeEventListener('change', onWidthChange);
    };
  }, [menuOpen, closeMenu]);
  const navigate = useNavigate();
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const navigationGuardRef = useRef<NavigationGuard | null>(null);
  const registerNavigationGuard = useCallback<NavigationGuardRegistration>((guard) => {
    navigationGuardRef.current = guard;
  }, []);
  const navigationGuardContextValue = useMemo(
    () => registerNavigationGuard,
    [registerNavigationGuard],
  );
  const handleWorkspaceNavigation = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, to: string) => {
      if (menuOpen) closeMenu();
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      if (dataRouterContext) return;
      const guard = navigationGuardRef.current;
      if (!guard) return;
      event.preventDefault();
      void guard(to).then((allowed) => {
        if (allowed) navigate(to);
      });
    },
    [closeMenu, dataRouterContext, menuOpen, navigate],
  );

  const handleLogout = useCallback(() => {
    if (menuOpen) closeMenu();
    const guard = navigationGuardRef.current;
    if (!guard) {
      onLogout();
      return;
    }
    void guard().then((allowed) => {
      if (allowed) onLogout();
    });
  }, [closeMenu, menuOpen, onLogout]);

  const brandContents = (
    <>
      <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={24} height={24} />
      ESL Pipeline
    </>
  );
  const brand = v2 ? (
    <Link
      className="calm-shell__brand-home"
      to="/day"
      onClick={(event) => handleWorkspaceNavigation(event, '/day')}
    >
      {brandContents}
    </Link>
  ) : (
    <strong className="calm-shell__brand-home">{brandContents}</strong>
  );

  return (
    <AssignmentNavigationGuardContext.Provider value={navigationGuardContextValue}>
      {dataRouterContext ? (
        <AssignmentRouterNavigationBlocker guardRef={navigationGuardRef} />
      ) : null}
      <div
        className={`calm-shell${v2 ? ' calm-shell--v2' : ''}${menuOpen ? ' calm-shell--menu-open' : ''}${railExpanded ? '' : ' calm-shell--collapsed'}${isStudents ? ' calm-shell--students' : ''}`}
      >
        <a
          className="calm-shell__skip"
          href="#main-content"
          inert={menuOpen}
          onClick={(event) => {
            event.preventDefault();
            document.getElementById('main-content')?.focus();
          }}
        >
          Skip to main content
        </a>

        <header className="calm-shell__topbar" inert={menuOpen}>
          <button
            ref={menuButtonRef}
            className="calm-shell__menu-button"
            type="button"
            aria-label="Open workspace menu"
            aria-expanded={menuOpen}
            aria-controls="workspace-navigation"
            onClick={openMenu}
          >
            <Menu aria-hidden="true" />
          </button>
          <div className="calm-shell__mobile-brand">{brand}</div>
        </header>

        <aside className="calm-shell__rail" id="workspace-navigation">
          <div className="calm-shell__brand">
            {brand}
            <button
              ref={menuCloseRef}
              className="calm-shell__rail-toggle"
              type="button"
              aria-label={
                menuOpen
                  ? 'Close workspace menu'
                  : railExpanded
                    ? 'Collapse main navigation'
                    : 'Expand main navigation'
              }
              title={
                menuOpen
                  ? 'Close workspace menu'
                  : railExpanded
                    ? 'Collapse main navigation'
                    : 'Expand main navigation'
              }
              aria-expanded={menuOpen ? undefined : railExpanded}
              onClick={menuOpen ? closeMenu : toggleRail}
            >
              {menuOpen ? (
                <X size={19} aria-hidden="true" />
              ) : railExpanded ? (
                <PanelLeftClose size={19} aria-hidden="true" />
              ) : (
                <PanelLeftOpen size={19} aria-hidden="true" />
              )}
            </button>
          </div>
          <nav className="calm-shell__nav" aria-label="Workspace">
            <p className="calm-shell__nav-label">Workspace</p>
            {links.map(({ to, label, icon: Icon, ...linkProps }) => (
              <NavLink
                key={to}
                to={to}
                aria-label={label}
                title={label}
                {...linkProps}
                className={({ isActive }) =>
                  `calm-shell__nav-link${isActive || (v2 && to === '/' && pathname.startsWith('/assignments/')) ? ' calm-shell__nav-link--active' : ''}`
                }
                onClick={(event) => handleWorkspaceNavigation(event, to)}
              >
                <Icon aria-hidden="true" />
                <span>{label}</span>
              </NavLink>
            ))}
          </nav>
          {user.role === 'admin' ? (
            <nav className="calm-shell__nav" aria-label="Administration">
              <p className="calm-shell__nav-label">Administration</p>
              <NavLink
                to="/admins"
                aria-label="Homework"
                title="Homework"
                className={({ isActive }) =>
                  `calm-shell__nav-link${isActive ? ' calm-shell__nav-link--active' : ''}`
                }
                onClick={(event) => handleWorkspaceNavigation(event, '/admins')}
              >
                <SlidersHorizontal aria-hidden="true" />
                <span>Homework</span>
              </NavLink>
              <NavLink
                to="/admin/prompts"
                aria-label="Prompts"
                title="Prompts"
                className={({ isActive }) =>
                  `calm-shell__nav-link${isActive ? ' calm-shell__nav-link--active' : ''}`
                }
                onClick={(event) => handleWorkspaceNavigation(event, '/admin/prompts')}
              >
                <FileText aria-hidden="true" />
                <span>Prompts</span>
              </NavLink>
            </nav>
          ) : null}
          <div className="calm-shell__rail-footer">
            <LegalLinks />
            {sandboxMode ? (
              <span className="calm-shell__sandbox" aria-label="Frontend sandbox mode">
                Mock data
              </span>
            ) : null}
            <span className="calm-shell__rail-email" translate="no" title={user.email}>
              {user.email}
            </span>
            <button
              type="button"
              className="calm-shell__logout"
              aria-label="Logout"
              title="Logout"
              onClick={handleLogout}
            >
              <LogOut aria-hidden="true" />
              <span>Logout</span>
            </button>
          </div>
        </aside>

        {menuOpen ? (
          <button
            type="button"
            className="calm-shell__scrim"
            aria-label="Close workspace menu"
            tabIndex={-1}
            onClick={closeMenu}
          />
        ) : null}

        <main id="main-content" className="calm-shell__main" tabIndex={-1} inert={menuOpen}>
          {logoutError && (
            <p role="alert" className="calm-shell__logout-error">
              {logoutError}
            </p>
          )}
          {children ?? <Outlet />}
        </main>
      </div>
    </AssignmentNavigationGuardContext.Provider>
  );
}
