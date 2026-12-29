import type { MouseEvent } from 'react';
import { Link } from 'react-router-dom';

import type { CalendarIssueDto } from '@esl-pipeline/contracts';

import { formatTutorTime } from '../../utils/tutor-time';
import { attentionCopy, calendarLessonPath } from './calendar-status';

import './CalendarIssueList.css';

export function CalendarIssueList({
  items,
  timezone,
  studioV2,
  busy,
  canKeep,
  onKeep,
  onOpenLesson,
}: {
  items: CalendarIssueDto[];
  timezone: string;
  studioV2: boolean;
  busy: boolean;
  canKeep: boolean;
  onKeep: (lessonId: string, reviewVersion: string) => void;
  onOpenLesson?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <ul className="calendar-issue-list">
      {items.map((issue) => (
        <li key={`${issue.kind}:${issue.id}`}>
          <strong>{issue.studentName}</strong>
          {' · '}
          {issue.startsAt
            ? formatTutorTime(issue.startsAt, timezone)
            : issue.kind === 'series'
              ? 'Recurring series'
              : 'Linked event'}
          <p>{attentionCopy(issue.errorCode)}</p>
          {issue.lesson && (
            <p>
              ESL lesson is {issue.lesson.status.replaceAll('_', ' ')} ·{' '}
              {issue.lesson.consumesCredit ? 'Credit used' : 'No credit used'}
            </p>
          )}
          {issue.details && issue.lesson && (
            <dl className="calendar-issue-differences">
              {issue.details.startsAt && issue.startsAt && (
                <>
                  <dt>Time</dt>
                  <dd>
                    ESL {formatTutorTime(issue.startsAt, timezone)} · Google{' '}
                    {formatTutorTime(issue.details.startsAt, timezone)}
                  </dd>
                </>
              )}
              {issue.details.durationMinutes !== undefined && (
                <>
                  <dt>Duration</dt>
                  <dd>
                    ESL {issue.lesson.durationMinutes} min · Google {issue.details.durationMinutes}{' '}
                    min
                  </dd>
                </>
              )}
              {issue.details.timezone && (
                <>
                  <dt>Time zone</dt>
                  <dd>
                    ESL {issue.lesson.timezone} · Google {issue.details.timezone}
                  </dd>
                </>
              )}
              {issue.details.title !== undefined && (
                <>
                  <dt>Title</dt>
                  <dd>
                    ESL {issue.lesson.title ?? 'Untitled'} · Google{' '}
                    {issue.details.title ?? 'Untitled'}
                  </dd>
                </>
              )}
            </dl>
          )}
          <div className="calendar-actions">
            {issue.kind === 'lesson' && issue.studentId && (
              <Link
                to={calendarLessonPath(issue.id, issue.studentId, studioV2)}
                onClick={onOpenLesson}
              >
                Open lesson
              </Link>
            )}
            {issue.eventUrl && (
              <a href={issue.eventUrl} target="_blank" rel="noreferrer">
                Open in Google
              </a>
            )}
            {issue.reviewVersion && canKeep && (
              <button
                className="calendar-button"
                type="button"
                disabled={busy}
                onClick={() => onKeep(issue.id, issue.reviewVersion!)}
              >
                Keep ESL record
              </button>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
