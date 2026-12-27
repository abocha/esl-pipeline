import { ProductButton } from '../system/ProductButton';

export interface ProfileDecisionsProps {
  draft: { label: string; detail: string; count: number } | null;
  pendingCount: number;
  deferredCount: number;
  approvedCount: number;
  countsTruncated: boolean;
  suggestionsUnavailable: boolean;
  suggestionsLoading: boolean;
  /** Why opening a draft is blocked, or null when it is available. */
  draftBlockedReason: string | null;
  busy: boolean;
  onReviewDraft: () => void;
  onReviewPending: () => void;
  onReviewApproved: () => void;
  onRetrySuggestions: () => void;
}

/** Profile work waiting on the tutor. Renders nothing when nothing is waiting. */
export function ProfileDecisions({
  draft,
  pendingCount,
  deferredCount,
  approvedCount,
  countsTruncated,
  suggestionsUnavailable,
  suggestionsLoading,
  draftBlockedReason,
  busy,
  onReviewDraft,
  onReviewPending,
  onReviewApproved,
  onRetrySuggestions,
}: ProfileDecisionsProps) {
  if (!draft && !pendingCount && !approvedCount && !suggestionsUnavailable) return null;
  const count = (value: number, singular: string, plural: string) =>
    `${value}${countsTruncated ? '+' : ''} ${value === 1 && !countsTruncated ? singular : plural}`;

  return (
    <section className="student-v2-decisions" aria-labelledby="profile-decisions-title">
      <h3 id="profile-decisions-title">Waiting for your decision</h3>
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
        {suggestionsUnavailable ? (
          <li>
            <div>
              <strong>Profile suggestions could not be refreshed</strong>
            </div>
            <ProductButton
              variant="secondary"
              busy={suggestionsLoading}
              onClick={onRetrySuggestions}
            >
              Retry suggestions
            </ProductButton>
          </li>
        ) : null}
      </ul>
    </section>
  );
}
