import { ChevronRight, Search } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { studentMatchRank, studentSearchKey } from '@esl-pipeline/contracts';

import {
  fetchStudentOptions,
  getStudentProfile,
  getStudentScheduleBillingSurface,
  type StudentOption,
} from '../../utils/api';
import { focusOnMount } from '../system/focusOnMount';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';

export interface ScheduleStudent {
  id: string;
  name: string;
  invitationName: string;
  email: string | null;
  defaultDurationMinutes: number;
}

/** The first field of Schedule lesson when no student is in context yet. */
export function useScheduleStudent(active: boolean): {
  student: ScheduleStudent | null;
  field: ReactNode;
} {
  const [students, setStudents] = useState<StudentOption[] | null>(null);
  const [listError, setListError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState('');
  const [opening, setOpening] = useState<StudentOption | null>(null);
  const [openError, setOpenError] = useState(false);
  const [student, setStudent] = useState<ScheduleStudent | null>(null);
  const request = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry repeats the failed request.
  useEffect(() => {
    if (!active) return;
    let current = true;
    setListError(false);
    fetchStudentOptions().then(
      (result) => current && setStudents(result.students),
      () => current && setListError(true),
    );
    return () => {
      current = false;
    };
  }, [active, retry]);
  useEffect(() => {
    if (active) return;
    request.current += 1;
    setStudent(null);
    setOpening(null);
    setOpenError(false);
    setQuery('');
  }, [active]);

  const choose = async (option: StudentOption) => {
    const id = ++request.current;
    setOpening(option);
    setOpenError(false);
    try {
      // The invitation and the default duration belong to the student, not to this form.
      const [profile, surface] = await Promise.all([
        getStudentProfile(option.id),
        getStudentScheduleBillingSurface(option.id),
      ]);
      if (id !== request.current) return;
      setStudent({
        id: option.id,
        name: profile.displayName ?? profile.student,
        invitationName: profile.student,
        email: profile.email ?? null,
        defaultDurationMinutes: surface.lessonPlan.defaultDurationMinutes,
      });
      setOpening(null);
    } catch {
      if (id === request.current) setOpenError(true);
    }
  };

  if (student)
    return {
      student,
      field: (
        <button
          type="button"
          className="product-button product-button--quiet lesson-form__change"
          onClick={() => setStudent(null)}
        >
          Change student
        </button>
      ),
    };

  const search = studentSearchKey(query);
  const matches = students?.filter((item) => Number.isFinite(studentMatchRank(item, search)));
  return {
    student: null,
    field: (
      <section className="lesson-form__section" aria-label="Student">
        <h3>Student</h3>
        <label className="lesson-form__search">
          <Search size={18} aria-hidden="true" />
          <input
            ref={focusOnMount}
            type="search"
            aria-label="Find a student"
            placeholder="Find a student"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              // The same key press must not reach the lesson form that replaces this field.
              event.preventDefault();
              if (matches?.length === 1) void choose(matches[0]!);
            }}
          />
        </label>
        {openError && opening ? (
          <p className="lesson-panel__error" role="alert">
            Could not open {opening.name}.{' '}
            <button
              type="button"
              className="product-button product-button--quiet"
              onClick={() => void choose(opening)}
            >
              Try again
            </button>
          </p>
        ) : null}
        {listError ? (
          <p className="lesson-panel__error" role="alert">
            Students unavailable.{' '}
            <button
              type="button"
              className="product-button product-button--quiet"
              onClick={() => setRetry((value) => value + 1)}
            >
              Retry
            </button>
          </p>
        ) : !matches ? (
          <LoadingPlaceholder label="Loading students" kind="roster" />
        ) : (
          <ul className="lesson-form__students">
            {matches.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  aria-busy={!openError && opening?.id === item.id ? true : undefined}
                  onClick={() => void choose(item)}
                >
                  {item.name}
                  <ChevronRight size={18} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {students?.length === 0 ? <Link to="/students?add=1">Add a student</Link> : null}
        {students?.length && !matches?.length ? <p>No students match.</p> : null}
      </section>
    ),
  };
}
