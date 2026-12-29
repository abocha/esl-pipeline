import { GenerationDraftApiError } from '../../utils/api';
import { StatusUnavailable } from './homework-progress';

export interface GenerationFailure {
  message: string;
  /** `again`: a new attempt may be charged or is unlikely to help. `check`: the run may be alive. */
  next?: 'again' | 'check';
  runId?: string | null;
}

/** Say what happened, whether it may have cost money, and what is safe to do next. */
export function describeGenerationFailure(error: unknown, runId: string | null): GenerationFailure {
  const reference = runId ? ` Reference: ${runId.slice(0, 8)}` : '';
  if (error instanceof StatusUnavailable)
    return {
      message: `Could not check this generation. It may still be running, so check its status before starting another.${reference}`,
      next: 'check',
      runId,
    };
  const { code } = error as { code?: unknown };
  const apiError = error instanceof GenerationDraftApiError ? error : null;
  switch (code) {
    case 'generation_output_unusable':
      return {
        message: `The AI answered, but the result was not a usable assignment and was not saved. This attempt used paid tokens, and so will another. If it fails again, stop and contact support.${reference}`,
        next: 'again',
      };
    case 'provider_timeout':
      return {
        message: `The AI service failed or timed out before returning an assignment. This attempt may still be charged. Wait a few minutes before generating again.${reference}`,
        next: 'again',
      };
    case 'provider_contract_error':
      return {
        message: `The AI service could not process this request. Generating again is unlikely to help. Contact support.${reference}`,
        next: 'again',
      };
    case 'provider_rate_limit':
      return {
        message: `The AI service is busy and did not accept this request. Wait a minute, then generate again.${reference}`,
      };
    case 'budget_exceeded': {
      const limit = apiError?.limitType
        ? ` Limit: ${apiError.used ?? '?'} / ${apiError.limit ?? '?'}${apiError.window ? ` (${apiError.window} window)` : ''}.`
        : '';
      return {
        message: `Assignment generation is paused by the safety budget.${limit} Try again after reset.${reference}`,
      };
    }
    case 'PROMPT_PACKAGE_OUTPUT_CONTRACT_UNSUPPORTED':
      return {
        message:
          'Assignment settings changed before generation started. Nothing was sent to the AI. Generate again to use the current settings.',
      };
    case 'PROMPT_PACKAGE_SOURCE_NOT_CANONICAL':
      return {
        message:
          'The lesson source changed before generation started. Nothing was sent to the AI. Refresh the page and check the lesson source.',
      };
    case 'generation_in_progress':
      return {
        message:
          'This assignment is already being generated. Wait for it to finish, then refresh the page.',
      };
  }
  if (code === 'generation_outcome_unknown' || apiError?.status === 500)
    return {
      message: `Generation ended without an assignment. This attempt may have been charged.${reference}`,
      next: 'again',
    };
  return { message: error instanceof Error ? error.message : 'Unable to generate draft.' };
}
