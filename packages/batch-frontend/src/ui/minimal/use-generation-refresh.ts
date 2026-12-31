import { useEffect } from 'react';

import type { AssignmentSession } from '../../utils/api';
import { isRunningGeneration } from './MinimalAssignment.entry-state';

const REFRESH_MS = 10_000;

/** Reload a visible list while one of its drafts is being generated. */
export function useGenerationRefresh(
  sessions: readonly AssignmentSession[] | null | undefined,
  reload: () => void,
): void {
  useEffect(() => {
    if (!sessions?.some((session) => isRunningGeneration(session.generation))) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') reload();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [sessions, reload]);
}
