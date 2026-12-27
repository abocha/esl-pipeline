import { ProductButton } from '../system/ProductButton';

export interface ProfileDecisionsProps {
  draft: { label: string; detail: string; count: number } | null;
  pendingCount: number;
  deferredCount: number;
  approvedCount: number;
  loadedCount: number;
  /** Suggestions the server holds; more than `loadedCount` means older ones are not counted here. */
  totalCount: number;
  olderUnavailable: boolean;
  olderLoading: boolean;
  suggestionsUnavailable: boolean;
  suggestionsLoading: boolean;
  /** Why opening a draft is blocked, or null when it is available. */
  draftBlockedReason: string | null;
  busy: boolean;
  onReviewDraft: () => void;
  onReviewPending: () => void;
  onReviewApproved: () => void;
  onViewAll: () => void;
  onRetrySuggestions: () => void;
}

/**
 * Profile work waiting on the tutor. Renders nothing only when every suggestion was checked and
 * nothing is waiting.
 */
export function ProfileDecisions({
  draft,
  pendingCount,
  deferredCount,
  approvedCount,
  loadedCount,
  totalCount,
  olderUnavailable,
  olderLoading,
  suggestionsUnavailable,
  suggestionsLoading,
  draftBlockedReason,
  busy,
  onReviewDraft,
  onReviewPending,
  onReviewApproved,
  onViewAll,
  onRetrySuggestions,
}: ProfileDecisionsProps) {
  const countsTruncated = totalCount > loadedCount;
  const anyWaiting = Boolean(draft || pendingCount || approvedCount);
  if (!anyWaiting && !countsTruncated && !suggestionsUnavailable) return null;
  const canRetry = suggestionsUnavailable || olderUnavailable;
  const count = (value: number, singular: string, plural: string) =>
    `${value}${countsTruncated ? '+' : ''} ${value === 1 && !countsTruncated ? singular : plural}`;

  return (
    <section className="student-v2-decisions" aria-labelledby="profile-decisions-title">
      <h3 id="profile-decisions-title">
        {anyWaiting ? 'Waiting for your decision' : 'Profile suggestions'}
      </h3>
      <ul>
        {draft ? (
          <li>
            <div>
              <strong>
                {draft.count === 1
                  ? `Draft ${draft.label} is not active yet`
                  : `${draft.count} profile drafts are not active yet`}
              </strong>
              <p>{draftBlockedReason ?? draft.detail}</p>
            </div>
            <ProductButton
              variant="secondary"
              disabled={busy || draftBlockedReason !== null}
              onClick={onReviewDraft}
            >
              {draft.count === 1 ? 'Review draft' : `Review draft ${draft.label}`}
            </ProductButton>
          </li>
        ) : null}
        {pendingCount > 0 ? (
          <li>
            <div>
              <strong>
                {count(pendingCount, 'suggestion to review', 'suggestions to review')}
              </strong>
              {deferredCount > 0 ? (
                <p>
                  {deferredCount}
                  {countsTruncated ? '+' : ''} more deferred
                </p>
              ) : null}
            </div>
            <ProductButton variant="secondary" disabled={busy} onClick={onReviewPending}>
              Review suggestions
            </ProductButton>
          </li>
        ) : null}
        {approvedCount > 0 ? (
          <li>
            <div>
              <strong>
                {count(
                  approvedCount,
                  'approved suggestion not applied yet',
                  'approved suggestions not applied yet',
                )}
              </strong>
            </div>
            <ProductButton variant="secondary" disabled={busy} onClick={onReviewApproved}>
              View approved
            </ProductButton>
          </li>
        ) : null}
        {suggestionsUnavailable || countsTruncated ? (
          <li>
            <div>
              <strong>
                {suggestionsUnavailable
                  ? 'Profile suggestions could not be refreshed'
                  : olderUnavailable
                    ? 'Older suggestions could not be loaded'
                    : olderLoading
                      ? 'Loading older suggestions'
                      : 'Older suggestions are not included'}
              </strong>
              {countsTruncated ? (
                <p>
                  Latest {loadedCount} of {totalCount} loaded.
                </p>
              ) : null}
            </div>
            {canRetry || !olderLoading ? (
              <ProductButton
                variant="secondary"
                busy={canRetry && (suggestionsLoading || olderLoading)}
                onClick={canRetry ? onRetrySuggestions : onViewAll}
              >
                {canRetry ? 'Retry suggestions' : 'View suggestions'}
              </ProductButton>
            ) : null}
          </li>
        ) : null}
      </ul>
    </section>
  );
}
