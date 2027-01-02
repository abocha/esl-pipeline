import { ChevronRight, Plus, Search } from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Link,
  useLocation,
  useMatch,
  useNavigate,
  useNavigationType,
  useSearchParams,
} from 'react-router-dom';

import { listStudents, restoreStudentProfile, type StudentProfile } from '../../utils/api';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
import { CreateStudentDialog, type NewStudentDestination } from './CreateStudentDialog';
import { useStudentDirectoryRefresh } from './StudentWorkspaceContext';
import { getStudentInitials } from './studentIdentity';

type StudentDirectoryStatus = 'active' | 'archived';

const PAGE_SIZE = 200;

function searchParamsFor(params: URLSearchParams, query: string) {
  const next = new URLSearchParams(params);
  next.delete('offset');
  if (query) next.set('q', query);
  else next.delete('q');
  return next;
}

export const StudentDirectoryPage: React.FC<{ decidingLeave?: boolean }> = ({ decidingLeave }) => {
  const studioV2 = useStudioV2();
  const navigate = useNavigate();

  const [params, setParams] = useSearchParams();

  const selectedMatch = useMatch('/students/:studentId/*');

  const selectedId = selectedMatch?.params.studentId;

  const { version, confirmLeave } = useStudentDirectoryRefresh();

  const section = selectedMatch?.params['*'] || params.get('section') || 'overview';

  const studentStatus: StudentDirectoryStatus =
    params.get('status') === 'archived' ? 'archived' : 'active';

  const query = params.get('q') ?? '';
  const search = query.trim();
  const [input, setInput] = useState(query);
  const location = useLocation();
  const navigationType = useNavigationType();
  const directoryReplace = useRef<string | null>(null);

  useLayoutEffect(() => {
    // A delayed replace can finish after the next keystroke. History navigation always wins.
    if (navigationType !== 'REPLACE' || directoryReplace.current !== location.search) {
      setInput(query);
    }
    directoryReplace.current = null;
  }, [location, navigationType, query]);

  const rawOffset = Number(params.get('offset') ?? 0);

  const offset =
    Number.isSafeInteger(rawOffset) && rawOffset >= 0
      ? Math.floor(rawOffset / PAGE_SIZE) * PAGE_SIZE
      : 0;
  const scopeKey = JSON.stringify([studentStatus, search, offset]);

  const paramsRef = useRef(params);
  paramsRef.current = params;
  const setParamsRef = useRef(setParams);
  setParamsRef.current = setParams;

  const replaceDirectory = useCallback((next: URLSearchParams) => {
    directoryReplace.current = next.size ? `?${next}` : '';
    setParamsRef.current(next, { replace: true });
  }, []);

  useEffect(() => {
    // A search navigation must not supersede a blocked navigation awaiting the tutor's choice.
    if (input === query || decidingLeave) return;
    const timer = window.setTimeout(
      () => {
        replaceDirectory(searchParamsFor(params, input));
      },
      input ? 250 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [input, params, query, decidingLeave, replaceDirectory]);

  const setOffset = useCallback(
    (value: number) => {
      const next = new URLSearchParams(paramsRef.current);

      if (value) next.set('offset', String(value));
      else next.delete('offset');

      replaceDirectory(next);
    },
    [replaceDirectory],
  );

  const studentHref = (id: string) => {
    const next = new URLSearchParams(params);
    next.delete('status');
    next.delete('section');

    return `/students/${encodeURIComponent(id)}/${section}?${next}`;
  };

  const [studentPage, setStudentPage] = useState<{
    items: StudentProfile[];

    total: number;

    status: StudentDirectoryStatus;

    search: string;

    offset: number;
  } | null>(null);

  const [studentsLoading, setStudentsLoading] = useState(true);

  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const searchPending = input.trim() !== search;
  const studentsError = !searchPending && failure?.key === scopeKey ? failure.message : null;

  const [studentActionError, setStudentActionError] = useState<string | null>(null);

  const [busyStudentId, setBusyStudentId] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);

  const [createSuccess, setCreateSuccess] = useState<string | null>(null);

  /** A student just added or found by name, whose row may be outside the visible list. */
  const revealId = useRef<string | null>(null);

  const latestStudentsRequestRef = useRef(0);

  const currentPage =
    !searchPending &&
    studentPage?.status === studentStatus &&
    studentPage.search === search &&
    studentPage.offset === offset
      ? studentPage
      : null;

  const students = currentPage?.items ?? [];
  const rosterPending = !currentPage && !studentsError;

  const changeStatus = (status: StudentDirectoryStatus) => {
    const next = searchParamsFor(params, input);
    next.set('section', section);

    next.delete('focus');

    if (status === 'archived') next.set('status', status);
    else next.delete('status');

    setStudentActionError(null);

    navigate(`/students?${next}`);
  };

  const loadStudents = useCallback(async () => {
    const requestId = latestStudentsRequestRef.current + 1;

    latestStudentsRequestRef.current = requestId;

    setStudentsLoading(true);

    setFailure(null);

    try {
      const response = await listStudents({
        ...(search ? { q: search } : {}),

        limit: PAGE_SIZE,

        offset,

        order: 'asc',

        status: studentStatus,
      });

      if (latestStudentsRequestRef.current !== requestId) return;

      if (offset > 0 && offset >= response.total) {
        setOffset(Math.max(0, Math.floor((response.total - 1) / PAGE_SIZE) * PAGE_SIZE));

        return;
      }

      setStudentPage({
        items: response.items ?? [],

        total: response.total,

        status: studentStatus,

        search,

        offset,
      });
    } catch (error) {
      if (latestStudentsRequestRef.current !== requestId) return;

      const message = error instanceof Error ? error.message : 'Unable to load students.';

      setFailure({ key: scopeKey, message });
    } finally {
      if (latestStudentsRequestRef.current === requestId) {
        setStudentsLoading(false);
      }
    }
  }, [studentStatus, search, offset, version, scopeKey, setOffset]);

  const refreshCurrentPageRef = useRef(loadStudents);

  useEffect(() => {
    refreshCurrentPageRef.current = loadStudents;
  }, [loadStudents]);

  useEffect(() => {
    void loadStudents();

    return () => {
      latestStudentsRequestRef.current += 1;
    };
  }, [loadStudents]);

  const openCreate = async () => {
    if (!(await confirmLeave())) return;
    setCreateSuccess(null);
    setCreateOpen(true);
  };

  // "Add a student" elsewhere in the app opens the form here directly.
  const addRequested = params.has('add');
  useEffect(() => {
    if (!addRequested) return;
    const next = new URLSearchParams(paramsRef.current);
    next.delete('add');
    setParamsRef.current(next, { replace: true });
    setCreateOpen(true);
  }, [addRequested]);

  const openStudent = (
    student: StudentProfile,
    destination: NewStudentDestination,
    added: boolean,
  ) => {
    setCreateOpen(false);
    if (added) setCreateSuccess(`Added ${student.displayName ?? student.student}.`);
    // Shown at once; the reload below replaces the page with the server's own.
    setStudentPage((page) =>
      page?.status === 'active' &&
      !page.search &&
      page.total === page.items.length &&
      page.items.every(({ id }) => id !== student.id)
        ? {
            ...page,
            items: [...page.items, student].sort((a, b) => a.student.localeCompare(b.student)),
            total: page.total + 1,
          }
        : page,
    );
    revealId.current = student.id;
    navigate(`/students/${encodeURIComponent(student.id)}/${destination}`);
    // The directory stays mounted beside the new student, so it must learn about them too.
    void refreshCurrentPageRef.current();
  };

  const handleRestoreStudent = useCallback(async (student: StudentProfile) => {
    setBusyStudentId(student.id);

    setStudentActionError(null);

    try {
      await restoreStudentProfile(student.id);

      await refreshCurrentPageRef.current();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to restore student.';

      setStudentActionError(message);
    } finally {
      setBusyStudentId(null);
    }
  }, []);

  const noStudents =
    currentPage?.total === 0 && !studentsError && studentStatus === 'active' && !search;

  const emptyMessage = search
    ? `No students match “${search}”. Try another name or clear the search.`
    : studentStatus === 'active'
      ? 'No students yet.'
      : 'No archived students.';

  return (
    <aside
      className={`student-roster${studioV2 ? ' student-v2' : ''}`}
      aria-label="Student directory"
    >
      <header className="roster-heading">
        <h1>
          Students
          {studioV2 && currentPage && (
            <span className="student-v2-roster-count"> {currentPage.total}</span>
          )}
        </h1>
        <ProductButton
          type="button"
          variant="secondary"
          className="roster-add"
          aria-label="Add student"
          icon={<Plus />}
          onClick={() => void openCreate()}
        >
          Add
        </ProductButton>
        {createSuccess && (
          <span role="status" className="student-workspace-sr-only">
            {createSuccess}
          </span>
        )}
      </header>
      {createOpen && (
        <CreateStudentDialog
          onClose={(recheck) => {
            setCreateOpen(false);
            if (recheck) void loadStudents();
          }}
          onReady={openStudent}
        />
      )}
      <label className="roster-search">
        <Search size={19} aria-hidden="true" />
        <input
          type="search"
          aria-label="Search students"
          placeholder="Name or alias"
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
      </label>
      <div className="roster-toolbar">
        <div className="status-switch" role="group" aria-label="Student list">
          <button
            type="button"
            aria-pressed={studentStatus === 'active'}
            onClick={() => changeStatus('active')}
          >
            Active
          </button>
          <button
            type="button"
            aria-pressed={studentStatus === 'archived'}
            onClick={() => changeStatus('archived')}
          >
            Archived
          </button>
        </div>
      </div>
      <div className="roster-scroll" aria-busy={studentsLoading || rosterPending}>
        {studentsError && (
          <div role="alert" className="roster-message">
            {studentsError}
            <button type="button" onClick={() => void loadStudents()}>
              Retry
            </button>
          </div>
        )}
        {studentActionError && (
          <p role="alert" className="roster-message">
            {studentActionError}
          </p>
        )}
        {rosterPending && <LoadingPlaceholder label="Loading students" kind="roster" />}
        {currentPage && !studentsError && students.length === 0 && (
          <p role="status" className="roster-message">
            {emptyMessage}
          </p>
        )}
        {noStudents && (
          <ProductButton
            type="button"
            className="roster-first"
            icon={<Plus />}
            onClick={() => void openCreate()}
          >
            Add a student
          </ProductButton>
        )}
        {students.map((student) => (
          <div
            className={`roster-row${selectedId === student.id ? ' selected' : ''}`}
            key={student.id}
            ref={(row) => {
              if (!row || revealId.current !== student.id) return;
              revealId.current = null;
              row.scrollIntoView?.({ block: 'nearest' });
            }}
          >
            {student.archivedAt ? (
              <div className="roster-archived">
                <span className="student-monogram" aria-hidden="true">
                  {getStudentInitials(student.displayName ?? student.student)}
                </span>
                <div>
                  <strong>{student.displayName ?? student.student}</strong>
                  {student.archiveReason && <p>{student.archiveReason}</p>}
                  <button
                    type="button"
                    disabled={busyStudentId === student.id}
                    onClick={() => void handleRestoreStudent(student)}
                  >
                    {busyStudentId === student.id ? 'Restoring…' : 'Restore student'}
                  </button>
                </div>
              </div>
            ) : (
              <Link
                to={studentHref(student.id)}
                aria-label={student.displayName ?? student.student}
                aria-current={selectedId === student.id ? 'page' : undefined}
              >
                <span className="student-monogram" aria-hidden="true">
                  {getStudentInitials(student.displayName ?? student.student)}
                </span>
                <span>{student.displayName ?? student.student}</span>
                <ChevronRight size={18} aria-hidden="true" />
              </Link>
            )}
          </div>
        ))}
      </div>
      {currentPage && currentPage.total > PAGE_SIZE && (
        <nav className="roster-pagination" aria-label="Student pages">
          <span role="status">
            {offset + 1}–{offset + students.length} of {currentPage.total}
          </span>
          <button
            type="button"
            aria-label="Previous page"
            disabled={studentsLoading || offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            Previous
          </button>
          <button
            type="button"
            aria-label="Next page"
            disabled={studentsLoading || offset + PAGE_SIZE >= currentPage.total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Next
          </button>
        </nav>
      )}
    </aside>
  );
};
