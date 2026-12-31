import axios from 'axios';

import {
  type DraftGenerationStatus,
  fetchDraftGenerationStatus,
  type GenerateDraftRequest,
  type GenerateDraftResponse,
  generateDraft,
} from '../../utils/api';

export class StatusUnavailable extends Error {}

export class GenerationRunFailed extends Error {
  constructor(readonly code: string = 'generation_outcome_unknown') {
    super('Generation ended without a result');
  }
}

export interface HomeworkProgress {
  startedAt: number;
  confirmedAt: number | null;
}

export interface HomeworkOutcome {
  /** Absent when a run ended long ago or its lesson changed. */
  generated: GenerateDraftResponse | null;
  /** The server saved the answer as a draft. An older server leaves this to the page. */
  saved: boolean;
}

// The authenticated server owns time, results and the saved draft. The page only follows a run.
export async function trackHomework(args: {
  promptPackageId: string;
  runId: string;
  /** Start this run for the assignment. Without it, follow a run that already exists. */
  start?: { assignment?: GenerateDraftRequest['assignment'] };
  signal: AbortSignal;
  update: (progress: HomeworkProgress) => void;
}): Promise<HomeworkOutcome> {
  const { promptPackageId, runId, start, signal, update } = args;
  let startedAt = Date.now();
  update({ startedAt, confirmedAt: null });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  try {
    return await new Promise<HomeworkOutcome>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      let failures = 0;
      let polling = false;
      const settle = (
        generated: GenerateDraftResponse | null,
        delivery: DraftGenerationStatus['delivery'],
      ) => {
        if (delivery ? delivery.state === 'pending' : !generated) return false;
        resolve({ generated, saved: Boolean(delivery) });
        return true;
      };
      const poll = async () => {
        if (done || signal.aborted) return;
        polling = true;
        try {
          const run = await fetchDraftGenerationStatus(runId, promptPackageId);
          if (done || signal.aborted) return;
          if (run.status === 'succeeded') {
            if (settle(run.result ?? null, run.delivery)) return;
            if (!run.delivery) return reject(new GenerationRunFailed());
            // The answer is stored, and each check tries again to save it as a draft.
            throw new StatusUnavailable();
          }
          if (run.status !== 'running' && run.status !== 'checking')
            return reject(new GenerationRunFailed(run.failureCode ?? undefined));
          failures = 0;
          const confirmedAt = Date.now();
          startedAt = confirmedAt - run.durationMs;
          update({ startedAt, confirmedAt: run.status === 'running' ? confirmedAt : null });
        } catch (error) {
          if (done || signal.aborted) return;
          update({ startedAt, confirmedAt: null });
          if (++failures >= 4)
            // A missing run cannot be checked again; a silent server can.
            return reject(
              axios.isAxiosError(error) && error.response?.status === 404
                ? new GenerationRunFailed()
                : new StatusUnavailable(),
            );
        }
        timer = setTimeout(poll, 4000);
      };
      if (!start) {
        void poll();
      } else {
        timer = setTimeout(poll, 180000);
        const follow = () => {
          if (polling) return;
          clearTimeout(timer);
          void poll();
        };
        void generateDraft({ promptPackageId, runId, ...start }).then(
          (generated) => {
            if (!settle(generated, generated.delivery) && !done && !signal.aborted) follow();
          },
          (error) => {
            if (done || signal.aborted) return;
            if (error instanceof Error && error.name === 'GenerationConnectionError') follow();
            else reject(error);
          },
        );
      }
    });
  } finally {
    done = true;
    clearTimeout(timer);
  }
}
