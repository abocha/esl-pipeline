import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { StudentProfileCandidate } from '../../utils/api';
import { StudioV2Provider } from '../studio-v2/StudioV2Context';
import { ProfileCandidatesPanel } from './ProfileCandidatesPanel';
import {
  PROFILE_CANDIDATE_APPROVED_FILTER,
  type ProfileCandidateFilter,
} from './StudentProfileUi.logic';

const NOW = '2026-04-20T09:00:00.000Z';

function profileCandidate(
  id: string,
  status: StudentProfileCandidate['status'],
  reviewState: StudentProfileCandidate['reviewState'],
  approvedFactText: string | null,
): StudentProfileCandidate {
  return {
    id,
    studentId: 'student-default',
    proposedFact: approvedFactText ?? 'Uses English with product and engineering teams at work.',
    approvedFactText,
    category: 'study_preferences',
    targetSection: 'learning_preferences_study_habits',
    sourceSummary: 'Consistent request across recent assignments.',
    authority: 'teacher_confirmed',
    confidence: 'high',
    evidence: [
      {
        quote: 'Please include review tasks so I do not forget old material.',
        speakerRole: 'student',
        transcriptSpan: '00:31-00:35',
        evidenceNote: 'Direct study preference.',
        sourceKind: 'student_memory_snapshot',
        sourceArtifactId: 'snapshot-1',
      },
    ],
    sourceSnapshotId: 'snapshot-1',
    sourceLessonMemoryIds: ['lesson-1'],
    status,
    reviewState,
    reviewerId: 'user-1',
    reviewerNote: null,
    reviewedAt: NOW,
    promotedRevisionId: status === 'promoted' ? 'revision-active' : null,
    promotedAt: status === 'promoted' ? NOW : null,
    supersededById: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function renderProfileCandidatesPanel(options: {
  studioV2?: boolean;
  candidates?: StudentProfileCandidate[];
  error?: string;
  total?: number;
  olderFailed?: boolean;
  olderLoading?: boolean;
  onRefreshCandidates?: () => void;
  filter?: ProfileCandidateFilter;
  selectedCandidateIds?: string[];
  onPromoteProfileCandidates?: () => void | Promise<void>;
}) {
  function Harness() {
    const [profileCandidateFilter, setProfileCandidateFilter] = useState<ProfileCandidateFilter>(
      options.filter ?? 'pending',
    );
    const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>(
      options.selectedCandidateIds ?? [],
    );
    const [profileCandidateDrafts, setProfileCandidateDrafts] = useState<
      Record<string, { approvedFactText: string; reviewerNote: string }>
    >({});

    return (
      <ProfileCandidatesPanel
        selectedStudentId="student-default"
        profileCandidates={
          options.candidates ?? [
            profileCandidate(
              'candidate-pending',
              'pending_review',
              'unreviewed',
              'Uses English with product and engineering teams at work.',
            ),
            profileCandidate(
              'candidate-approved',
              'approved',
              'approved',
              'Prefers structured homework with built-in review blocks.',
            ),
          ]
        }
        profileCandidatesLoading={false}
        profileCandidatesError={options.error ?? null}
        profileCandidatesTotal={options.total}
        olderCandidatesFailed={options.olderFailed}
        olderCandidatesLoading={options.olderLoading}
        profileCandidateFilter={profileCandidateFilter}
        setProfileCandidateFilter={setProfileCandidateFilter}
        profileCandidateAction={null}
        profileCandidateDrafts={profileCandidateDrafts}
        updateProfileCandidateDraft={(candidateId, patch) =>
          setProfileCandidateDrafts((current) => ({
            ...current,
            [candidateId]: {
              approvedFactText:
                patch.approvedFactText ?? current[candidateId]?.approvedFactText ?? '',
              reviewerNote: patch.reviewerNote ?? current[candidateId]?.reviewerNote ?? '',
            },
          }))
        }
        selectedCandidateIds={selectedCandidateIds}
        setSelectedCandidateIds={setSelectedCandidateIds}
        profileCandidatePromotionNote=""
        setProfileCandidatePromotionNote={() => {}}
        profileCandidatePromotionBusy={false}
        profileCandidatePromotionError={null}
        profileCandidatePromotionSuccess={null}
        onRefreshCandidates={options.onRefreshCandidates ?? (() => {})}
        onPromoteProfileCandidates={options.onPromoteProfileCandidates ?? (() => {})}
        onReviewProfileCandidate={() => {}}
      />
    );
  }

  return render(
    <StudioV2Provider enabled={options.studioV2 ?? false}>
      <Harness />
    </StudioV2Provider>,
  );
}

describe('ProfileCandidatesPanel', () => {
  it('keeps saved suggestion wording distinct from an unapproved edit in v2', async () => {
    const user = userEvent.setup();
    const candidate = profileCandidate('pending', 'pending_review', 'unreviewed', null);
    renderProfileCandidatesPanel({
      studioV2: true,
      candidates: [{ ...candidate, sourceLessonTitle: 'Workplace conversations' }],
    });
    await user.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('Workplace conversations')).toBeTruthy();
    expect(screen.getByText('Supporting excerpts')).toBeTruthy();
    expect(screen.queryByText('Snapshot:')).toBeNull();
    expect(screen.queryByText('student_memory_snapshot', { exact: false })).toBeNull();
    const wording = screen.getByLabelText('Wording to approve');
    fireEvent.change(wording, { target: { value: 'My edited suggestion' } });
    await user.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.getByText(candidate.proposedFact)).toBeTruthy();
    expect(screen.getByText('Unsaved edit')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Details' }));
    expect((screen.getByLabelText('Wording to approve') as HTMLTextAreaElement).value).toBe(
      'My edited suggestion',
    );
  });
  it('counts suggestions by state in v2 and offers a reload instead of counts after a failure', () => {
    const { unmount } = renderProfileCandidatesPanel({ studioV2: true });
    expect(screen.getByRole('button', { name: 'Pending 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Approved 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Applied 0' })).toBeTruthy();
    unmount();

    renderProfileCandidatesPanel({ studioV2: true, candidates: [], error: 'Unavailable' });
    expect(screen.getByRole('alert').textContent).toBe('Unavailable');
    expect(screen.getByRole('button', { name: 'Pending' })).toBeTruthy();
    expect(screen.queryByText('No suggestions waiting for review.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reload suggestions' })).toBeTruthy();
  });
  it('limits its claims to the loaded part and keeps that part usable in v2', async () => {
    const user = userEvent.setup();
    const onRefreshCandidates = vi.fn();
    const candidates = [profileCandidate('approved', 'approved', 'approved', 'Approved wording.')];
    const { unmount } = renderProfileCandidatesPanel({
      studioV2: true,
      candidates,
      total: 60,
      olderFailed: true,
      onRefreshCandidates,
    });
    expect(screen.getByText('0 awaiting review in the latest 1')).toBeTruthy();
    expect(screen.getByText('None of the latest 1 match this filter.')).toBeTruthy();
    expect(screen.queryByText('No suggestions waiting for review.')).toBeNull();
    expect(
      screen.getByText(
        'Showing the latest 1 of 60 suggestions. Older suggestions could not be loaded.',
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Reload suggestions' }));
    expect(onRefreshCandidates).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Approved 1+' }));
    expect(screen.getByText('Approved wording.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Select all approved' })).toBeTruthy();
    unmount();

    const loading = renderProfileCandidatesPanel({
      studioV2: true,
      candidates,
      total: 60,
      olderLoading: true,
    });
    expect(
      screen.getByText('Showing the latest 1 of 60 suggestions. Loading older ones…'),
    ).toBeTruthy();
    expect(screen.getByText('None of the latest 1 match this filter.')).toBeTruthy();
    loading.unmount();

    renderProfileCandidatesPanel({ studioV2: true, candidates, total: 260 });
    expect(
      screen.getByText('Showing the latest 1 of 260 suggestions. Older ones are not loaded.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reload suggestions' })).toBeNull();
  });
  it('does not claim an empty review or promotion queue when candidates could not load', () => {
    renderProfileCandidatesPanel({
      candidates: [],
      filter: 'approved',
      error: 'Candidates unavailable',
    });
    expect(screen.getByText('Candidates unavailable')).toBeTruthy();
    expect(screen.queryByText(/No approved profile candidates/)).toBeNull();
    expect(screen.queryByText(/0 approved candidate/)).toBeNull();
    expect(screen.queryByText(/0 awaiting review/)).toBeNull();
  });
  it('labels extraction time explicitly when the lesson occurrence date is unknown', async () => {
    const user = userEvent.setup();
    renderProfileCandidatesPanel({
      candidates: [
        {
          ...profileCandidate('candidate-unknown-date', 'pending_review', 'unreviewed', null),
          sourceLessonStartedAt: null,
          provenance: {
            sourceLessonGeneratedAt: NOW,
            sourceLessonChronology: 'memory_generated_at_fallback',
          },
        },
      ],
    });
    await user.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('Extraction date (lesson date unknown):')).toBeTruthy();
    expect(screen.queryByText('Confidence:')).toBeNull();
  });
  it('filters approved candidates without showing promoted candidates in the approved queue', async () => {
    const user = userEvent.setup();
    renderProfileCandidatesPanel({
      candidates: [
        profileCandidate(
          'candidate-approved',
          'approved',
          'approved',
          'Prefers structured homework with built-in review blocks.',
        ),
        profileCandidate(
          'candidate-promoted',
          'promoted',
          'approved',
          'Uses role-play to prepare for client calls.',
        ),
      ],
      filter: PROFILE_CANDIDATE_APPROVED_FILTER,
    });

    expect(
      screen.getByText(/Prefers structured homework with built-in review blocks\./i),
    ).toBeTruthy();
    expect(screen.queryByText(/Uses role-play to prepare for client calls\./i)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Promoted' }));

    expect(screen.getByText(/Uses role-play to prepare for client calls\./i)).toBeTruthy();
  });

  it('promotes only explicitly selected approved candidates', async () => {
    const user = userEvent.setup();
    const onPromoteProfileCandidates = vi.fn();
    renderProfileCandidatesPanel({
      filter: PROFILE_CANDIDATE_APPROVED_FILTER,
      selectedCandidateIds: ['candidate-approved'],
      onPromoteProfileCandidates,
    });

    fireEvent.change(screen.getByLabelText(/Promotion Note/i), {
      target: { value: 'Promote the verified study habits.' },
    });
    await user.click(screen.getByRole('button', { name: /Generate Draft Revision/i }));

    expect(onPromoteProfileCandidates).toHaveBeenCalledTimes(1);
  });
});
