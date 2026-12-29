import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';

import type { AssignmentSession } from '../../utils/api';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import { ProductButton } from '../system/ProductButton';
import { ProductNotice } from '../system/ProductNotice';
import { formatResumeTimeLabel } from './MinimalAssignment.resume-presentation';

export interface LessonAlreadyActive {
  /** What the server refused: a new start, linking this work, or homework from a transcript. */
  during: 'start' | 'link' | 'homework';
  session: AssignmentSession;
}

const outcomes = {
  start:
    'It was started somewhere else, such as another tab. This attempt created and charged nothing.',
  link: 'Your work here was not linked to it and is still saved.',
  homework: 'Homework was not started again. This transcript is still saved.',
} as const;

/** The tutor decides when to leave, so refused work is never replaced by the other assignment. */
export function LessonAlreadyActiveNotice({
  during,
  session,
  timezone,
  onDismiss,
}: LessonAlreadyActive & { timezone: string | null; onDismiss: () => void }) {
  const studioV2 = useStudioV2();
  const noticeRef = useRef<HTMLDivElement>(null);
  // The refused control may be gone or far below this notice.
  useEffect(() => noticeRef.current?.focus(), []);
  return (
    <div ref={noticeRef} role="alert" tabIndex={-1} className="assignment-workflow__active-lesson">
      <ProductNotice
        className="assignment-entry-step__notice"
        tone="warning"
        title="This lesson already has an unfinished assignment"
      >
        <p>{outcomes[during]}</p>
        <p>Last saved: {formatResumeTimeLabel(session.updatedAt, timezone)}</p>
        <div className="assignment-workflow__active-lesson-actions">
          <Link
            className="product-button product-button--primary"
            to={`/?sessionId=${encodeURIComponent(session.id)}`}
            // Without Studio v2 the route keeps this editor mounted, so load the assignment afresh.
            reloadDocument={!studioV2}
          >
            {during === 'start' ? 'Continue assignment' : 'Open that assignment'}
          </Link>
          {during === 'start' ? null : (
            <ProductButton type="button" variant="quiet" onClick={onDismiss}>
              Stay here
            </ProductButton>
          )}
        </div>
      </ProductNotice>
    </div>
  );
}
