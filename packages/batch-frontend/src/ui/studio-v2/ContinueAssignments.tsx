import { ArrowRight, BookOpen } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import {
  type AssignmentSession,
  fetchStudentOptions,
  getStudentLesson,
  listAssignmentSessions,
} from '../../utils/api';
import { LessonSummary } from '../lessons/LessonSummary';
import type { RecentAssignmentItem } from '../minimal/MinimalAssignment.entry-state';
import { buildRecentAssignmentItems } from '../minimal/MinimalAssignment.resume-presentation';
import { useGenerationRefresh } from '../minimal/use-generation-refresh';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';

export function ContinueAssignments() {
  const timezone = useWorkspaceTimezone();
  const [items, setItems] = useState<RecentAssignmentItem[] | null>(null);
  const [sessions, setSessions] = useState<AssignmentSession[]>([]);
  const [lessons, setLessons] = useState<ReadonlyMap<string, StudentLessonDto>>(new Map());
  const [error, setError] = useState(false);
  const requestId = useRef(0);
  const load = useCallback(async () => {
    const request = ++requestId.current;
    setError(false);
    try {
      const [listed, students] = await Promise.all([
        listAssignmentSessions(4),
        fetchStudentOptions(),
      ]);
      if (request !== requestId.current) return;
      const unfinished = listed.sessions.filter((session) => session.confirmedStep !== 'share');
      setSessions(unfinished);
      setItems(
        buildRecentAssignmentItems(
          unfinished,
          [],
          '',
          new Map(students.students.map((student) => [student.id, student.name])),
          timezone,
        ),
      );
      // The lesson identifies the work; without it the row still opens the assignment.
      const linked = await Promise.allSettled(
        unfinished.map(async ({ id, studentId, lessonId }) =>
          lessonId
            ? ([[`session:${id}`, await getStudentLesson(studentId, lessonId)]] as const)
            : [],
        ),
      );
      if (request !== requestId.current) return;
      setLessons(
        new Map(linked.flatMap((result) => (result.status === 'fulfilled' ? result.value : []))),
      );
    } catch {
      if (request === requestId.current) setError(true);
    }
  }, [timezone]);
  useEffect(() => {
    void load();
    const refresh = () => {
      void load();
    };
    window.addEventListener('focus', refresh);
    return () => {
      requestId.current++;
      window.removeEventListener('focus', refresh);
    };
  }, [load]);
  useGenerationRefresh(sessions, load);
  const empty = !error && items?.length === 0;
  const renderItem = (item: RecentAssignmentItem) => {
    const lesson = lessons.get(item.id);
    return (
      <li key={item.id}>
        <Link to={`/?sessionId=${encodeURIComponent(item.id.slice('session:'.length))}`}>
          {lesson ? (
            <LessonSummary lesson={lesson} timezone={timezone} studentName={item.learnerName} />
          ) : (
            <span className="lesson-summary">
              <span className="lesson-tile lesson-tile--work">
                <BookOpen size={20} aria-hidden="true" />
              </span>
              <span className="lesson-summary__text">
                <strong>{item.learnerName}</strong>
                <span>{item.timeLabel}</span>
              </span>
            </span>
          )}
          <span className="studio-v2-continue__step">
            {item.activityLabel}
            <ArrowRight size={16} aria-hidden="true" />
          </span>
        </Link>
      </li>
    );
  };
  return (
    <section className="studio-v2-continue" aria-labelledby="continue-assignments-title">
      <header>
        {empty ? (
          <span id="continue-assignments-title" className="business-muted">
            No unfinished assignments.
          </span>
        ) : (
          <h2 id="continue-assignments-title">Continue working</h2>
        )}
        <Link to="/">
          All assignments <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </header>
      {error && (
        <p role="alert">
          Assignments unavailable.{' '}
          <button type="button" onClick={() => void load()}>
            Retry
          </button>
        </p>
      )}
      {!items && !error && <LoadingPlaceholder label="Loading assignments" kind="work" count={1} />}
      {items?.[0] && <ul>{renderItem(items[0])}</ul>}
      {items && items.length > 1 && (
        <details>
          <summary>Older assignments ({items.length - 1})</summary>
          <ul>{items.slice(1).map(renderItem)}</ul>
        </details>
      )}
    </section>
  );
}
