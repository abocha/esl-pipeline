import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StudioV2Provider } from '../studio-v2/StudioV2Context';
import { StudentLearningPage } from './StudentLearningPage';

const apiMocks = vi.hoisted(() => ({
  activateProfileRevision: vi.fn(),
  approveStudentProfileCandidate: vi.fn(),
  deferStudentProfileCandidate: vi.fn(),
  getProfileContent: vi.fn(),
  getProfileRevision: vi.fn(),
  getStudentLearningSurface: vi.fn(),
  getStudentMemoryHealth: vi.fn(),
  getStudentMemoryOverview: vi.fn(),
  initializeStudentProfileDraft: vi.fn(),
  listProfileRevisions: vi.fn(),
  listProfileChanges: vi.fn(),
  undoProfileChange: vi.fn(),
  listStudentProfileCandidates: vi.fn(),
  promoteStudentProfileCandidates: vi.fn(),
  refreshProfileDraftFromApprovedCandidates: vi.fn(),
  rejectStudentProfileCandidate: vi.fn(),
  restoreProfileRevision: vi.fn(),
  saveProfileDraftRevision: vi.fn(),
  upsertProfileContent: vi.fn(),
}));

const useStudentAreaContextMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/api', () => apiMocks);

vi.mock('./LearningLessonContext', () => ({ LearningLessonContext: () => null }));

vi.mock('./StudentAreaContext', () => ({
  useStudentAreaContext: useStudentAreaContextMock,
}));

vi.mock('./ProfileCandidatesPanel', () => ({
  ProfileCandidatesPanel: (props: {
    profileCandidates: { id: string; status?: string }[];
    selectedCandidateIds: string[];
    profileCandidatesError: string | null;
    profileCandidatePromotionSuccess: string | null;
    profileCandidateDrafts: Record<string, { reviewerNote: string }>;
    updateProfileCandidateDraft: (id: string, patch: { reviewerNote: string }) => void;
    setSelectedCandidateIds: (next: string[] | ((current: string[]) => string[])) => void;
    onPromoteProfileCandidates: () => void | Promise<void>;
    onReviewProfileCandidate: (
      candidate: { id: string; status?: string },
      action: 'approve' | 'reject' | 'defer',
    ) => void | Promise<void>;
  }) => (
    <div>
      Profile candidates panel:{' '}
      {props.profileCandidates.map((candidate) => candidate.id).join(', ')}
      <div>{props.selectedCandidateIds.length} selected for draft revision generation</div>
      {props.profileCandidatesError ? <p>Panel error: {props.profileCandidatesError}</p> : null}
      {props.profileCandidates.map((candidate) => (
        <div key={candidate.id}>
          {candidate.status === 'approved' ? (
            <button
              type="button"
              onClick={() =>
                props.setSelectedCandidateIds((current) =>
                  current.includes(candidate.id) ? current : [...current, candidate.id],
                )
              }
            >
              Select {candidate.id}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void props.onReviewProfileCandidate(candidate, 'reject')}
          >
            Reject {candidate.id}
          </button>
          <input
            aria-label={`Note ${candidate.id}`}
            value={props.profileCandidateDrafts[candidate.id]?.reviewerNote ?? ''}
            onChange={(event) =>
              props.updateProfileCandidateDraft(candidate.id, { reviewerNote: event.target.value })
            }
          />
        </div>
      ))}
      <button type="button" onClick={() => void props.onPromoteProfileCandidates()}>
        Generate Draft Revision
      </button>
      {props.profileCandidatePromotionSuccess ? (
        <p>{props.profileCandidatePromotionSuccess}</p>
      ) : null}
    </div>
  ),
}));

const NOW = '2026-04-22T10:00:00.000Z';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

function seedLearningPageMocks() {
  apiMocks.listProfileChanges.mockResolvedValue({
    studentId: 'student-alex',
    activeRevisionId: 'revision-active-1',
    items: [],
    nextCursor: null,
  });
  apiMocks.getProfileContent.mockResolvedValue({
    studentId: 'student-alex',
    label: 'Alex',
    content: '# Foundational Profile',
    structuredContent: {
      schemaVersion: 'foundational_profile_v1',
      overallLevel: 'B1',
      primaryGoals: ['Lead standups clearly.'],
      communicationContexts: ['Team updates'],
      interestsAndUsefulThemes: ['Product work'],
      stableStrengths: ['High motivation'],
      persistentChallenges: ['Article usage'],
      studyPreferences: ['Short practical review loops'],
      durableConstraints: ['Limited evening time'],
      teacherNotes: 'Responds well to practical speaking tasks.',
    },
    currentRevisionId: 'revision-active-1',
    activeRevisionId: 'revision-active-1',
    updatedAt: NOW,
  });

  apiMocks.getProfileRevision.mockResolvedValue({
    id: 'revision-active-1',
    studentId: 'student-alex',
    contentHash: 'hash-1',
    source: 'update',
    status: 'active',
    versionNumber: 1,
    versionLabel: 'v1',
    activatedAt: NOW,
    deprecatedAt: null,
    createdAt: NOW,
    createdBy: 'teacher-1',
    restoredFromRevisionId: null,
    baseActiveRevisionId: null,
    baseActiveRevisionKnown: false,
    content: '# Foundational Profile',
    structuredContent: {
      schemaVersion: 'foundational_profile_v1',
      overallLevel: 'B1',
      primaryGoals: ['Lead standups clearly.'],
      communicationContexts: ['Team updates'],
      interestsAndUsefulThemes: ['Product work'],
      stableStrengths: ['High motivation'],
      persistentChallenges: ['Article usage'],
      studyPreferences: ['Short practical review loops'],
      durableConstraints: ['Limited evening time'],
      teacherNotes: 'Responds well to practical speaking tasks.',
    },
  });

  apiMocks.listProfileRevisions.mockResolvedValue({
    items: [
      {
        id: 'revision-active-1',
        studentId: 'student-alex',
        contentHash: 'hash-1',
        source: 'update',
        status: 'active',
        versionNumber: 1,
        versionLabel: 'v1',
        activatedAt: NOW,
        deprecatedAt: null,
        createdAt: NOW,
        createdBy: 'teacher-1',
        restoredFromRevisionId: null,
        baseActiveRevisionId: null,
        baseActiveRevisionKnown: false,
      },
    ],
    total: 1,
    limit: 25,
    offset: 0,
    order: 'desc',
  });

  apiMocks.getStudentMemoryOverview.mockResolvedValue({
    studentId: 'student-alex',
    latestReadyStudentMemorySnapshot: {
      id: 'snapshot-1',
      studentId: 'student-alex',
      schemaVersion: 'student-memory-snapshot.v1',
      generatedAt: NOW,
      provider: 'openai',
      model: 'gpt-5.4',
      status: 'ready',
      sourceKind: 'student_memory_rollup',
      lessonMemoryEntryIds: ['lesson-1'],
      homeworkMemoryEntryIds: ['homework-1'],
      contentHash: 'snapshot-hash',
      generationNotes: null,
      stableStrengths: [],
      recurringIssues: [],
      activeReviewBacklog: [],
      recentProgress: [],
      personalFacts: [],
      recommendedAssignmentDirections: [],
      unresolvedIssues: [],
      snapshotSummary: 'Recent learner memory summary.',
      supersededById: null,
      supersededAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
    recentReadyLessonMemory: [{ id: 'lesson-1' }],
    recentReadyHomeworkMemory: [],
    unresolvedIssues: [],
  });

  apiMocks.getStudentMemoryHealth.mockResolvedValue(makeMemoryHealth());

  apiMocks.listStudentProfileCandidates.mockResolvedValue({
    items: [],
    total: 0,
    limit: 200,
    offset: 0,
    order: 'desc',
  });

  apiMocks.getStudentLearningSurface.mockImplementation(async (studentId: string) => {
    const [profile, revisions, memory, memoryHealth, candidates] = await Promise.all([
      apiMocks.getProfileContent(studentId),
      apiMocks.listProfileRevisions(studentId, {
        limit: 25,
        offset: 0,
        order: 'desc',
      }),
      apiMocks.getStudentMemoryOverview(studentId, { lessonLimit: 3, homeworkLimit: 2 }),
      apiMocks.getStudentMemoryHealth(studentId),
      apiMocks.listStudentProfileCandidates(studentId, { limit: 200, offset: 0, order: 'desc' }),
    ]);
    return {
      profile,
      revisions,
      memory,
      memoryHealth,
      candidates,
    };
  });

  apiMocks.initializeStudentProfileDraft.mockResolvedValue({
    draftRevisionId: 'revision-draft-empty-1',
    studentId: 'student-alex',
    draftRevision: {
      id: 'revision-draft-empty-1',
      studentId: 'student-alex',
      contentHash: 'hash-empty-1',
      source: 'create',
      status: 'draft',
      versionNumber: 1,
      versionLabel: 'v1',
      activatedAt: null,
      deprecatedAt: null,
      createdAt: NOW,
      createdBy: 'teacher-1',
      restoredFromRevisionId: null,
      baseActiveRevisionId: null,
      baseActiveRevisionKnown: false,
      content: '# Foundational Profile',
      structuredContent: {
        schemaVersion: 'foundational_profile_v1',
        overallLevel: null,
        primaryGoals: [],
        communicationContexts: [],
        interestsAndUsefulThemes: [],
        stableStrengths: [],
        persistentChallenges: [],
        studyPreferences: [],
        durableConstraints: [],
        teacherNotes: null,
      },
    },
  });
  apiMocks.activateProfileRevision.mockResolvedValue({
    id: 'revision-draft-empty-1',
    studentId: 'student-alex',
    contentHash: 'hash-empty-1',
    source: 'create',
    status: 'active',
    versionNumber: 1,
    versionLabel: 'v1',
    activatedAt: NOW,
    deprecatedAt: null,
    createdAt: NOW,
    createdBy: 'teacher-1',
    restoredFromRevisionId: null,
    baseActiveRevisionId: null,
    baseActiveRevisionKnown: false,
    content: '# Foundational Profile',
    structuredContent: {
      schemaVersion: 'foundational_profile_v1',
      overallLevel: null,
      primaryGoals: [],
      communicationContexts: [],
      interestsAndUsefulThemes: [],
      stableStrengths: [],
      persistentChallenges: [],
      studyPreferences: [],
      durableConstraints: [],
      teacherNotes: null,
    },
  });
}

function renderLearningPage(initialEntry = '/students/student-alex/learning', studioV2 = false) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <StudioV2Provider enabled={studioV2}>
        <StudentLearningPage />
      </StudioV2Provider>
    </MemoryRouter>,
  );
}

function makeMemoryHealth(overrides: Record<string, unknown> = {}) {
  return {
    studentId: 'student-alex',
    latestSnapshot: {
      id: 'snapshot-1',
      status: 'ready',
      generatedAt: NOW,
      strategy: 'incremental_v1_1',
      trigger: 'lesson-memory-ready',
      triggerSourceKind: 'lesson_memory',
      triggerSourceEntryId: 'lesson-1',
      parentSnapshotId: 'snapshot-parent',
      inputTokenEstimate: 18_500,
      outputTokenEstimate: null,
      promptByteLength: 74_000,
      includedLessonMemoryCount: 2,
      includedHomeworkMemoryCount: 1,
      coveredLessonMemoryCount: 9,
      coveredHomeworkMemoryCount: 4,
      contentHash: 'snapshot-hash',
      materialChange: true,
      budgetDecision: { action: 'allow' },
      candidateRefresh: {
        requested: true,
        triggerProfileWorthyStudentFactCount: 2,
        skippedNoProfileWorthyDeltaCount: 0,
      },
    },
    memoryCounts: {
      lesson: {
        ready: { count: 9, capped: false, limit: 500 },
        pending: { count: 1, capped: false, limit: 500 },
        failed: { count: 0, capped: false, limit: 500 },
      },
      homework: {
        ready: { count: 4, capped: false, limit: 500 },
        pending: { count: 0, capped: false, limit: 500 },
        failed: { count: 1, capped: false, limit: 500 },
      },
    },
    latestFailedReason: {
      source: 'homework',
      artifactId: 'homework-failed',
      message: 'Homework memory extraction failed.',
    },
    profileCandidateCounts: {
      pending: 3,
      approved: 2,
      rejected: 1,
      deferred: 4,
    },
    ...overrides,
  };
}

function makeLearningSurface(overrides: Record<string, unknown> = {}) {
  return {
    profile: {
      studentId: 'student-alex',
      label: 'Alex',
      content: '# Foundational Profile',
      structuredContent: {
        schemaVersion: 'foundational_profile_v1',
        overallLevel: 'B1',
        primaryGoals: ['Lead standups clearly.'],
        communicationContexts: ['Team updates'],
        interestsAndUsefulThemes: ['Product work'],
        stableStrengths: ['High motivation'],
        persistentChallenges: ['Article usage'],
        studyPreferences: ['Short practical review loops'],
        durableConstraints: ['Limited evening time'],
        teacherNotes: 'Responds well to practical speaking tasks.',
      },
      currentRevisionId: 'revision-active-1',
      activeRevisionId: 'revision-active-1',
      updatedAt: NOW,
    },
    revisions: {
      items: [
        {
          id: 'revision-active-1',
          studentId: 'student-alex',
          contentHash: 'hash-1',
          source: 'update',
          status: 'active',
          versionNumber: 1,
          versionLabel: 'v1',
          activatedAt: NOW,
          deprecatedAt: null,
          createdAt: NOW,
          createdBy: 'teacher-1',
          restoredFromRevisionId: null,
          baseActiveRevisionId: null,
          baseActiveRevisionKnown: false,
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
      order: 'desc',
    },
    memory: {
      studentId: 'student-alex',
      latestReadyStudentMemorySnapshot: null,
      recentReadyLessonMemory: [],
      recentReadyHomeworkMemory: [],
      unresolvedIssues: [],
    },
    memoryHealth: makeMemoryHealth(),
    candidates: {
      items: [{ id: 'candidate-alex' }],
      total: 1,
      limit: 50,
      offset: 0,
      order: 'desc',
    },
    ...overrides,
  };
}

function makeProfileCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'candidate-alex',
    studentId: 'student-alex',
    proposedFact: 'Uses English for product planning.',
    approvedFactText: 'Uses English for product planning.',
    category: 'work context',
    targetSection: 'work_communication_context',
    sourceSummary: 'Latest student-memory snapshot',
    authority: 'teacher_confirmed',
    confidence: 'high',
    evidence: [],
    sourceSnapshotId: 'snapshot-1',
    sourceLessonMemoryIds: [],
    status: 'approved',
    reviewState: 'approved',
    reviewerId: 'teacher-1',
    reviewerNote: null,
    reviewedAt: NOW,
    promotedRevisionId: null,
    promotedAt: null,
    supersededById: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('StudentLearningPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedLearningPageMocks();
    useStudentAreaContextMock.mockReturnValue({
      student: {
        id: 'student-alex',
        student: 'Alex',
      },
      studentId: 'student-alex',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    });
  });

  it('opens automatic profile updates from the default frontend', async () => {
    const user = userEvent.setup();
    renderLearningPage();
    await user.click(await screen.findByRole('button', { name: 'Automatic updates' }));
    expect(await screen.findByText('No automatic profile updates yet.')).toBeTruthy();
    expect(apiMocks.listProfileChanges).toHaveBeenCalledWith('student-alex', undefined);
  });

  it('keeps a dirty profile and its original active-head baseline when focus and a rejected save reveal a newer version', async () => {
    const user = userEvent.setup();
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    await user.clear(screen.getByLabelText('Teacher Notes'));
    await user.type(screen.getByLabelText('Teacher Notes'), 'My local teaching context');
    const original = makeLearningSurface().profile;
    const newer = {
      ...original,
      currentRevisionId: 'revision-active-2',
      activeRevisionId: 'revision-active-2',
      structuredContent: {
        ...original.structuredContent,
        teacherNotes: 'New background teaching context',
      },
    };
    apiMocks.getProfileContent.mockResolvedValue(newer);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await screen.findByText('Profile updated');
    expect((screen.getByLabelText('Teacher Notes') as HTMLTextAreaElement).value).toBe(
      'My local teaching context',
    );
    const conflict = new Error('The learner profile has changed. Your edits are kept.');
    conflict.name = 'ProfileRevisionConflictApiError';
    apiMocks.upsertProfileContent.mockRejectedValueOnce(conflict);
    await user.click(screen.getByRole('button', { name: 'Save learner profile' }));
    await screen.findByRole('region', { name: 'Compare profile versions' });
    expect(apiMocks.upsertProfileContent).toHaveBeenLastCalledWith(
      'student-alex',
      null,
      expect.objectContaining({ teacherNotes: 'My local teaching context' }),
      { expectedActiveRevisionId: 'revision-active-1' },
    );
    expect((screen.getByLabelText('Teacher Notes') as HTMLTextAreaElement).value).toBe(
      'My local teaching context',
    );
    expect(screen.getByText('New background teaching context')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Keep my edits' }));
    await user.click(screen.getByRole('button', { name: 'Save learner profile' }));
    expect(apiMocks.upsertProfileContent).toHaveBeenLastCalledWith(
      'student-alex',
      null,
      expect.objectContaining({ teacherNotes: 'My local teaching context' }),
      { expectedActiveRevisionId: 'revision-active-2' },
    );
  });

  it('does not save older content over a newer profile after rebased edits are discarded', async () => {
    const user = userEvent.setup();
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    await user.type(screen.getByLabelText('Teacher Notes'), ' Mine');
    const original = makeLearningSurface().profile;
    apiMocks.getProfileContent.mockResolvedValue({
      ...original,
      currentRevisionId: 'revision-active-2',
      activeRevisionId: 'revision-active-2',
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await user.click(await screen.findByRole('button', { name: 'Review changes' }));
    await user.click(await screen.findByRole('button', { name: 'Keep my edits' }));
    await user.click(screen.getByRole('button', { name: 'Cancel editing' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByRole('button', { name: 'Review changes' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.type(screen.getByLabelText('Teacher Notes'), ' Later');
    await user.click(screen.getByRole('button', { name: 'Save learner profile' }));
    expect(apiMocks.upsertProfileContent).toHaveBeenLastCalledWith(
      'student-alex',
      null,
      expect.anything(),
      { expectedActiveRevisionId: 'revision-active-1' },
    );
  });

  it('does not generate a draft from older content after a comparison is kept without saving', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surfaceWithDecisions());
    renderLearningPage(undefined, true);
    await screen.findByRole('button', { name: 'Review draft' });
    apiMocks.getProfileContent.mockResolvedValue({
      ...makeLearningSurface().profile,
      currentRevisionId: 'revision-active-2',
      activeRevisionId: 'revision-active-2',
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await user.click(await screen.findByRole('button', { name: 'Review changes' }));
    await user.click(await screen.findByRole('button', { name: 'Keep my edits' }));
    await user.click(screen.getByRole('button', { name: 'Profile suggestions' }));
    await user.click(screen.getByRole('button', { name: 'Select a1' }));
    await user.click(screen.getByRole('button', { name: 'Generate Draft Revision' }));
    expect(apiMocks.refreshProfileDraftFromApprovedCandidates).not.toHaveBeenCalled();
  });

  it('asks before closing a draft whose compared edits still need saving', async () => {
    const surface = surfaceWithDecisions();
    const draft = { ...surface.revisions.items[0], baseActiveRevisionId: 'head-old' };
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surface);
    apiMocks.getProfileRevision.mockResolvedValueOnce({
      ...draft,
      content: 'draft',
      structuredContent: surface.profile.structuredContent,
    });
    const user = userEvent.setup();
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Review draft' }));
    await user.click(await screen.findByRole('button', { name: 'Keep this draft' }));
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Activate draft' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(screen.getByRole('group', { name: 'Unsaved profile changes' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    // The draft is stale again, so it still cannot be activated without another comparison.
    await user.click(screen.getByRole('button', { name: 'Review draft' }));
    expect(screen.getByRole('button', { name: 'Keep this draft' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Activate draft' })).toBeNull();
  });

  it('keeps suggestion edits when their drawer closes and warns before a reload', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surfaceWithDecisions());
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Profile suggestions' }));
    await user.type(await screen.findByLabelText('Note p1'), 'Check next lesson');
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const reload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(reload);
    expect(reload.defaultPrevented).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Profile suggestions' }));
    expect(screen.getByLabelText<HTMLInputElement>('Note p1').value).toBe('Check next lesson');
  });

  it('keeps unsaved edits when a historical Open or Restore action is requested', async () => {
    const surface = makeLearningSurface();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      revisions: {
        ...surface.revisions,
        items: [
          ...surface.revisions.items,
          {
            ...surface.revisions.items[0],
            id: 'historical-revision',
            status: 'deprecated',
            versionLabel: 'v0',
          },
        ],
      },
    });
    const user = userEvent.setup();
    renderLearningPage();
    await user.type(await screen.findByLabelText('Teacher Notes'), ' Local unsaved note.');
    const notes = (screen.getByLabelText('Teacher Notes') as HTMLTextAreaElement).value;
    const restore = screen.getByRole('button', { name: 'Restore' });
    const open = screen.getByRole('button', { name: 'Open' });
    expect((restore as HTMLButtonElement).disabled).toBe(true);
    expect((open as HTMLButtonElement).disabled).toBe(true);
    await user.click(restore);
    await user.click(open);
    expect(apiMocks.restoreProfileRevision).not.toHaveBeenCalled();
    expect(apiMocks.getProfileRevision).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Teacher Notes') as HTMLTextAreaElement).value).toBe(notes);
  });

  it('ignores a completed save from the previous student after the page changes owner', async () => {
    const user = userEvent.setup();
    const pending = createDeferred<unknown>();
    apiMocks.upsertProfileContent.mockReturnValueOnce(pending.promise);
    const view = renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    await user.type(screen.getByLabelText('Teacher Notes'), ' Alex local note');
    await user.click(screen.getByRole('button', { name: 'Save learner profile' }));
    await waitFor(() => expect(apiMocks.upsertProfileContent).toHaveBeenCalledTimes(1));
    const surface = makeLearningSurface();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      profile: {
        ...surface.profile,
        studentId: 'student-bella',
        currentRevisionId: 'bella-head',
        activeRevisionId: 'bella-head',
        structuredContent: {
          ...surface.profile.structuredContent,
          overallLevel: 'A2',
          teacherNotes: 'Bella teaching context',
        },
      },
      revisions: { ...surface.revisions, items: [] },
    });
    useStudentAreaContextMock.mockReturnValue({
      student: { id: 'student-bella', student: 'Bella' },
      studentId: 'student-bella',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    });
    view.rerender(
      <MemoryRouter>
        <StudioV2Provider enabled>
          <StudentLearningPage />
        </StudioV2Provider>
      </MemoryRouter>,
    );
    await screen.findByText('A2');
    await act(async () => {
      pending.resolve({});
      await pending.promise;
    });
    expect(screen.getByText('A2')).toBeTruthy();
    expect(screen.queryByText('Learner profile saved.')).toBeNull();
    expect(screen.queryByDisplayValue(/Alex local note/)).toBeNull();
  });

  it('requires a newly saved draft after comparing an older durable base instead of blessing its activation', async () => {
    const surface = makeLearningSurface();
    const draft = {
      ...surface.revisions.items[0],
      id: 'draft-old',
      status: 'draft',
      baseActiveRevisionKnown: true,
      baseActiveRevisionId: 'head-old',
      content: 'draft',
      structuredContent: surface.profile.structuredContent,
    };
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      revisions: { ...surface.revisions, items: [...surface.revisions.items, draft] },
    });
    apiMocks.getProfileRevision.mockResolvedValueOnce(draft);
    apiMocks.saveProfileDraftRevision.mockResolvedValueOnce({
      ...draft,
      id: 'draft-new',
      baseActiveRevisionId: 'revision-active-1',
    });
    const user = userEvent.setup();
    renderLearningPage();
    await user.click(await screen.findByRole('button', { name: 'Open' }));
    await screen.findByRole('region', { name: 'Compare profile versions' });
    expect(
      (screen.getByRole('button', { name: 'Activate Draft' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Keep my edits' }));
    expect(
      (screen.getByRole('button', { name: 'Activate Draft' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Save Draft' }));
    await waitFor(() =>
      expect(apiMocks.saveProfileDraftRevision).toHaveBeenCalledWith(
        'student-alex',
        expect.objectContaining({
          expectedActiveRevisionId: 'revision-active-1',
          inheritCandidateLinksFromRevisionId: 'draft-old',
        }),
      ),
    );
    expect(apiMocks.activateProfileRevision).not.toHaveBeenCalled();
  });

  it('shows the v2 profile and memory, and retains all nine fields through edit, cancel and save', async () => {
    const user = userEvent.setup();
    renderLearningPage(undefined, true);
    await screen.findByRole('heading', { name: 'Learner profile' });
    expect(screen.getByText('Recent learner memory summary.')).toBeTruthy();
    expect(screen.getByText('B1').className).toContain('student-v2-level');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Undo/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    const editor = screen.getByRole('dialog', { name: 'Edit profile' });
    expect(within(editor).getAllByRole('textbox')).toHaveLength(9);
    expect(document.activeElement).toBe(screen.getByLabelText('Current Level'));
    await user.clear(screen.getByLabelText('Current Level'));
    await user.type(screen.getByLabelText('Current Level'), 'B2');
    await user.click(screen.getByRole('button', { name: 'Cancel editing' }));
    await user.click(within(editor).getByRole('button', { name: 'Keep editing' }));
    expect((screen.getByLabelText('Current Level') as HTMLInputElement).value).toBe('B2');
    await user.click(within(editor).getByRole('button', { name: 'Close dialog' }));
    await user.click(within(editor).getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('B1')).toBeTruthy();
    expect(apiMocks.upsertProfileContent).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.clear(screen.getByLabelText('Teacher Notes'));
    await user.type(screen.getByLabelText('Teacher Notes'), 'Use practical speaking tasks.');
    await user.click(screen.getByRole('button', { name: 'Save learner profile' }));
    await waitFor(() =>
      expect(apiMocks.upsertProfileContent).toHaveBeenCalledWith(
        'student-alex',
        null,
        expect.objectContaining({
          overallLevel: 'B1',
          primaryGoals: ['Lead standups clearly.'],
          communicationContexts: ['Team updates'],
          interestsAndUsefulThemes: ['Product work'],
          stableStrengths: ['High motivation'],
          persistentChallenges: ['Article usage'],
          studyPreferences: ['Short practical review loops'],
          durableConstraints: ['Limited evening time'],
          teacherNotes: 'Use practical speaking tasks.',
        }),
        { expectedActiveRevisionId: 'revision-active-1' },
      ),
    );
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('opens v2 versions and suggestions in separate dialogs without changing the profile', async () => {
    const user = userEvent.setup();
    const surface = makeLearningSurface();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      candidates: { ...surface.candidates, items: [], total: 0 },
    });
    renderLearningPage(undefined, true);

    await user.click(await screen.findByRole('button', { name: 'Profile versions' }));
    const versions = screen.getByRole('dialog', { name: 'Profile versions' });
    expect(within(versions).getByText('v1')).toBeTruthy();
    expect(within(versions).queryByRole('button', { name: 'Restore' })).toBeNull();
    await user.click(within(versions).getByRole('button', { name: 'Close dialog' }));

    await user.click(screen.getByRole('button', { name: 'Profile suggestions' }));
    const suggestions = screen.getByRole('dialog', { name: 'Profile suggestions' });
    expect(within(suggestions).getByText('No profile suggestions yet.')).toBeTruthy();
    await user.click(within(suggestions).getByRole('button', { name: 'Close dialog' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(apiMocks.restoreProfileRevision).not.toHaveBeenCalled();
    expect(apiMocks.upsertProfileContent).not.toHaveBeenCalled();
  });

  const revisionSummary = (overrides: Record<string, unknown>) => ({
    ...makeLearningSurface().revisions.items[0],
    ...overrides,
  });
  const surfaceWithDecisions = () => {
    const surface = makeLearningSurface();
    return {
      ...surface,
      revisions: {
        ...surface.revisions,
        items: [
          revisionSummary({
            id: 'draft-2',
            versionNumber: 2,
            versionLabel: 'v2',
            status: 'draft',
            source: 'profile_revision_refresh',
            baseActiveRevisionId: 'revision-active-1',
            baseActiveRevisionKnown: true,
          }),
          ...surface.revisions.items,
        ],
        total: 2,
      },
      candidates: {
        ...surface.candidates,
        items: [
          makeProfileCandidate({ id: 'p1', status: 'pending_review', reviewState: 'unreviewed' }),
          makeProfileCandidate({ id: 'p2', status: 'pending_review', reviewState: 'unreviewed' }),
          makeProfileCandidate({ id: 'd1', status: 'pending_review', reviewState: 'deferred' }),
          makeProfileCandidate({ id: 'a1' }),
          makeProfileCandidate({ id: 'r1', status: 'rejected', reviewState: 'rejected' }),
        ],
        total: 5,
      },
    };
  };

  /** Nothing in the loaded part is waiting, while the server holds `total` suggestions. */
  const partialSuggestionSurface = ({ total }: { total: number }) => {
    const surface = makeLearningSurface();
    return {
      ...surface,
      candidates: {
        ...surface.candidates,
        items: [
          makeProfileCandidate({
            id: 'decided',
            status: 'rejected',
            reviewState: 'rejected',
          }),
        ],
        total,
      },
    };
  };

  /** Active v3, a draft on top of it, an older draft on a replaced base, and one past version. */
  const surfaceWithDraftsAndHistory = () => {
    const surface = makeLearningSurface();
    const draft = { status: 'draft', activatedAt: null, baseActiveRevisionKnown: true };
    const items = [
      revisionSummary({
        ...draft,
        id: 'draft-4',
        versionNumber: 4,
        versionLabel: 'v4',
        baseActiveRevisionId: 'revision-active-1',
      }),
      revisionSummary({ id: 'revision-active-1', versionNumber: 3, versionLabel: 'v3' }),
      revisionSummary({
        ...draft,
        id: 'draft-2',
        versionNumber: 2,
        versionLabel: 'v2',
        baseActiveRevisionId: 'past-1',
      }),
      // Migrated past versions can lack an activation time.
      revisionSummary({
        id: 'past-1',
        status: 'deprecated',
        activatedAt: null,
        versionNumber: 1,
        versionLabel: 'v1',
      }),
    ];
    apiMocks.getProfileRevision.mockImplementation(async (_studentId: string, id: string) => ({
      ...items.find((item) => item.id === id),
      content: id,
      structuredContent: { ...surface.profile.structuredContent, teacherNotes: `Notes ${id}` },
    }));
    return { ...surface, revisions: { ...surface.revisions, items, total: items.length } };
  };
  const openVersions = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: 'Profile versions' }));
    const versions = screen.getByRole('dialog', { name: 'Profile versions' });
    const older = within(versions).queryByRole('button', { name: 'Show older versions' });
    if (older) await user.click(older);
    return versions;
  };

  it('offers review instead of Restore for every draft in v2, including an older one', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surfaceWithDraftsAndHistory());
    renderLearningPage(undefined, true);

    let versions = await openVersions(user);
    expect(
      within(versions)
        .getAllByRole('button', { name: /^Restore/ })
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Restore v1']);
    expect(within(versions).getByRole('button', { name: 'Review draft v4' })).toBeTruthy();

    await user.click(within(versions).getByRole('button', { name: 'Review draft v2' }));
    const editor = await screen.findByRole('dialog', { name: 'Review draft v2' });
    expect(within(editor).getByText(/was not made from the current version/)).toBeTruthy();
    expect(within(editor).getByRole('button', { name: 'Keep this draft' })).toBeTruthy();
    expect(within(editor).queryByRole('button', { name: 'Activate draft' })).toBeNull();

    // The draft being viewed keeps its way back to review.
    await user.click(within(editor).getByRole('button', { name: 'Close dialog' }));
    versions = await openVersions(user);
    await user.click(within(versions).getByRole('button', { name: 'Review draft v2' }));
    expect(screen.getByRole('dialog', { name: 'Review draft v2' })).toBeTruthy();
    expect(apiMocks.getProfileRevision).toHaveBeenCalledTimes(1);
    expect(apiMocks.restoreProfileRevision).not.toHaveBeenCalled();
    expect(apiMocks.activateProfileRevision).not.toHaveBeenCalled();
  });

  it('offers Restore only for past versions in the default layout', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surfaceWithDraftsAndHistory());
    renderLearningPage();
    await screen.findByText('Profile Versions');
    const older = screen.queryByRole('button', { name: 'View all versions' });
    if (older) await user.click(older);
    const rowFor = (label: string) =>
      within(
        screen
          .getAllByText(label)
          .map((node) => node.closest<HTMLElement>('.workspace-list-item'))
          .find((node) => node !== null)!,
      );
    for (const draft of ['v4', 'v2']) {
      expect(rowFor(draft).queryByRole('button', { name: 'Restore' })).toBeNull();
      expect(rowFor(draft).getByRole('button', { name: 'Open' })).toBeTruthy();
    }
    expect(rowFor('v1').getByRole('button', { name: 'Restore' })).toBeTruthy();
  });

  it('restores a past version against the current head', async () => {
    const user = userEvent.setup();
    const surface = surfaceWithDraftsAndHistory();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surface);
    apiMocks.restoreProfileRevision.mockResolvedValueOnce({
      ...surface.profile,
      currentRevisionId: 'past-1',
      activeRevisionId: 'restored-5',
    });
    renderLearningPage(undefined, true);
    const versions = await openVersions(user);
    await user.click(within(versions).getByRole('button', { name: 'Restore v1' }));
    expect(await within(versions).findByText('Profile version restored.')).toBeTruthy();
    expect(apiMocks.restoreProfileRevision).toHaveBeenCalledWith('student-alex', 'past-1', {
      expectedActiveRevisionId: 'revision-active-1',
    });
  });

  it.each([
    ['a refusal', 'Error', 'Review and activate this draft instead of restoring it.', false],
    [
      'a newer current version',
      'ProfileRevisionConflictApiError',
      'The learner profile has changed. Your edits are kept.',
      true,
    ],
  ])('keeps the open draft when Restore meets %s', async (_case, name, message, compares) => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surfaceWithDraftsAndHistory());
    const error = new Error(message);
    error.name = name;
    apiMocks.restoreProfileRevision.mockRejectedValueOnce(error);
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Review draft' }));
    await user.click(await screen.findByRole('button', { name: 'Close dialog' }));

    const versions = await openVersions(user);
    await user.click(within(versions).getByRole('button', { name: 'Restore v1' }));
    expect(await within(versions).findByText(message)).toBeTruthy();
    expect(within(versions).queryByText('Profile version restored.')).toBeNull();
    expect(
      within(versions).queryByRole('region', { name: 'Compare profile versions' }) !== null,
    ).toBe(compares);

    await user.click(within(versions).getByRole('button', { name: 'Review draft v4' }));
    const editor = screen.getByRole('dialog', { name: 'Review draft v4' });
    if (compares) await user.click(within(editor).getByRole('button', { name: 'Keep this draft' }));
    await user.click(within(editor).getByRole('button', { name: 'Edit draft' }));
    expect((within(editor).getByLabelText('Teacher Notes') as HTMLTextAreaElement).value).toBe(
      'Notes draft-4',
    );
    expect(apiMocks.activateProfileRevision).not.toHaveBeenCalled();
  });

  it('names each profile decision that is waiting in v2 without acting on any of them', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surfaceWithDecisions());
    renderLearningPage(undefined, true);

    const decisions = await screen.findByRole('region', { name: 'Waiting for your decision' });
    expect(within(decisions).getByText('Draft v2 is not active yet')).toBeTruthy();
    expect(within(decisions).getByText(/From approved suggestions/)).toBeTruthy();
    expect(within(decisions).getByText('2 suggestions to review')).toBeTruthy();
    expect(within(decisions).getByText('1 more deferred')).toBeTruthy();
    expect(within(decisions).getByText('1 approved suggestion not applied yet')).toBeTruthy();
    expect(screen.getByText(/^Current version · v1/)).toBeTruthy();

    await user.click(within(decisions).getByRole('button', { name: 'Review suggestions' }));
    expect(screen.getByRole('dialog', { name: 'Profile suggestions' })).toBeTruthy();
    expect(apiMocks.activateProfileRevision).not.toHaveBeenCalled();
    expect(apiMocks.refreshProfileDraftFromApprovedCandidates).not.toHaveBeenCalled();
  });

  it('shows no decision block in v2 when nothing is waiting', async () => {
    const surface = surfaceWithDecisions();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      revisions: {
        ...surface.revisions,
        items: [
          revisionSummary({ id: 'revision-active-1', versionNumber: 3, versionLabel: 'v3' }),
          surface.revisions.items[0],
        ],
      },
      candidates: {
        ...surface.candidates,
        items: [
          makeProfileCandidate({ id: 'r1', status: 'rejected', reviewState: 'rejected' }),
          makeProfileCandidate({ id: 'x1', status: 'promoted', reviewState: 'approved' }),
        ],
        total: 2,
      },
    });
    renderLearningPage(undefined, true);
    await screen.findByRole('heading', { name: 'Learner profile' });
    expect(screen.queryByText('Waiting for your decision')).toBeNull();
  });

  it('reviews a waiting draft against the current version before it can be activated', async () => {
    const user = userEvent.setup();
    const surface = surfaceWithDecisions();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surface);
    apiMocks.getProfileRevision.mockResolvedValueOnce({
      ...surface.revisions.items[0],
      content: 'draft',
      structuredContent: { ...surface.profile.structuredContent, teacherNotes: 'Draft note.' },
    });
    renderLearningPage(undefined, true);

    await user.click(await screen.findByRole('button', { name: 'Review draft' }));
    const editor = await screen.findByRole('dialog', { name: 'Review draft v2' });
    expect(
      within(editor).getByText('1 of 9 fields differ from v1, the current version.'),
    ).toBeTruthy();
    expect(within(editor).getByText('Responds well to practical speaking tasks.')).toBeTruthy();
    expect(within(editor).getByRole('button', { name: 'Activate draft' })).toBeTruthy();
    expect(apiMocks.activateProfileRevision).not.toHaveBeenCalled();

    await user.click(within(editor).getByRole('button', { name: 'Close dialog' }));
    expect(screen.getByText('You are viewing v2. The current version is v1.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Show current version' }));
    await waitFor(() => expect(screen.queryByText(/You are viewing/)).toBeNull());
    expect(screen.getByText(/^Current version · v1/)).toBeTruthy();
  });

  it('returns to the review after a draft is saved and activates only on a separate press', async () => {
    const user = userEvent.setup();
    const surface = surfaceWithDecisions();
    const draft = {
      ...surface.revisions.items[0],
      content: 'draft',
      structuredContent: { ...surface.profile.structuredContent, teacherNotes: 'Draft note.' },
    };
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surface);
    apiMocks.getProfileRevision.mockResolvedValueOnce(draft);
    apiMocks.saveProfileDraftRevision.mockResolvedValueOnce({
      ...draft,
      id: 'draft-3',
      versionLabel: 'v3',
      structuredContent: { ...draft.structuredContent, teacherNotes: 'Draft note, edited.' },
    });
    renderLearningPage(undefined, true);

    await user.click(await screen.findByRole('button', { name: 'Review draft' }));
    await user.click(await screen.findByRole('button', { name: 'Edit Teacher Notes' }));
    const notes = screen.getByLabelText('Teacher Notes');
    expect(document.activeElement).toBe(notes);
    expect(screen.queryByRole('button', { name: 'Activate draft' })).toBeNull();
    await user.clear(notes);
    await user.type(notes, 'Draft note, edited.');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    const review = await screen.findByRole('dialog', { name: 'Review draft v3' });
    expect(within(review).getByText('Draft note, edited.')).toBeTruthy();
    expect(within(review).getByText('Draft v3 saved. It is not active yet.')).toBeTruthy();
    expect(apiMocks.activateProfileRevision).not.toHaveBeenCalled();

    apiMocks.activateProfileRevision.mockResolvedValueOnce({ ...draft, versionLabel: 'v3' });
    await user.click(within(review).getByRole('button', { name: 'Activate draft' }));
    expect(apiMocks.activateProfileRevision).toHaveBeenCalledWith('student-alex', 'draft-3', {
      expectedActiveRevisionId: 'revision-active-1',
    });
    expect(await screen.findByText('Draft v3 is now the current version.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('compares a draft generated on top of another draft with the current version', async () => {
    const user = userEvent.setup();
    const surface = surfaceWithDecisions();
    const content = surface.profile.structuredContent;
    const first = {
      ...surface.revisions.items[0],
      content: 'draft',
      structuredContent: { ...content, teacherNotes: 'Draft note.' },
    };
    const second = {
      ...first,
      id: 'draft-3',
      versionNumber: 3,
      versionLabel: 'v3',
      structuredContent: { ...first.structuredContent, overallLevel: 'B2' },
    };
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surface);
    apiMocks.getProfileRevision.mockResolvedValueOnce(first);
    apiMocks.refreshProfileDraftFromApprovedCandidates.mockResolvedValueOnce({
      draftRevisionId: second.id,
      draftRevision: second,
      includedCandidateIds: ['a1'],
      excludedCandidateIds: [],
    });
    apiMocks.listProfileRevisions.mockResolvedValueOnce({
      ...surface.revisions,
      items: [second, ...surface.revisions.items],
    });
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Review draft' }));
    await user.click(await screen.findByRole('button', { name: 'Close dialog' }));
    await user.click(screen.getByRole('button', { name: 'Profile suggestions' }));
    await user.click(screen.getByRole('button', { name: 'Select a1' }));
    await user.click(screen.getByRole('button', { name: 'Generate Draft Revision' }));
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await user.click(await screen.findByRole('button', { name: 'Review draft v3' }));
    // The note came with the first draft. Activating the second one brings it in as well.
    expect(screen.getByText('2 of 9 fields differ from v1, the current version.')).toBeTruthy();
  });

  it('can activate a waiting first draft when the student has no active version', async () => {
    const user = userEvent.setup();
    const surface = surfaceWithDecisions();
    const draft = { ...surface.revisions.items[0], baseActiveRevisionId: null };
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      profile: null,
      revisions: { ...surface.revisions, items: [draft], total: 1 },
    });
    apiMocks.getProfileRevision.mockResolvedValueOnce({
      ...draft,
      content: 'draft',
      structuredContent: surface.profile.structuredContent,
    });
    renderLearningPage(undefined, true);
    expect(await screen.findByText('No profile yet')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Review draft' }));
    const activate = await screen.findByRole('button', { name: 'Activate draft' });
    expect((activate as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Keep this draft' })).toBeNull();
  });

  it('loads older suggestions when the surface returns only the newest ones', async () => {
    const surface = surfaceWithDecisions();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      candidates: { ...surface.candidates, items: [], total: 60 },
    });
    apiMocks.listStudentProfileCandidates.mockResolvedValueOnce({
      ...surface.candidates,
      items: [
        makeProfileCandidate({ id: 'old', status: 'pending_review', reviewState: 'unreviewed' }),
      ],
      total: 260,
    });
    renderLearningPage(undefined, true);
    expect(await screen.findByText('1+ suggestions to review')).toBeTruthy();
    expect(apiMocks.listStudentProfileCandidates).toHaveBeenCalledWith('student-alex', {
      limit: 200,
      offset: 0,
      order: 'desc',
    });
  });

  it('says older suggestions are unchecked when their request fails and nothing loaded is waiting', async () => {
    const user = userEvent.setup();
    const partial = partialSuggestionSurface({ total: 60 });
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(partial);
    apiMocks.listStudentProfileCandidates.mockRejectedValueOnce(new Error('Unavailable'));
    renderLearningPage(undefined, true);

    const suggestions = await screen.findByRole('region', { name: 'Profile suggestions' });
    expect(
      await within(suggestions).findByText('Older suggestions could not be loaded'),
    ).toBeTruthy();
    expect(within(suggestions).getByText('Latest 1 of 60 loaded.')).toBeTruthy();
    expect(screen.queryByText('Waiting for your decision')).toBeNull();
    expect(screen.queryByText(/suggestions? to review/)).toBeNull();

    // A retry that fails again keeps the gap visible.
    apiMocks.listStudentProfileCandidates.mockRejectedValueOnce(new Error('Unavailable'));
    await user.click(screen.getByRole('button', { name: 'Retry suggestions' }));
    await waitFor(() => expect(apiMocks.listStudentProfileCandidates).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Older suggestions could not be loaded')).toBeTruthy();

    // A successful retry replaces it with the decision it was hiding.
    apiMocks.listStudentProfileCandidates.mockResolvedValueOnce({
      ...partial.candidates,
      items: [
        ...partial.candidates.items,
        makeProfileCandidate({ id: 'old', status: 'pending_review', reviewState: 'unreviewed' }),
      ],
      total: 2,
    });
    await user.click(screen.getByRole('button', { name: 'Retry suggestions' }));
    expect(await screen.findByText('1 suggestion to review')).toBeTruthy();
    expect(screen.queryByText('Older suggestions could not be loaded')).toBeNull();
  });

  it('says older suggestions are left out when the longest list holds nothing waiting', async () => {
    const user = userEvent.setup();
    const partial = partialSuggestionSurface({ total: 260 });
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(partial);
    apiMocks.listStudentProfileCandidates.mockResolvedValueOnce(partial.candidates);
    renderLearningPage(undefined, true);

    const suggestions = await screen.findByRole('region', { name: 'Profile suggestions' });
    expect(await within(suggestions).findByText('Older suggestions are not included')).toBeTruthy();
    expect(within(suggestions).getByText('Latest 1 of 260 loaded.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry suggestions' })).toBeNull();

    await user.click(within(suggestions).getByRole('button', { name: 'View suggestions' }));
    const panel = screen.getByRole('dialog', { name: 'Profile suggestions' });
    expect(within(panel).getByRole('button', { name: 'Reject decided' })).toBeTruthy();
  });

  it('keeps loaded decisions usable when older suggestions fail to load', async () => {
    const surface = surfaceWithDecisions();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      candidates: { ...surface.candidates, total: 60 },
    });
    apiMocks.listStudentProfileCandidates.mockRejectedValue(new Error('Unavailable'));
    const user = userEvent.setup();
    renderLearningPage(undefined, true);

    const decisions = await screen.findByRole('region', { name: 'Waiting for your decision' });
    expect(within(decisions).getByText('2+ suggestions to review')).toBeTruthy();
    expect(
      await within(decisions).findByText('Older suggestions could not be loaded'),
    ).toBeTruthy();
    await user.click(within(decisions).getByRole('button', { name: 'Retry suggestions' }));
    await waitFor(() => expect(apiMocks.listStudentProfileCandidates).toHaveBeenCalledTimes(2));
    await user.click(await within(decisions).findByRole('button', { name: 'View approved' }));
    const panel = screen.getByRole('dialog', { name: 'Profile suggestions' });
    expect(within(panel).getByRole('button', { name: 'Select a1' })).toBeTruthy();
    expect(within(panel).queryByText(/Panel error/)).toBeNull();
  });

  const surfaceAwaitingOlderSuggestions = async () => {
    const pending = createDeferred<unknown>();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...partialSuggestionSurface({ total: 60 }),
      memory: await apiMocks.getStudentMemoryOverview(),
    });
    apiMocks.listStudentProfileCandidates.mockReturnValueOnce(pending.promise);
    return pending;
  };

  it('shows the profile and memory in v2 while older suggestions are outstanding', async () => {
    const pending = await surfaceAwaitingOlderSuggestions();
    renderLearningPage(undefined, true);

    expect(await screen.findByRole('heading', { name: 'Learner profile' })).toBeTruthy();
    expect(screen.getByText('Recent learner memory summary.')).toBeTruthy();
    const suggestions = screen.getByRole('region', { name: 'Profile suggestions' });
    expect(within(suggestions).getByText('Loading older suggestions')).toBeTruthy();
    expect(within(suggestions).getByText('Latest 1 of 60 loaded.')).toBeTruthy();
    expect(within(suggestions).queryByRole('button')).toBeNull();

    await act(async () => pending.reject(new Error('Unavailable')));
    expect(within(suggestions).getByText('Older suggestions could not be loaded')).toBeTruthy();
    expect(within(suggestions).getByRole('button', { name: 'Retry suggestions' })).toBeTruthy();
    expect(screen.getByText('Recent learner memory summary.')).toBeTruthy();
  });

  it('shows the profile in the default layout while older suggestions are outstanding', async () => {
    const pending = await surfaceAwaitingOlderSuggestions();
    renderLearningPage();
    expect(await screen.findByRole('heading', { name: 'Foundational Profile' })).toBeTruthy();
    expect(screen.getAllByText('Recent learner memory summary.').length).toBeGreaterThan(0);
    await act(async () => pending.reject(new Error('Unavailable')));
    expect(screen.getByRole('heading', { name: 'Foundational Profile' })).toBeTruthy();
  });

  it('keeps a review and an unsaved profile edit made while older suggestions load', async () => {
    const user = userEvent.setup();
    const pending = createDeferred<unknown>();
    const surface = surfaceWithDecisions();
    const outdated = surface.candidates.items;
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      candidates: { ...surface.candidates, total: 6 },
    });
    apiMocks.listStudentProfileCandidates.mockReturnValueOnce(pending.promise);
    apiMocks.rejectStudentProfileCandidate.mockResolvedValueOnce({
      ...outdated[0],
      status: 'rejected',
      reviewState: 'rejected',
      updatedAt: new Date(Date.parse(NOW) + 60_000).toISOString(),
    });
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Review suggestions' }));
    await user.click(screen.getByRole('button', { name: 'Reject p1' }));
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(await screen.findByText('1+ suggestions to review')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.type(screen.getByLabelText('Teacher Notes'), ' Unsaved.');

    // This response was read before the review above was stored.
    await act(async () =>
      pending.resolve({
        ...surface.candidates,
        items: [
          ...outdated,
          makeProfileCandidate({ id: 'old', status: 'pending_review', reviewState: 'unreviewed' }),
        ],
        total: 6,
      }),
    );
    expect(screen.getByText('2 suggestions to review')).toBeTruthy();
    expect((screen.getByLabelText('Teacher Notes') as HTMLTextAreaElement).value).toContain(
      ' Unsaved.',
    );
  });

  it('lets a newer refresh win over an older-suggestions request that answers late', async () => {
    const user = userEvent.setup();
    const pending = createDeferred<unknown>();
    const surface = surfaceWithDecisions();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...surface,
      candidates: { ...surface.candidates, total: 6 },
    });
    apiMocks.listStudentProfileCandidates
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...surface.candidates, items: [], total: 0 });
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    await user.type(screen.getByLabelText('Teacher Notes'), ' More.');
    await user.click(screen.getByRole('button', { name: 'Save learner profile' }));
    await waitFor(() => expect(screen.queryByText(/suggestions? to review/)).toBeNull());
    expect(screen.queryByText('Loading older suggestions')).toBeNull();
    await act(async () => pending.resolve({ ...surface.candidates, total: 5 }));
    expect(screen.queryByText(/suggestions? to review/)).toBeNull();
  });

  it('drops older suggestions that arrive after the student changes', async () => {
    const pending = createDeferred<unknown>();
    const alex = partialSuggestionSurface({ total: 60 });
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(alex);
    apiMocks.listStudentProfileCandidates.mockReturnValueOnce(pending.promise);
    const view = renderLearningPage(undefined, true);
    await screen.findByText('Loading older suggestions');

    apiMocks.getStudentLearningSurface.mockResolvedValueOnce({
      ...alex,
      profile: {
        ...alex.profile,
        studentId: 'student-bella',
        structuredContent: { ...alex.profile.structuredContent, overallLevel: 'A2' },
      },
      candidates: { ...alex.candidates, items: [], total: 0 },
    });
    useStudentAreaContextMock.mockReturnValue({
      student: { id: 'student-bella', student: 'Bella' },
      studentId: 'student-bella',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    });
    view.rerender(
      <MemoryRouter>
        <StudioV2Provider enabled>
          <StudentLearningPage />
        </StudioV2Provider>
      </MemoryRouter>,
    );
    await screen.findByText('A2');
    expect(screen.queryByText('Loading older suggestions')).toBeNull();
    await act(async () =>
      pending.resolve({
        ...alex.candidates,
        items: [makeProfileCandidate({ status: 'pending_review', reviewState: 'unreviewed' })],
        total: 1,
      }),
    );
    expect(screen.queryByText(/suggestions? to review/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Profile suggestions' })).toBeNull();
  });

  it('separates a failed review from a failed suggestion refresh', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(surfaceWithDecisions());
    apiMocks.rejectStudentProfileCandidate.mockRejectedValueOnce(new Error('Review failed'));
    renderLearningPage(undefined, true);
    await user.click(await screen.findByRole('button', { name: 'Review suggestions' }));
    await user.click(screen.getByRole('button', { name: 'Reject p1' }));
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(screen.queryByText('Profile suggestions could not be refreshed')).toBeNull();
    expect(screen.getByText('2 suggestions to review')).toBeTruthy();

    apiMocks.listStudentProfileCandidates.mockRejectedValueOnce(new Error('Unavailable'));
    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.type(screen.getByLabelText('Teacher Notes'), ' More.');
    await user.click(screen.getByRole('button', { name: 'Save learner profile' }));
    expect(await screen.findByText('Profile suggestions could not be refreshed')).toBeTruthy();
    expect(screen.getByText('2 suggestions to review')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Retry suggestions' }));
    await waitFor(() =>
      expect(screen.queryByText('Profile suggestions could not be refreshed')).toBeNull(),
    );
  });

  it('keeps available memory visible in v2 before a first profile is created', async () => {
    apiMocks.getProfileContent.mockResolvedValue(null);
    renderLearningPage(undefined, true);
    expect(await screen.findByText('Recent learner memory summary.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create learner profile' })).toBeTruthy();
    expect(apiMocks.initializeStudentProfileDraft).not.toHaveBeenCalled();
  });

  it('keeps a failed initial load unavailable until Retry succeeds', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockRejectedValueOnce(new Error('Learning request failed'));
    renderLearningPage();
    expect(await screen.findByRole('heading', { name: 'Learning unavailable' })).toBeTruthy();
    expect(screen.queryByText('No Snapshot Yet')).toBeNull();
    expect(screen.queryByRole('button', { name: /Save learner profile/i })).toBeNull();
    expect(
      screen.queryByRole('button', { name: /Refresh Draft From Approved Candidates/i }),
    ).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Foundational Profile' })).toBeTruthy();
    expect(apiMocks.getStudentLearningSurface).toHaveBeenCalledTimes(2);
  });

  it.each(['repair_required', 'repository_unavailable'])(
    'explains %s without suggesting a fresh bootstrap',
    async (state) => {
      apiMocks.getStudentMemoryOverview.mockResolvedValue({
        studentId: 'student-alex',
        availability: {
          state,
          reason:
            state === 'repair_required'
              ? 'established_history_ineligible'
              : 'repository_unavailable',
          lessonReferenceCount: 19,
          homeworkReferenceCount: 3,
        },
        latestReadyStudentMemorySnapshot: null,
        recentReadyLessonMemory: [],
        recentReadyHomeworkMemory: [],
        unresolvedIssues: [],
      });
      renderLearningPage();
      await waitFor(() =>
        expect(
          screen.getAllByText(
            state === 'repair_required'
              ? /Stored memory history requires explicit repair/
              : /Memory retrieval is unavailable/,
          ).length,
        ).toBeGreaterThan(0),
      );
      expect(
        screen.queryByText('Generate student memory to strengthen this teaching view.'),
      ).toBeNull();
    },
  );

  it('lets a student without a profile start an empty learner profile without falling back to legacy UI', async () => {
    apiMocks.getProfileContent.mockResolvedValueOnce(null);
    const user = userEvent.setup();
    const refreshStudent = vi.fn(async () => {});

    useStudentAreaContextMock.mockReturnValue({
      student: {
        id: 'student-alex',
        student: 'Alex',
      },
      studentId: 'student-alex',
      studentLoading: false,
      studentError: null,
      refreshStudent,
    });

    renderLearningPage();

    expect(await screen.findByText(/does not have a learner profile yet/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Open legacy workspace/i })).toBeNull();

    await user.click(screen.getByRole('button', { name: /Create learner profile/i }));

    await waitFor(() => {
      expect(apiMocks.initializeStudentProfileDraft).toHaveBeenCalledWith('student-alex', {
        expectedActiveRevisionId: null,
      });
    });
    await waitFor(() => {
      expect(refreshStudent).toHaveBeenCalled();
    });
    expect(apiMocks.activateProfileRevision).toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: /Foundational Profile/i })).toBeTruthy();
    expect(screen.getByText(/Learner profile created/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Activate Draft/i })).toBeNull();
  });

  it('bounds an empty open-thread state to the latest memory snapshot', async () => {
    renderLearningPage();

    expect(await screen.findByText('No open threads in the latest memory snapshot.')).toBeTruthy();
    expect(screen.queryByText('No unresolved teaching threads surfaced.')).toBeNull();
  });

  it('keeps operator memory health details collapsed until opened', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(
      makeLearningSurface({
        memory: {
          studentId: 'student-alex',
          latestReadyStudentMemorySnapshot: {
            id: 'snapshot-1',
            studentId: 'student-alex',
            schemaVersion: 'student-memory-snapshot.v1',
            generatedAt: NOW,
            provider: 'openai',
            model: 'gpt-5.4',
            status: 'ready',
            sourceKind: 'student_memory_rollup',
            lessonMemoryEntryIds: ['lesson-1'],
            homeworkMemoryEntryIds: ['homework-1'],
            contentHash: 'snapshot-hash',
            generationNotes: null,
            stableStrengths: [],
            recurringIssues: [],
            activeReviewBacklog: [],
            recentProgress: [],
            personalFacts: [],
            recommendedAssignmentDirections: [],
            unresolvedIssues: [],
            snapshotSummary: 'Recent learner memory summary.',
            supersededById: null,
            supersededAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
          recentReadyLessonMemory: [],
          recentReadyHomeworkMemory: [],
          unresolvedIssues: [],
        },
      }),
    );

    renderLearningPage();

    expect(await screen.findByText('Recent learner memory summary.')).toBeTruthy();
    expect(screen.queryByText(/Referenced sources:/)).toBeNull();
    expect(screen.queryByText('incremental_v1_1')).toBeNull();
    expect(screen.queryByText('snapshot-hash')).toBeNull();

    await user.click(screen.getByRole('button', { name: /Memory support details/i }));

    expect(screen.getByText('incremental_v1_1')).toBeTruthy();
    expect(screen.getByText('snapshot-hash')).toBeTruthy();
    expect(screen.getByText('Referenced sources: 1 lesson / 1 homework')).toBeTruthy();
    expect(screen.getByText(/Homework memory extraction failed/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /manual full rebuild/i })).toBeNull();
  });

  it('shows non-technical memory fallback states when health details are unavailable', async () => {
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(
      makeLearningSurface({
        memory: {
          studentId: 'student-alex',
          latestReadyStudentMemorySnapshot: null,
          recentReadyLessonMemory: [],
          recentReadyHomeworkMemory: [],
          unresolvedIssues: [],
        },
        memoryHealth: null,
      }),
    );

    renderLearningPage();

    expect(
      (await screen.findAllByText(/No established student-memory snapshot is available yet/i))[0],
    ).toBeTruthy();
    expect(screen.queryByText('incremental_v1_1')).toBeNull();
    expect(screen.queryByText('Content hash')).toBeNull();
  });

  it('shows failed latest snapshot details even when no ready snapshot exists', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(
      makeLearningSurface({
        memory: {
          studentId: 'student-alex',
          latestReadyStudentMemorySnapshot: null,
          recentReadyLessonMemory: [],
          recentReadyHomeworkMemory: [],
          unresolvedIssues: [],
        },
        memoryHealth: makeMemoryHealth({
          latestSnapshot: {
            id: 'snapshot-failed',
            status: 'failed',
            generatedAt: NOW,
            strategy: 'incremental_v1_1',
            trigger: 'lesson-memory-ready',
            triggerSourceKind: 'lesson_memory',
            triggerSourceEntryId: 'lesson-1',
            parentSnapshotId: 'snapshot-parent',
            inputTokenEstimate: 36_200,
            outputTokenEstimate: null,
            promptByteLength: 144_800,
            includedLessonMemoryCount: 2,
            includedHomeworkMemoryCount: 1,
            coveredLessonMemoryCount: 9,
            coveredHomeworkMemoryCount: 4,
            contentHash: 'snapshot-failed-hash',
            materialChange: false,
            budgetDecision: { action: 'fail_before_provider' },
            candidateRefresh: null,
          },
          latestFailedReason: {
            source: 'snapshot',
            artifactId: 'snapshot-failed',
            message: 'Incremental snapshot prompt exceeded the hard budget.',
          },
        }),
      }),
    );

    renderLearningPage();

    expect(
      (await screen.findAllByText(/No established student-memory snapshot is available yet/i))[0],
    ).toBeTruthy();
    expect(screen.queryByText('incremental_v1_1')).toBeNull();

    await user.click(screen.getByRole('button', { name: /Memory support details/i }));

    expect(screen.getByText('incremental_v1_1')).toBeTruthy();
    expect(screen.getByText('snapshot-failed-hash')).toBeTruthy();
    expect(screen.getByText(/Incremental snapshot prompt exceeded the hard budget/i)).toBeTruthy();
  });

  it('keeps a quiet support fallback when health diagnostics are unavailable', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(
      makeLearningSurface({
        memory: {
          studentId: 'student-alex',
          latestReadyStudentMemorySnapshot: {
            id: 'snapshot-1',
            studentId: 'student-alex',
            schemaVersion: 'student-memory-snapshot.v1',
            generatedAt: NOW,
            provider: 'openai',
            model: 'gpt-5.4',
            status: 'ready',
            sourceKind: 'student_memory_rollup',
            lessonMemoryEntryIds: ['lesson-1'],
            homeworkMemoryEntryIds: ['homework-1'],
            contentHash: 'snapshot-hash',
            generationNotes: null,
            stableStrengths: [],
            recurringIssues: [],
            activeReviewBacklog: [],
            recentProgress: [],
            personalFacts: [],
            recommendedAssignmentDirections: [],
            unresolvedIssues: [],
            snapshotSummary: 'Recent learner memory summary.',
            supersededById: null,
            supersededAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
          recentReadyLessonMemory: [],
          recentReadyHomeworkMemory: [],
          unresolvedIssues: [],
        },
        memoryHealth: null,
      }),
    );

    renderLearningPage();

    expect(await screen.findByText('Recent learner memory summary.')).toBeTruthy();
    expect(screen.queryByText('Content hash')).toBeNull();

    await user.click(screen.getByRole('button', { name: /Memory support details/i }));

    expect(screen.getByText(/Memory support details unavailable/i)).toBeTruthy();
    expect(screen.queryByText('snapshot-hash')).toBeNull();
  });

  it('shows the active revision version label from revision history instead of a synthetic current label', async () => {
    renderLearningPage();

    await screen.findByDisplayValue('B1');

    const currentRevisionCard = screen.getByText('Current Revision').closest('article');
    expect(currentRevisionCard?.querySelector('strong')?.textContent).toBe('v1');
  });

  it('hides restore actions for active profile revisions', async () => {
    renderLearningPage();

    await screen.findByText('Profile Versions');

    expect(screen.queryByRole('button', { name: /^Restore$/i })).toBeNull();
  });

  it('saves ordinary learner edits as an active profile revision without draft controls', async () => {
    const user = userEvent.setup();
    renderLearningPage();
    await screen.findByDisplayValue('B1');
    expect(screen.queryByRole('button', { name: /Save Draft/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Activate Draft/i })).toBeNull();
    await user.type(screen.getByLabelText(/Current Level/i), ' plus');
    await user.click(screen.getByRole('button', { name: /Save learner profile/i }));
    await waitFor(() =>
      expect(apiMocks.upsertProfileContent).toHaveBeenCalledWith(
        'student-alex',
        null,
        expect.objectContaining({ overallLevel: 'B1 plus' }),
        { expectedActiveRevisionId: 'revision-active-1' },
      ),
    );
    expect(apiMocks.saveProfileDraftRevision).not.toHaveBeenCalled();
  });

  it('reports a failed initial profile activation without a success message', async () => {
    apiMocks.getProfileContent.mockResolvedValueOnce(null);
    const user = userEvent.setup();
    useStudentAreaContextMock.mockReturnValue({
      student: { id: 'student-alex', student: 'Alex' },
      studentId: 'student-alex',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    });
    apiMocks.activateProfileRevision.mockRejectedValueOnce(new Error('Activation failed'));
    renderLearningPage();
    await user.click(await screen.findByRole('button', { name: /Create learner profile/i }));
    expect(await screen.findByText('Activation failed')).toBeTruthy();
    expect(screen.queryByText(/Learner profile created/i)).toBeNull();
  });
  it('ignores stale profile, memory, and candidate responses after switching students', async () => {
    const studentAProfile = createDeferred<{
      studentId: string;
      label: string;
      content: string;
      structuredContent: {
        schemaVersion: 'foundational_profile_v1';
        overallLevel: string | null;
        primaryGoals: string[];
        communicationContexts: string[];
        interestsAndUsefulThemes: string[];
        stableStrengths: string[];
        persistentChallenges: string[];
        studyPreferences: string[];
        durableConstraints: string[];
        teacherNotes: string | null;
      };
      currentRevisionId: string | null;
      activeRevisionId: string | null;
      updatedAt: string | null;
    }>();
    const studentARevisions = createDeferred<{
      items: {
        id: string;
        studentId: string;
        contentHash: string;
        source: 'update';
        status: 'active';
        versionNumber: number;
        versionLabel: string;
        activatedAt: string;
        deprecatedAt: null;
        createdAt: string;
        createdBy: string | null;
        restoredFromRevisionId: null;
        baseActiveRevisionId: string | null;
        baseActiveRevisionKnown: boolean;
      }[];
      total: number;
      limit: number;
      offset: number;
      order: 'desc';
    }>();
    const studentAMemory = createDeferred<{
      studentId: string;
      latestReadyStudentMemorySnapshot: {
        id: string;
        studentId: string;
        schemaVersion: 'student-memory-snapshot.v1';
        generatedAt: string;
        provider: string;
        model: string;
        status: 'ready';
        sourceKind: string;
        lessonMemoryEntryIds: string[];
        homeworkMemoryEntryIds: string[];
        contentHash: string;
        generationNotes: null;
        stableStrengths: [];
        recurringIssues: [];
        activeReviewBacklog: [];
        recentProgress: [];
        personalFacts: [];
        recommendedAssignmentDirections: [];
        unresolvedIssues: [];
        snapshotSummary: string;
        supersededById: null;
        supersededAt: null;
        createdAt: string;
        updatedAt: string;
      };
      recentReadyLessonMemory: [];
      recentReadyHomeworkMemory: [];
      unresolvedIssues: [];
    }>();
    const studentACandidates = createDeferred<{
      items: {
        id: string;
      }[];
      total: number;
      limit: number;
      offset: number;
      order: 'desc';
    }>();

    apiMocks.getProfileContent.mockImplementation((profileStudentId: string) => {
      if (profileStudentId === 'student-alex') return studentAProfile.promise;
      return Promise.resolve({
        studentId: 'student-bora',
        label: 'Bora',
        content: '# Foundational Profile',
        structuredContent: {
          schemaVersion: 'foundational_profile_v1',
          overallLevel: 'B2',
          primaryGoals: ['Present status updates clearly.'],
          communicationContexts: ['Stakeholder meetings'],
          interestsAndUsefulThemes: ['Product launches'],
          stableStrengths: ['Fast comprehension'],
          persistentChallenges: ['Spoken transitions'],
          studyPreferences: ['Short practical loops'],
          durableConstraints: ['Busy release weeks'],
          teacherNotes: 'Student B teacher note.',
        },
        currentRevisionId: null,
        activeRevisionId: null,
        updatedAt: NOW,
      });
    });
    apiMocks.listProfileRevisions.mockImplementation((profileStudentId: string) => {
      if (profileStudentId === 'student-alex') return studentARevisions.promise;
      return Promise.resolve({
        items: [
          {
            id: 'revision-b-1',
            studentId: 'student-bora',
            contentHash: 'hash-b-1',
            source: 'update',
            status: 'active',
            versionNumber: 1,
            versionLabel: 'v1',
            activatedAt: NOW,
            deprecatedAt: null,
            createdAt: NOW,
            createdBy: 'teacher-1',
            restoredFromRevisionId: null,
            baseActiveRevisionId: null,
            baseActiveRevisionKnown: false,
          },
        ],
        total: 1,
        limit: 25,
        offset: 0,
        order: 'desc',
      });
    });
    apiMocks.getStudentMemoryOverview.mockImplementation((studentId: string) => {
      if (studentId === 'student-alex') return studentAMemory.promise;
      return Promise.resolve({
        studentId: 'student-bora',
        latestReadyStudentMemorySnapshot: {
          id: 'snapshot-b',
          studentId: 'student-bora',
          schemaVersion: 'student-memory-snapshot.v1',
          generatedAt: NOW,
          provider: 'openai',
          model: 'gpt-5.4',
          status: 'ready',
          sourceKind: 'student_memory_rollup',
          lessonMemoryEntryIds: [],
          homeworkMemoryEntryIds: [],
          contentHash: 'snapshot-hash-b',
          generationNotes: null,
          stableStrengths: [],
          recurringIssues: [],
          activeReviewBacklog: [],
          recentProgress: [],
          personalFacts: [],
          recommendedAssignmentDirections: [],
          unresolvedIssues: [],
          snapshotSummary: 'Student B memory summary.',
          supersededById: null,
          supersededAt: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
        recentReadyLessonMemory: [],
        recentReadyHomeworkMemory: [],
        unresolvedIssues: [],
      });
    });
    apiMocks.listStudentProfileCandidates.mockImplementation((studentId: string) => {
      if (studentId === 'student-alex') return studentACandidates.promise;
      return Promise.resolve({
        items: [
          {
            id: 'candidate-b',
          },
        ],
        total: 1,
        limit: 200,
        offset: 0,
        order: 'desc',
      });
    });

    let contextValue = {
      student: {
        id: 'student-alex',
        student: 'Alex',
      },
      studentId: 'student-alex',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    };
    useStudentAreaContextMock.mockImplementation(() => contextValue);

    const view = renderLearningPage();

    contextValue = {
      student: {
        id: 'student-bora',
        student: 'Bora',
      },
      studentId: 'student-bora',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    };

    view.rerender(
      <MemoryRouter>
        <StudentLearningPage />
      </MemoryRouter>,
    );

    expect(await screen.findByDisplayValue('B2')).toBeTruthy();
    expect(screen.getByText('Student B memory summary.')).toBeTruthy();
    expect(screen.getAllByText(/Support ID: bora/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/candidate-b/).length).toBeGreaterThan(0);

    await act(async () => {
      studentAProfile.resolve({
        studentId: 'student-alex',
        label: 'Alex',
        content: '# Foundational Profile',
        structuredContent: {
          schemaVersion: 'foundational_profile_v1',
          overallLevel: 'A2',
          primaryGoals: ['Student A goal'],
          communicationContexts: ['Student A context'],
          interestsAndUsefulThemes: [],
          stableStrengths: ['Student A strength'],
          persistentChallenges: ['Student A challenge'],
          studyPreferences: [],
          durableConstraints: [],
          teacherNotes: 'Student A note.',
        },
        currentRevisionId: null,
        activeRevisionId: null,
        updatedAt: NOW,
      });
      studentARevisions.resolve({
        items: [
          {
            id: 'revision-a-1',
            studentId: 'student-alex',
            contentHash: 'hash-a-1',
            source: 'update',
            status: 'active',
            versionNumber: 1,
            versionLabel: 'v1',
            activatedAt: NOW,
            deprecatedAt: null,
            createdAt: NOW,
            createdBy: 'teacher-1',
            restoredFromRevisionId: null,
            baseActiveRevisionId: null,
            baseActiveRevisionKnown: false,
          },
        ],
        total: 1,
        limit: 25,
        offset: 0,
        order: 'desc',
      });
      studentAMemory.resolve({
        studentId: 'student-alex',
        latestReadyStudentMemorySnapshot: {
          id: 'snapshot-a',
          studentId: 'student-alex',
          schemaVersion: 'student-memory-snapshot.v1',
          generatedAt: NOW,
          provider: 'openai',
          model: 'gpt-5.4',
          status: 'ready',
          sourceKind: 'student_memory_rollup',
          lessonMemoryEntryIds: [],
          homeworkMemoryEntryIds: [],
          contentHash: 'snapshot-hash-a',
          generationNotes: null,
          stableStrengths: [],
          recurringIssues: [],
          activeReviewBacklog: [],
          recentProgress: [],
          personalFacts: [],
          recommendedAssignmentDirections: [],
          unresolvedIssues: [],
          snapshotSummary: 'Student A memory summary.',
          supersededById: null,
          supersededAt: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
        recentReadyLessonMemory: [],
        recentReadyHomeworkMemory: [],
        unresolvedIssues: [],
      });
      studentACandidates.resolve({
        items: [{ id: 'candidate-a' }],
        total: 1,
        limit: 200,
        offset: 0,
        order: 'desc',
      });
    });

    await waitFor(() => {
      expect(screen.getByDisplayValue('B2')).toBeTruthy();
      expect(screen.queryByDisplayValue('A2')).toBeNull();
      expect(screen.getByText('Student B memory summary.')).toBeTruthy();
      expect(screen.queryByText('Student A memory summary.')).toBeNull();
      expect(screen.getAllByText(/Support ID: bora/).length).toBeGreaterThan(0);
      expect(screen.queryByText(/Support ID: alex/)).toBeNull();
      expect(screen.getAllByText(/candidate-b/).length).toBeGreaterThan(0);
      expect(screen.queryByText(/candidate-a/)).toBeNull();
    });
  });

  it('clears the previous student surface when the next student load fails', async () => {
    apiMocks.getStudentLearningSurface
      .mockResolvedValueOnce(makeLearningSurface())
      .mockRejectedValueOnce(new Error('Learning surface failed'));

    let contextValue = {
      student: {
        id: 'student-alex',
        student: 'Alex',
      },
      studentId: 'student-alex',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    };
    useStudentAreaContextMock.mockImplementation(() => contextValue);

    const view = renderLearningPage();

    expect(await screen.findByDisplayValue('B1')).toBeTruthy();
    expect(screen.getAllByText(/candidate-alex/).length).toBeGreaterThan(0);

    contextValue = {
      student: {
        id: 'student-bora',
        student: 'Bora',
      },
      studentId: 'student-bora',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    };

    view.rerender(
      <MemoryRouter>
        <StudentLearningPage />
      </MemoryRouter>,
    );

    expect((await screen.findAllByText('Learning surface failed')).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.queryByDisplayValue('B1')).toBeNull();
      expect(screen.queryByText(/candidate-alex/)).toBeNull();
    });
  });

  it('clears selected profile candidates when switching students', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface
      .mockResolvedValueOnce(
        makeLearningSurface({
          candidates: {
            items: [makeProfileCandidate()],
            total: 1,
            limit: 50,
            offset: 0,
            order: 'desc',
          },
        }),
      )
      .mockResolvedValueOnce(
        makeLearningSurface({
          profile: {
            studentId: 'student-bora',
            label: 'Bora',
            content: '# Foundational Profile',
            structuredContent: {
              schemaVersion: 'foundational_profile_v1',
              overallLevel: 'B1',
              primaryGoals: ['Student B goal'],
              communicationContexts: ['Student B context'],
              interestsAndUsefulThemes: [],
              stableStrengths: [],
              persistentChallenges: [],
              studyPreferences: [],
              durableConstraints: [],
              teacherNotes: null,
            },
            currentRevisionId: null,
            activeRevisionId: null,
            updatedAt: NOW,
          },
          revisions: { items: [], total: 0, limit: 20, offset: 0, order: 'desc' },
          candidates: {
            items: [],
            total: 0,
            limit: 50,
            offset: 0,
            order: 'desc',
          },
        }),
      );

    let contextValue = {
      student: {
        id: 'student-alex',
        student: 'Alex',
      },
      studentId: 'student-alex',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    };
    useStudentAreaContextMock.mockImplementation(() => contextValue);

    const view = renderLearningPage();

    await user.click(await screen.findByRole('button', { name: 'Select candidate-alex' }));
    expect(screen.getByText('1 selected for draft revision generation')).toBeTruthy();

    contextValue = {
      student: {
        id: 'student-bora',
        student: 'Bora',
      },
      studentId: 'student-bora',
      studentLoading: false,
      studentError: null,
      refreshStudent: vi.fn(async () => {}),
    };

    view.rerender(
      <MemoryRouter>
        <StudentLearningPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('0 selected for draft revision generation')).toBeTruthy();
    });

    await user.click(screen.getByRole('button', { name: 'Generate Draft Revision' }));

    expect(apiMocks.promoteStudentProfileCandidates).not.toHaveBeenCalled();
  });

  it('routes draft revision generation to the full profile draft refresh API', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(
      makeLearningSurface({
        candidates: {
          items: [makeProfileCandidate()],
          total: 1,
          limit: 50,
          offset: 0,
          order: 'desc',
        },
      }),
    );
    apiMocks.refreshProfileDraftFromApprovedCandidates.mockResolvedValueOnce({
      draftRevisionId: 'revision-draft-2',
      studentId: 'student-alex',
      includedCandidateIds: [],
      contentHash: 'hash-draft-2',
      draftRevision: {
        id: 'revision-draft-2',
        studentId: 'student-alex',
        contentHash: 'hash-draft-2',
        source: 'profile_revision_refresh',
        status: 'draft',
        versionNumber: 2,
        versionLabel: 'v2',
        activatedAt: null,
        deprecatedAt: null,
        createdAt: NOW,
        createdBy: 'teacher-1',
        restoredFromRevisionId: null,
        baseActiveRevisionId: 'revision-active-1',
        baseActiveRevisionKnown: true,
        content: '# Foundational Profile',
        structuredContent: {
          schemaVersion: 'foundational_profile_v1',
          overallLevel: 'B1',
          primaryGoals: ['Lead standups clearly.'],
          communicationContexts: ['Team updates'],
          interestsAndUsefulThemes: ['Product work'],
          stableStrengths: ['High motivation'],
          persistentChallenges: ['Article usage'],
          studyPreferences: ['Short practical review loops'],
          durableConstraints: ['Limited evening time'],
          teacherNotes: 'Refreshed from approved candidates.',
        },
      },
    });
    apiMocks.saveProfileDraftRevision.mockResolvedValueOnce({
      id: 'revision-draft-3',
      studentId: 'student-alex',
      contentHash: 'hash-draft-3',
      source: 'update',
      status: 'draft',
      versionNumber: 3,
      versionLabel: 'v3',
      activatedAt: null,
      deprecatedAt: null,
      createdAt: NOW,
      createdBy: 'teacher-1',
      restoredFromRevisionId: null,
      baseActiveRevisionId: 'revision-active-1',
      baseActiveRevisionKnown: true,
      content: '# Foundational Profile',
      structuredContent: {
        schemaVersion: 'foundational_profile_v1',
        overallLevel: 'B1',
        primaryGoals: ['Lead standups clearly.'],
        communicationContexts: ['Team updates'],
        interestsAndUsefulThemes: ['Product work'],
        stableStrengths: ['High motivation'],
        persistentChallenges: ['Article usage'],
        studyPreferences: ['Short practical review loops'],
        durableConstraints: ['Limited evening time'],
        teacherNotes: 'Manual correction after candidate refresh.',
      },
    });

    renderLearningPage();

    await user.click(await screen.findByRole('button', { name: 'Select candidate-alex' }));
    await user.click(screen.getByRole('button', { name: 'Generate Draft Revision' }));

    await waitFor(() => {
      expect(apiMocks.refreshProfileDraftFromApprovedCandidates).toHaveBeenCalledWith(
        'student-alex',
        {
          candidateIds: ['candidate-alex'],
          baseRevisionId: 'revision-active-1',
          expectedActiveRevisionId: 'revision-active-1',
        },
      );
    });
    expect(apiMocks.promoteStudentProfileCandidates).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        'Draft refreshed. 0 of 1 selected facts applied; 1 omitted. Approved wording is absent or changed in its target field. Review the changes and repeated wording before activating.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Profile Draft Changes')).toBeTruthy();
    expect(
      screen.getByText('Profile Draft Changes').closest('.student-learning-profile-card'),
    ).toBeNull();
    expect(screen.getByText('1 field changed')).toBeTruthy();
    expect(screen.getByText('Review before activating or edit below')).toBeTruthy();
    expect(screen.getAllByText('Current active profile')).toHaveLength(1);
    expect(screen.getAllByText('Proposed draft')).toHaveLength(1);
    expect(screen.getByText('Changed')).toBeTruthy();
    expect(screen.getAllByText('Teacher Notes').length).toBeGreaterThan(1);
    expect(screen.getByText('Responds well to practical speaking tasks.')).toBeTruthy();
    expect(screen.getAllByText('Refreshed from approved candidates.').length).toBeGreaterThan(0);

    await user.clear(screen.getByLabelText('Teacher Notes'));
    await user.type(
      screen.getByLabelText('Teacher Notes'),
      'Manual correction after candidate refresh.',
    );
    await user.click(screen.getByRole('button', { name: 'Save Draft' }));

    await waitFor(() => {
      expect(apiMocks.saveProfileDraftRevision).toHaveBeenCalledWith(
        'student-alex',
        expect.objectContaining({
          inheritCandidateLinksFromRevisionId: 'revision-draft-2',
        }),
      );
    });
    apiMocks.activateProfileRevision.mockResolvedValueOnce({
      id: 'revision-draft-3',
      candidatePromotion: {
        linkedCandidateCount: 1,
        promotedCandidateIds: [],
        omittedCandidates: [{ candidateId: 'candidate-alex', reason: 'fact_not_represented' }],
      },
    });
    await user.click(screen.getByRole('button', { name: 'Activate Draft' }));
    expect(
      await screen.findByText(
        'Draft activated. 0 of 1 linked facts promoted; 1 omitted. Approved wording is absent or changed in its target field.',
      ),
    ).toBeTruthy();
  });

  it('limits older profile versions behind a view-all control', async () => {
    const user = userEvent.setup();
    const revision = (
      id: string,
      versionLabel: string,
      status: 'draft' | 'active' | 'deprecated',
      createdAt: string,
    ) => ({
      id,
      studentId: 'student-alex',
      contentHash: `hash-${id}`,
      source: status === 'draft' ? 'profile_revision_refresh' : 'update',
      status,
      versionNumber: Number(versionLabel.replace('v', '')),
      versionLabel,
      activatedAt: status === 'active' ? createdAt : null,
      deprecatedAt: status === 'deprecated' ? createdAt : null,
      createdAt,
      createdBy: 'teacher-1',
      restoredFromRevisionId: null,
      baseActiveRevisionId: null,
      baseActiveRevisionKnown: false,
    });
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(
      makeLearningSurface({
        profile: {
          studentId: 'student-alex',
          label: 'Alex',
          content: '# Foundational Profile',
          structuredContent: {
            schemaVersion: 'foundational_profile_v1',
            overallLevel: 'B1',
            primaryGoals: ['Lead standups clearly.'],
            communicationContexts: ['Team updates'],
            interestsAndUsefulThemes: ['Product work'],
            stableStrengths: ['High motivation'],
            persistentChallenges: ['Article usage'],
            studyPreferences: ['Short practical review loops'],
            durableConstraints: ['Limited evening time'],
            teacherNotes: 'Responds well to practical speaking tasks.',
          },
          currentRevisionId: 'revision-draft-6',
          activeRevisionId: 'revision-draft-6',
          updatedAt: NOW,
        },
        revisions: {
          items: [
            revision('revision-draft-6', 'v6', 'draft', '2026-04-22T10:06:00.000Z'),
            revision('revision-active-5', 'v5', 'active', '2026-04-22T10:05:00.000Z'),
            revision('revision-old-4', 'v4', 'deprecated', '2026-04-22T10:04:00.000Z'),
            revision('revision-old-3', 'v3', 'deprecated', '2026-04-22T10:03:00.000Z'),
            revision('revision-old-2', 'v2', 'deprecated', '2026-04-22T10:02:00.000Z'),
            revision('revision-old-1', 'v1', 'deprecated', '2026-04-22T10:01:00.000Z'),
          ],
          total: 6,
          limit: 20,
          offset: 0,
          order: 'desc',
        },
      }),
    );

    renderLearningPage();

    expect(await screen.findByText('v6')).toBeTruthy();
    expect(screen.getByText('v5')).toBeTruthy();
    expect(screen.getByText('v4')).toBeTruthy();
    expect(screen.getByText('v3')).toBeTruthy();
    expect(screen.getByText('v2')).toBeTruthy();
    expect(screen.queryByText('v1')).toBeNull();
    expect(screen.getByRole('button', { name: 'View all versions' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'View all versions' }));

    expect(screen.getByText('v1')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hide older versions' })).toBeTruthy();
  });

  it('removes reviewed candidates from the promotion selection when they are no longer approved', async () => {
    const user = userEvent.setup();
    apiMocks.getStudentLearningSurface.mockResolvedValueOnce(
      makeLearningSurface({
        candidates: {
          items: [makeProfileCandidate()],
          total: 1,
          limit: 50,
          offset: 0,
          order: 'desc',
        },
      }),
    );
    apiMocks.rejectStudentProfileCandidate.mockResolvedValueOnce(
      makeProfileCandidate({
        status: 'rejected',
        reviewState: 'rejected',
        reviewedAt: NOW,
      }),
    );

    renderLearningPage();

    await user.click(await screen.findByRole('button', { name: 'Select candidate-alex' }));
    expect(screen.getByText('1 selected for draft revision generation')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Reject candidate-alex' }));

    await waitFor(() => {
      expect(screen.getByText('0 selected for draft revision generation')).toBeTruthy();
    });

    await user.click(screen.getByRole('button', { name: 'Generate Draft Revision' }));

    expect(apiMocks.promoteStudentProfileCandidates).not.toHaveBeenCalled();
  });
});
