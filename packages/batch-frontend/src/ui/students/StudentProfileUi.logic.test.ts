import { describe, expect, it } from 'vitest';

import type { ProfileRevisionSummaryResponse, StudentProfileCandidate } from '../../utils/api';
import {
  buildCreateStudentPayload,
  buildProfileDraftDiff,
  buildStarterProfileInput,
  CREATE_STUDENT_NAME_REQUIRED_MESSAGE,
  describeRevisionOrigin,
  formatCandidateSectionLabel,
  formatCandidateStateLabel,
  getActionableDraftRevisions,
  groupVisibleCandidatesBySection,
  INITIAL_CREATE_STUDENT_FORM,
  isSelectableForPromotion,
  type ProfileCandidateFilter,
} from './StudentProfileUi.logic';

function candidateForFilter(
  id: string,
  status: StudentProfileCandidate['status'],
  reviewState: StudentProfileCandidate['reviewState'],
): StudentProfileCandidate {
  return {
    id,
    studentId: `student-${id}`,
    status,
    reviewState,
    targetSection: 'learning_preferences_study_habits',
    proposedFact: id,
    approvedFactText: status === 'approved' || status === 'promoted' ? id : null,
    category: 'study_preferences',
    sourceSummary: null,
    authority: null,
    confidence: null,
    evidence: [],
    sourceSnapshotId: null,
    sourceLessonMemoryIds: [],
    reviewerId: null,
    reviewerNote: null,
    reviewedAt: null,
    promotedRevisionId: status === 'promoted' ? 'revision-1' : null,
    promotedAt: status === 'promoted' ? '' : null,
    supersededById: null,
    createdAt: '',
    updatedAt: '',
  };
}

describe('StudentProfileUi logic', () => {
  it('builds a deterministic profile draft diff from changed structured fields', () => {
    const diff = buildProfileDraftDiff({
      base: {
        ...INITIAL_CREATE_STUDENT_FORM,
        overallLevel: 'B1',
        primaryGoals: 'Speak more clearly at work.',
        communicationContexts: '',
        interestsAndUsefulThemes: 'Travel',
        stableStrengths: '',
        persistentChallenges: 'Articles',
        studyPreferences: '',
        durableConstraints: 'Mostly studies on mobile.',
        teacherNotes: '',
      },
      draft: {
        ...INITIAL_CREATE_STUDENT_FORM,
        overallLevel: 'B1+',
        primaryGoals: 'Speak more clearly at work.',
        communicationContexts: 'Client calls',
        interestsAndUsefulThemes: '',
        stableStrengths: '',
        persistentChallenges: 'Articles',
        studyPreferences: '',
        durableConstraints: 'Mostly studies on mobile.',
        teacherNotes: '',
      },
    });

    expect(diff).toEqual([
      {
        key: 'overallLevel',
        label: 'Current Level',
        before: 'B1',
        after: 'B1+',
        changeType: 'changed',
        beforeLines: [{ text: 'B1', changeType: 'removed' }],
        afterLines: [{ text: 'B1+', changeType: 'added' }],
      },
      {
        key: 'communicationContexts',
        label: 'Communication Contexts',
        before: '',
        after: 'Client calls',
        changeType: 'added',
        beforeLines: [],
        afterLines: [{ text: 'Client calls', changeType: 'added' }],
      },
      {
        key: 'interestsAndUsefulThemes',
        label: 'Interests & Useful Themes',
        before: 'Travel',
        after: '',
        changeType: 'removed',
        beforeLines: [{ text: 'Travel', changeType: 'removed' }],
        afterLines: [],
      },
    ]);
  });

  it('builds a student-owned payload and ignores legacy advanced fields', () => {
    const result = buildCreateStudentPayload({
      ...INITIAL_CREATE_STUDENT_FORM,
      student: 'Alex',
      profileId: 'profile-alt.md',
      colorPreset: 'legacy-color',
      accentPreference: 'legacy-accent',
      manifestPreset: 'lesson-manifest',
    } as never);

    expect(result.validationError).toBeUndefined();
    expect(result.payload).toEqual({
      student: 'Alex',
    });
    expect(result.starterProfile).toEqual({
      starterProfile: undefined,
      hasAnyValue: false,
    });
  });

  it('builds a partial canonical starter-profile payload', () => {
    const result = buildCreateStudentPayload({
      ...INITIAL_CREATE_STUDENT_FORM,
      student: 'Mira',
      overallLevel: 'B1',
      primaryGoals: 'Speak more clearly at work.',
      stableStrengths: 'Prepared and curious.',
      durableConstraints: 'Mostly studies on mobile.',
    });

    expect(result.validationError).toBeUndefined();
    expect(result.payload).toEqual({
      student: 'Mira',
      starterProfile: {
        overallLevel: 'B1',
        primaryGoals: 'Speak more clearly at work.',
        stableStrengths: 'Prepared and curious.',
        durableConstraints: 'Mostly studies on mobile.',
      },
    });
    expect(result.starterProfile).toEqual({
      starterProfile: {
        overallLevel: 'B1',
        primaryGoals: 'Speak more clearly at work.',
        stableStrengths: 'Prepared and curious.',
        durableConstraints: 'Mostly studies on mobile.',
      },
      hasAnyValue: true,
    });
  });

  it('reports the same validation messages as the workspace UI', () => {
    expect(
      buildCreateStudentPayload({
        ...INITIAL_CREATE_STUDENT_FORM,
        student: '   ',
      }).validationError,
    ).toBe(CREATE_STUDENT_NAME_REQUIRED_MESSAGE);

    expect(
      buildCreateStudentPayload({
        ...INITIAL_CREATE_STUDENT_FORM,
        student: 'Mira',
        primaryGoals: 'Speak more clearly at work.',
      }).validationError,
    ).toBeUndefined();
  });

  it('trims starter profile values consistently', () => {
    expect(
      buildStarterProfileInput({
        ...INITIAL_CREATE_STUDENT_FORM,
        overallLevel: ' B1 ',
        primaryGoals: ' Speak more clearly at work. ',
        communicationContexts: ' CSM with intl clients. ',
        interestsAndUsefulThemes: ' Travel and books. ',
        persistentChallenges: ' Needs clearer tense control. ',
        studyPreferences: ' Prefers structured review blocks. ',
        teacherNotes: '  ',
      }),
    ).toEqual({
      starterProfile: {
        overallLevel: 'B1',
        primaryGoals: 'Speak more clearly at work.',
        communicationContexts: 'CSM with intl clients.',
        interestsAndUsefulThemes: 'Travel and books.',
        persistentChallenges: 'Needs clearer tense control.',
        studyPreferences: 'Prefers structured review blocks.',
      },
      hasAnyValue: true,
    });
  });

  it('formats candidate labels consistently with the workspace UI', () => {
    expect(formatCandidateSectionLabel('work_communication_context')).toBe(
      'Work and communication context',
    );
    expect(
      formatCandidateStateLabel({
        status: 'approved',
        reviewState: 'approved',
      } as StudentProfileCandidate),
    ).toBe('Approved, not yet promoted');
  });

  it('groups visible candidates by section and promotion readiness', () => {
    const filter: ProfileCandidateFilter = 'approved';
    const candidates = [
      {
        id: 'candidate-pending',
        studentId: 'student-pending',
        status: 'pending_review',
        reviewState: 'unreviewed',
        targetSection: 'work_communication_context',
        proposedFact: 'A',
        approvedFactText: null,
        category: 'work_context',
        sourceSummary: null,
        authority: null,
        confidence: null,
        evidence: [],
        sourceSnapshotId: null,
        sourceLessonMemoryIds: [],
        reviewerId: null,
        reviewerNote: null,
        reviewedAt: null,
        promotedRevisionId: null,
        promotedAt: null,
        supersededById: null,
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 'candidate-approved',
        studentId: 'student-approved',
        status: 'approved',
        reviewState: 'approved',
        targetSection: 'learning_preferences_study_habits',
        proposedFact: 'B',
        approvedFactText: 'B',
        category: 'study_preferences',
        sourceSummary: null,
        authority: null,
        confidence: null,
        evidence: [],
        sourceSnapshotId: null,
        sourceLessonMemoryIds: [],
        reviewerId: null,
        reviewerNote: null,
        reviewedAt: null,
        promotedRevisionId: null,
        promotedAt: null,
        supersededById: null,
        createdAt: '',
        updatedAt: '',
      },
    ] as StudentProfileCandidate[];

    expect(groupVisibleCandidatesBySection(candidates, filter)).toEqual([
      [
        'learning_preferences_study_habits',
        [
          {
            id: 'candidate-approved',
            studentId: 'student-approved',
            status: 'approved',
            reviewState: 'approved',
            targetSection: 'learning_preferences_study_habits',
            proposedFact: 'B',
            approvedFactText: 'B',
            category: 'study_preferences',
            sourceSummary: null,
            authority: null,
            confidence: null,
            evidence: [],
            sourceSnapshotId: null,
            sourceLessonMemoryIds: [],
            reviewerId: null,
            reviewerNote: null,
            reviewedAt: null,
            promotedRevisionId: null,
            promotedAt: null,
            supersededById: null,
            createdAt: '',
            updatedAt: '',
          },
        ],
      ],
    ]);
    expect(isSelectableForPromotion(candidates[1] as StudentProfileCandidate)).toBe(true);
    expect(isSelectableForPromotion(candidates[0] as StudentProfileCandidate)).toBe(false);
  });

  it('filters profile candidates by exact review view', () => {
    const candidates = [
      candidateForFilter('candidate-pending', 'pending_review', 'unreviewed'),
      candidateForFilter('candidate-approved', 'approved', 'approved'),
      candidateForFilter('candidate-deferred', 'pending_review', 'deferred'),
      candidateForFilter('candidate-rejected', 'rejected', 'rejected'),
      candidateForFilter('candidate-promoted', 'promoted', 'approved'),
    ];

    const idsFor = (filter: ProfileCandidateFilter) =>
      groupVisibleCandidatesBySection(candidates, filter).flatMap(([, items]) =>
        items.map((candidate) => candidate.id),
      );

    expect(idsFor('all')).toEqual([
      'candidate-pending',
      'candidate-approved',
      'candidate-deferred',
      'candidate-rejected',
      'candidate-promoted',
    ]);
    expect(idsFor('pending')).toEqual(['candidate-pending']);
    expect(idsFor('reviewed')).toEqual([
      'candidate-approved',
      'candidate-deferred',
      'candidate-rejected',
      'candidate-promoted',
    ]);
    expect(idsFor('approved')).toEqual(['candidate-approved']);
    expect(idsFor('deferred')).toEqual(['candidate-deferred']);
    expect(idsFor('rejected')).toEqual(['candidate-rejected']);
    expect(idsFor('promoted')).toEqual(['candidate-promoted']);
  });
});

describe('profile revision lineage', () => {
  const revision = (
    versionNumber: number,
    overrides: Partial<ProfileRevisionSummaryResponse> = {},
  ): ProfileRevisionSummaryResponse => ({
    id: `r${versionNumber}`,
    studentId: 'student-1',
    contentHash: `hash-${versionNumber}`,
    source: 'update',
    status: 'deprecated',
    versionNumber,
    versionLabel: `v${versionNumber}`,
    createdAt: '2026-07-01T00:00:00.000Z',
    createdBy: null,
    restoredFromRevisionId: null,
    baseActiveRevisionId: null,
    baseActiveRevisionKnown: false,
    ...overrides,
  });

  it('treats only drafts newer than the active version as waiting', () => {
    const revisions = [
      revision(4, { status: 'draft' }),
      revision(3, { status: 'active' }),
      revision(2, { status: 'draft' }),
    ];
    const profile = {
      studentId: 'student-1',
      content: '',
      currentRevisionId: 'r3',
      activeRevisionId: 'r3',
      updatedAt: null,
    };
    expect(getActionableDraftRevisions({ profile, revisions }).map(({ id }) => id)).toEqual(['r4']);
    expect(getActionableDraftRevisions({ profile: null, revisions })).toHaveLength(2);
  });

  it('describes recorded origins and omits an unknown source', () => {
    const revisions = [revision(1)];
    expect(
      describeRevisionOrigin(
        revision(2, { source: 'restore', restoredFromRevisionId: 'r1' }),
        revisions,
      ),
    ).toBe('Restored from v1');
    expect(
      describeRevisionOrigin(
        revision(2, { source: 'restore', restoredFromRevisionId: 'missing' }),
        revisions,
      ),
    ).toBe('Restored');
    expect(describeRevisionOrigin(revision(2, { source: 'automatic_maintenance' }), [])).toBe(
      'Automatic update',
    );
    expect(
      describeRevisionOrigin(revision(2, { source: 'future_source' as never }), []),
    ).toBeNull();
  });
});
