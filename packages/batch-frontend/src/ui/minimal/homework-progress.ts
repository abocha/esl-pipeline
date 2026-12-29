import axios from 'axios';

import {
  fetchDraftGenerationStatus,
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

export function pendingRunKey(promptPackageId: string, draftId?: string, version?: number) {
  return `homework-run:${promptPackageId}:${draftId ?? ''}:${version ?? ''}`;
}

// Keep only an opaque run ID in the tab. The authenticated server owns time and results.
export async function trackHomework(args: {
  promptPackageId: string;
  resumeId?: string;
  storageKey: string;
  signal: AbortSignal;
  update: (progress: HomeworkProgress) => void;
}): Promise<GenerateDraftResponse> {
  const { promptPackageId, storageKey, signal, update } = args;
  const runId = args.resumeId ?? crypto.randomUUID();
  sessionStorage.setItem(storageKey, runId);
  let startedAt = Date.now();
  update({ startedAt, confirmedAt: null });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  try {
    return await new Promise<GenerateDraftResponse>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      let failures = 0;
      let polling = false;
      const poll = async () => {
        if (done || signal.aborted) return;
        polling = true;
        try {
          const run = await fetchDraftGenerationStatus(runId, promptPackageId);
          if (done || signal.aborted) return;
          failures = 0;
          if (run.status === 'succeeded' && run.result) return resolve(run.result);
          if (run.status !== 'running' && run.status !== 'checking')
            return reject(new GenerationRunFailed(run.failureCode ?? undefined));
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
      if (args.resumeId) {
        void poll();
      } else {
        timer = setTimeout(poll, 180000);
        void generateDraft({ promptPackageId, runId }).then(resolve, (error) => {
          if (done || signal.aborted) return;
          if (error instanceof Error && error.name === 'GenerationConnectionError') {
            if (polling) return;
            clearTimeout(timer);
            void poll();
          } else reject(error);
        });
      }
    });
  } finally {
    done = true;
    clearTimeout(timer);
  }
}
