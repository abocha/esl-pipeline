import { fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, it } from 'vitest';

import { emptyAssignmentMaterial } from '@esl-pipeline/contracts';

import {
  testAct as act,
  testApi as api,
  createMinimalUser,
  createTimerAwareMinimalUser,
  testExpect as expect,
  INTEGRATION_TEST_TIMEOUT_MS,
  makeAssignmentSession,
  makeJobStatus,
  openAdvancedActions,
  previewCurrentDraft,
  renderDraftReadyAssignment,
  renderMinimalAssignment,
  renderPreviewReadyAssignment,
  renderPromptReadyAssignment,
  renderPublishedActionsAssignment,
  renderPublishedAssignment,
  testScreen as screen,
  setupMinimalAssignmentTest,
  startNewAssignmentForLearner,
  testVi as vi,
  testWaitFor as waitFor,
  testWithin as within,
} from './MinimalAssignment.test-harness';
import { makeAssignmentText, typedDraftFields } from './MinimalAssignment.typed-test-fixtures';

function getCustomRerunSettingsGroup(name: RegExp): HTMLElement {
  const heading = screen.getByText(name);
  const group = heading.closest('.minimal-rerun-control-group');
  expect(group).toBeTruthy();
  return group as HTMLElement;
}

function openTechnicalRerunSettings(user: ReturnType<typeof createMinimalUser>) {
  return user.click(screen.getByRole('button', { name: /^Technical rerun settings$/i }));
}

async function competingDraftAfterAutosave() {
  const local = await vi.mocked(api.updateDraft).mock.results[0]!.value;
  const text = makeAssignmentText('# Competing edit');
  const remote = {
    ...local,
    ...typedDraftFields(text),
    text,
    workingVersion: 3,
    contentHash: 'e'.repeat(64),
    storageUri: 'memory://drafts/draft-1/competing',
  };
  vi.mocked(api.fetchDraft).mockResolvedValue(remote);
  return { local, remote };
}

export function registerPublishValidationTests() {
  describe('MinimalAssignment - publish validation', () => {
    beforeEach(() => {
      setupMinimalAssignmentTest();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('shows upload errors when upload fails', async () => {
      const user = createMinimalUser();
      vi.mocked(api.uploadRecording).mockRejectedValueOnce(new Error('Upload failed at gateway'));

      renderMinimalAssignment();

      await startNewAssignmentForLearner(user);
      await user.click(screen.getByRole('button', { name: /Drop audio file/i }));

      await screen.findByText('Upload failed at gateway');
    });

    it('prevents Create confirmation when automatic draft validation fails', async () => {
      const _user = createMinimalUser();

      await renderDraftReadyAssignment();

      const draftTitle = screen.getByRole('textbox', { name: /^Assignment title$/i });
      expect(draftTitle).toBeTruthy();
      if (!draftTitle) {
        throw new Error('Expected assignment title to be rendered');
      }
      draftTitle.textContent = '';
      fireEvent.input(draftTitle);

      expect(
        screen.getByRole('button', { name: /Confirm and continue|Continue to Create/i }),
      ).toHaveProperty('disabled', true);
      expect(api.createDraft).not.toHaveBeenCalled();
    }, 30_000);

    it('publishes a valid draft and displays the resulting job link', async () => {
      const { user } = await renderPromptReadyAssignment();

      const draftTitle = screen.getByRole('textbox', { name: /^Assignment title$/i });
      expect(draftTitle).toBeTruthy();
      if (!draftTitle) {
        throw new Error('Expected assignment title to be rendered');
      }
      draftTitle.textContent = 'Final draft';
      fireEvent.input(draftTitle);
      await previewCurrentDraft(user);
      await user.click(screen.getByRole('button', { name: /Share assignment/i }));

      await waitFor(() => {
        expect(api.updateDraft).toHaveBeenCalledWith('draft-1', expect.any(String), 1);
        expect(JSON.parse(vi.mocked(api.updateDraft).mock.calls[0]![1]).metadata.title).toBe(
          'Final draft',
        );
      });
      await waitFor(() => {
        expect(api.shareAssignmentSession).toHaveBeenCalledWith(
          'session-1',
          expect.objectContaining({
            expectedRevision: expect.any(Number),
            requestId: expect.any(String),
          }),
        );
      });

      await screen.findAllByText(/Job ID:/i);
      expect(screen.getAllByText(/Ready/i).length).toBeGreaterThan(0);
    }, 30_000);

    it('keeps the confirmed profile when focus refreshes learner context during Review', async () => {
      const readContext = vi.mocked(api.fetchAssignmentLearnerContext).getMockImplementation()!;
      let revisionId = 'initial';
      vi.mocked(api.fetchAssignmentLearnerContext).mockImplementation(async (id) => ({
        ...(await readContext(id)),
        profile: {
          studentId: 'student-alex',
          revisionId,
          revisionHash: (revisionId === 'initial' ? 'c' : 'd').repeat(64),
          content: 'Practice questions.',
          structuredContent: null,
          updatedAt: new Date().toISOString(),
        },
      }));
      const { user } = await renderPromptReadyAssignment();
      const title = screen.getByRole('textbox', { name: /^Assignment title$/i });
      title.textContent = 'Ready to share';
      fireEvent.input(title);
      await previewCurrentDraft(user);
      const saved = await vi.mocked(api.updateDraft).mock.results.at(-1)!.value;
      vi.mocked(api.fetchDraft).mockResolvedValueOnce(saved);
      expect(api.confirmAssignmentSessionStep).toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({ step: 'context', profileRevisionId: 'initial' }),
      );
      revisionId = 'updated';
      vi.mocked(api.fetchAssignmentLearnerContext).mockClear();
      vi.mocked(api.updateAssignmentSessionRecovery).mockClear();
      await act(async () => {
        globalThis.dispatchEvent(new Event('focus'));
      });
      await user.click(screen.getByRole('button', { name: /Share assignment/i }));
      expect(api.fetchAssignmentLearnerContext).toHaveBeenCalledWith('session-1');
      expect(api.updateAssignmentSessionRecovery).not.toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({
          patch: expect.objectContaining({ selectedProfileRevisionId: 'updated' }),
        }),
      );
      expect(api.shareAssignmentSession).toHaveBeenCalledTimes(1);
      expect(api.generateDraft).toHaveBeenCalledTimes(1);
    });

    it('resumes empty guidance without copying composed prompt notes into recovery', async () => {
      const session = makeAssignmentSession({
        id: 'session-resume-empty',
        studentId: 'student-alex',
        recordingId: 'rec-1',
        transcriptId: 'tx-1',
        promptPackageId: 'pkg-1',
        draftId: 'draft-1',
        confirmedStep: 'context',
        material: emptyAssignmentMaterial(),
        teacherNotes: null,
      });
      vi.mocked(api.listAssignmentSessions).mockResolvedValue({
        sessions: [session],
        total: 1,
        limit: 20,
      });
      const readPrompt = vi.mocked(api.fetchPromptPackage).getMockImplementation()!;
      vi.mocked(api.fetchPromptPackage).mockImplementationOnce(async (id) => ({
        ...(await readPrompt(id)),
        notes: 'Input Type: generate\n\nLesson guidance:\n',
      }));
      globalThis.history.replaceState(null, '', '/?sessionId=session-resume-empty');
      const user = createMinimalUser();
      renderMinimalAssignment();
      const title = await screen.findByRole('textbox', { name: /^Assignment title$/i });
      title.textContent = 'Edited after resume';
      fireEvent.input(title);
      await previewCurrentDraft(user);
      await user.click(screen.getByRole('button', { name: /Share assignment/i }));
      for (const [, { patch }] of vi.mocked(api.updateAssignmentSessionRecovery).mock.calls) {
        expect(patch.teacherNotes ?? null).toBeNull();
      }
      expect(api.shareAssignmentSession).toHaveBeenCalledTimes(1);
      expect(api.generateDraft).not.toHaveBeenCalled();
    });

    it.each(['conflict only', 'focus first', 'conflict first'] as const)(
      'retains the autosaved edit across competing Create and focus reads (%s)',
      async (order) => {
        const { user } = await renderPromptReadyAssignment();
        const title = screen.getByRole('textbox', { name: /^Assignment title$/i });
        title.textContent = 'My valid edit';
        vi.useFakeTimers();
        fireEvent.input(title);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5500);
        });
        vi.useRealTimers();
        expect(api.updateDraft).toHaveBeenCalledTimes(1);
        const { local, remote } = await competingDraftAfterAutosave();
        let finishConflict!: () => void;
        let finishFocus!: () => void;
        if (order !== 'conflict only') {
          vi.mocked(api.fetchDraft)
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  finishConflict = () => resolve(remote);
                }),
            )
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  finishFocus = () => resolve(remote);
                }),
            );
        }
        vi.mocked(api.confirmAssignmentSessionStep).mockRejectedValueOnce(
          new api.ArtifactWorkingConflictApiError({
            workingVersion: remote.workingVersion,
            contentHash: remote.contentHash,
          }),
        );
        await user.click(screen.getByRole('button', { name: /Confirm and continue/i }));
        expect(api.fetchDraft).toHaveBeenCalledTimes(1);
        if (order !== 'conflict only') {
          await act(async () => {
            globalThis.dispatchEvent(new Event('focus'));
          });
          await act(async () => (order === 'focus first' ? finishFocus() : finishConflict()));
          await act(async () => (order === 'focus first' ? finishConflict() : finishFocus()));
        }
        expect(api.fetchDraft).toHaveBeenCalledTimes(order === 'conflict only' ? 1 : 2);
        expect(title.textContent).toBe('My valid edit');
        expect(screen.getByRole('button', { name: /Confirm and continue/i })).toHaveProperty(
          'disabled',
          true,
        );
        expect(api.shareAssignmentSession).not.toHaveBeenCalled();
        expect(api.updateDraft).toHaveBeenCalledTimes(1);
        vi.mocked(api.updateDraft).mockResolvedValueOnce({ ...local, workingVersion: 4 });
        await user.click(screen.getByRole('button', { name: /Save my local version/i }));
        expect(api.updateDraft).toHaveBeenLastCalledWith('draft-1', local.text, 3);
        await previewCurrentDraft(user);
        expect(
          vi.mocked(api.renderHtmlPreview).mock.calls.at(-1)?.[0].assignment?.metadata.title,
        ).toBe('My valid edit');
        expect(api.confirmAssignmentSessionStep).toHaveBeenLastCalledWith(
          'session-1',
          expect.objectContaining({ step: 'create', draftWorkingVersion: 4 }),
        );
        await user.click(screen.getByRole('button', { name: /Share assignment/i }));
        expect(api.shareAssignmentSession).toHaveBeenCalledTimes(1);
        expect(api.generateDraft).toHaveBeenCalledTimes(1);
      },
    );

    it.each(['local', 'saved'] as const)(
      'refreshes a competing save after preview and publishes the %s choice with one Share identity',
      async (choice) => {
        const { user } = await renderPromptReadyAssignment();
        const title = screen.getByRole('textbox', { name: /^Assignment title$/i });
        title.textContent = 'My reviewed edit';
        fireEvent.input(title);
        await previewCurrentDraft(user);
        const { local, remote } = await competingDraftAfterAutosave();
        vi.mocked(api.shareAssignmentSession).mockRejectedValueOnce(
          new Error('HTTP 409: assignment_share_dirty_recovery'),
        );
        await user.click(screen.getByRole('button', { name: /Share assignment/i }));
        expect(api.fetchDraft).toHaveBeenCalledWith('draft-1');
        expect(screen.getByRole('textbox', { name: /^Assignment title$/i }).textContent).toBe(
          'My reviewed edit',
        );
        expect(api.shareAssignmentSession).toHaveBeenCalledTimes(1);
        expect(api.updateDraft).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: /Confirm and continue/i })).toHaveProperty(
          'disabled',
          true,
        );
        if (choice === 'local') {
          vi.mocked(api.updateDraft).mockResolvedValueOnce({ ...local, workingVersion: 4 });
          await user.click(screen.getByRole('button', { name: /Save my local version/i }));
        } else {
          await user.click(screen.getByRole('button', { name: /Use saved version/i }));
          // The harness normally confirms the local fixture's hash.
          const confirm = vi.mocked(api.confirmAssignmentSessionStep).getMockImplementation()!;
          vi.mocked(api.confirmAssignmentSessionStep).mockImplementationOnce(async (...args) => {
            const result = await confirm(...args);
            result.session.confirmed.create!.draftHash = remote.contentHash;
            result.session.confirmed.create!.draftStorageUri = remote.storageUri;
            return result;
          });
        }
        expect(api.updateDraft).toHaveBeenLastCalledWith(
          'draft-1',
          local.text,
          choice === 'local' ? 3 : 1,
        );
        await user.click(screen.getByRole('button', { name: /Confirm and continue/i }));
        expect(api.confirmAssignmentSessionStep).toHaveBeenLastCalledWith(
          'session-1',
          expect.objectContaining({
            step: 'create',
            draftWorkingVersion: choice === 'local' ? 4 : 3,
          }),
        );
        expect(screen.queryByTitle('Draft preview')).toBeNull();
        expect(screen.getByRole('button', { name: /Share assignment/i })).toHaveProperty(
          'disabled',
          true,
        );
        await previewCurrentDraft(user);
        expect(api.renderHtmlPreview).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(api.renderHtmlPreview).mock.calls.at(-1)?.[0].assignment?.metadata.title,
        ).toBe(choice === 'local' ? 'My reviewed edit' : 'Competing edit');
        await user.click(screen.getByRole('button', { name: /Share assignment/i }));
        await screen.findByText(/Publishing assignment/i);
        const shares = vi.mocked(api.shareAssignmentSession).mock.calls;
        expect(shares).toHaveLength(2);
        const jobId = shares[0]![1].requestId;
        expect(shares[1]![1].requestId).toBe(jobId);
        const subscription = vi
          .mocked(api.subscribeToJobEvents)
          .mock.calls.find(([, options]) => options?.jobIds?.includes(jobId));
        await act(async () => {
          subscription![0]({
            type: 'job_state_changed',
            jobId,
            state: 'succeeded',
            payload: { htmlUrl: 'https://example.com/reconciled.html' },
          });
        });
        expect(
          screen.getByRole('link', { name: /Open shared assignment/i }).getAttribute('href'),
        ).toBe('https://example.com/reconciled.html');
        expect(api.updateDraft).toHaveBeenCalledTimes(choice === 'local' ? 2 : 1);
        expect(api.generateDraft).toHaveBeenCalledTimes(1);
      },
    );

    it('stops Share when settings recovery rebases onto a different confirmed draft', async () => {
      const { user } = await renderPromptReadyAssignment();
      const title = screen.getByRole('textbox', { name: /^Assignment title$/i });
      title.textContent = 'Previewed v2';
      fireEvent.input(title);
      await previewCurrentDraft(user);
      const { local, remote } = await competingDraftAfterAutosave();
      const session = await api.fetchAssignmentSession('session-1');
      expect(session.confirmed.create?.draftWorkingVersion).toBe(2);
      const latest = structuredClone(session);
      latest.revision += 1;
      latest.confirmed.create = {
        ...session.confirmed.create!,
        draftWorkingVersion: remote.workingVersion,
        draftHash: remote.contentHash,
        draftStorageUri: remote.storageUri,
        artifact: {
          ...remote.artifact,
          workingVersion: 3,
          contentHash: remote.contentHash,
          storageUri: remote.storageUri,
        },
      };
      vi.mocked(api.updateAssignmentSessionRecovery)
        .mockRejectedValueOnce(new api.AssignmentSessionConflictApiError(latest))
        .mockResolvedValueOnce({ ...latest, revision: latest.revision + 1 });
      await user.click(screen.getByRole('button', { name: /Share assignment/i }));
      expect(api.shareAssignmentSession).not.toHaveBeenCalled();
      expect(api.fetchDraft).toHaveBeenCalledWith('draft-1');
      expect(screen.getByRole('textbox', { name: /^Assignment title$/i }).textContent).toBe(
        'Previewed v2',
      );
      expect(api.updateDraft).toHaveBeenCalledTimes(1);
      vi.mocked(api.updateDraft).mockResolvedValueOnce({ ...local, workingVersion: 4 });
      await user.click(screen.getByRole('button', { name: /Save my local version/i }));
      expect(api.updateDraft).toHaveBeenLastCalledWith('draft-1', local.text, 3);
      await user.click(screen.getByRole('button', { name: /Confirm and continue/i }));
      expect(screen.getByRole('button', { name: /Share assignment/i })).toHaveProperty(
        'disabled',
        true,
      );
      await previewCurrentDraft(user);
      await user.click(screen.getByRole('button', { name: /Share assignment/i }));
      expect(api.shareAssignmentSession).toHaveBeenCalledTimes(1);
      expect(api.generateDraft).toHaveBeenCalledTimes(1);
    });

    it('does not transfer preview approval to another draft with the same version and hash', async () => {
      const { user } = await renderPreviewReadyAssignment();
      const latest = structuredClone(await api.fetchAssignmentSession('session-1'));
      latest.revision += 1;
      latest.draftId = 'replacement';
      latest.confirmed.create!.draftId = latest.draftId;
      latest.confirmed.create!.draftStorageUri = 'memory://drafts/replacement';
      vi.mocked(api.updateAssignmentSessionRecovery)
        .mockRejectedValueOnce(new api.AssignmentSessionConflictApiError(latest))
        .mockResolvedValueOnce({ ...latest, revision: latest.revision + 1 });
      await user.click(screen.getByRole('button', { name: /Share assignment/i }));
      expect(api.shareAssignmentSession).not.toHaveBeenCalled();
      expect(screen.getByText(/Reopen the assignment to review it/i)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Share assignment/i })).toHaveProperty(
        'disabled',
        true,
      );
    });

    it('disables Share while its submission is in flight', async () => {
      const { user } = await renderPromptReadyAssignment();
      screen.getByRole('textbox', { name: /^Assignment title$/i }).textContent = 'Final draft';
      fireEvent.input(screen.getByRole('textbox', { name: /^Assignment title$/i }));
      await previewCurrentDraft(user);
      let resolveShare!: (value: Awaited<ReturnType<typeof api.shareAssignmentSession>>) => void;
      vi.mocked(api.shareAssignmentSession).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveShare = resolve;
          }),
      );

      const shareButton = screen.getByRole('button', { name: /Share assignment/i });
      await waitFor(() => expect((shareButton as HTMLButtonElement).disabled).toBe(false));
      await user.click(shareButton);
      const sharingButton = await screen.findByRole('button', { name: /Sharing/i });
      expect((sharingButton as HTMLButtonElement).disabled).toBe(true);
      await user.click(sharingButton);
      expect(api.shareAssignmentSession).toHaveBeenCalledTimes(1);

      const requestId = vi.mocked(api.shareAssignmentSession).mock.calls[0]![1].requestId;
      resolveShare({
        session: makeAssignmentSession({ confirmedStep: 'share', shareJobId: requestId }),
        job: makeJobStatus({ jobId: requestId, state: 'queued' }),
      });
      await screen.findByText(/Publishing assignment/i);
    }, 30_000);

    it('reconciles dirty profile recovery and returns to Teaching context after Share rejects it', async () => {
      const { user } = await renderPromptReadyAssignment();
      screen.getByRole('textbox', { name: /^Assignment title$/i }).textContent = 'Final draft';
      fireEvent.input(screen.getByRole('textbox', { name: /^Assignment title$/i }));
      await previewCurrentDraft(user);

      const dirtySession = makeAssignmentSession({
        studentId: 'student-alex',
        recordingId: 'rec-1',
        transcriptId: 'tx-1',
        promptPackageId: 'pkg-1',
        draftId: 'draft-1',
        confirmedStep: 'create',
        selectedProfileId: null,
        selectedProfileRevisionId: null,
        selectedProfileRevisionHash: null,
      });
      dirtySession.confirmed.context = {
        teacherNotes: null,
        profileId: 'profiles/alex.md',
        profileRevisionId: 'revision-active',
        profileRevisionHash: 'hash-active',
      };
      vi.mocked(api.shareAssignmentSession).mockRejectedValueOnce(
        new Error('HTTP 409: assignment_share_dirty_recovery'),
      );
      vi.mocked(api.fetchAssignmentSession).mockResolvedValueOnce(dirtySession);

      const shareButton = screen.getByRole('button', { name: /Share assignment/i });
      await waitFor(() => expect((shareButton as HTMLButtonElement).disabled).toBe(false));
      await user.click(shareButton);

      expect(api.shareAssignmentSession).toHaveBeenCalledTimes(1);
      expect(
        await screen.findByText(/Review and confirm Teaching context before sharing\./i),
      ).toBeTruthy();
      expect(await screen.findByRole('heading', { name: /Material & guidance/i })).toBeTruthy();
      expect(screen.queryByText(/HTTP 409: assignment_share_dirty_recovery/i)).toBeNull();
    }, 30_000);

    it('keeps Share disabled while confirmed Context recovery is dirty', async () => {
      const { user } = await renderPromptReadyAssignment();
      screen.getByRole('textbox', { name: /^Assignment title$/i }).textContent = 'Final draft';
      fireEvent.input(screen.getByRole('textbox', { name: /^Assignment title$/i }));
      await previewCurrentDraft(user);

      const dirtySession = makeAssignmentSession({
        id: 'session-1',
        studentId: 'student-alex',
        recordingId: 'rec-1',
        transcriptId: 'tx-1',
        promptPackageId: 'pkg-1',
        draftId: 'draft-1',
        confirmedStep: 'create',
        selectedProfileId: null,
        selectedProfileRevisionId: null,
        selectedProfileRevisionHash: null,
      });
      dirtySession.confirmed.context = {
        teacherNotes: null,
        profileId: 'profiles/alex.md',
        profileRevisionId: 'revision-active',
        profileRevisionHash: 'hash-active',
      };
      vi.mocked(api.fetchAssignmentSession).mockResolvedValueOnce(dirtySession);

      await act(async () => {
        globalThis.dispatchEvent(new Event('focus'));
      });

      const shareButton = await screen.findByRole('button', { name: /Share assignment/i });
      await waitFor(() => expect((shareButton as HTMLButtonElement).disabled).toBe(true));
      await user.click(shareButton);
      expect(api.shareAssignmentSession).not.toHaveBeenCalled();
    }, 30_000);
  });
}

export function registerJobActionTests() {
  describe('MinimalAssignment - job actions', () => {
    beforeEach(() => {
      setupMinimalAssignmentTest();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it(
      'requires preview before publish and enables share after preview',
      async () => {
        const user = createMinimalUser();
        await renderPreviewReadyAssignment();

        await user.click(screen.getByRole('button', { name: /^Step 4Create$/i }));
        const draftTitle = screen.getByRole('textbox', { name: /^Assignment title$/i });
        draftTitle.textContent = 'Preview gated draft';
        fireEvent.input(draftTitle);
        const previewCalls = vi.mocked(api.renderHtmlPreview).mock.calls.length;
        const confirmationCalls = vi.mocked(api.confirmAssignmentSessionStep).mock.calls.length;
        await user.click(screen.getByRole('button', { name: 'Learner view' }));
        expect(api.renderHtmlPreview).toHaveBeenCalledTimes(previewCalls);
        expect(api.confirmAssignmentSessionStep).toHaveBeenCalledTimes(confirmationCalls);
        await user.click(screen.getByRole('button', { name: 'Edit' }));
        await user.click(screen.getByRole('button', { name: /Review & share/i }));
        expect(screen.getByRole('heading', { name: /Create assignment/i })).toBeTruthy();
        await user.click(
          screen.getByRole('button', { name: /Confirm and continue|Continue to Create/i }),
        );
        await screen.findByRole('heading', { name: /Review and share/i });
        const initialPublishButton = screen.getByRole('button', { name: /Share assignment/i });
        const initialPreviewButton = screen.getByRole('button', { name: /Preview assignment/i });
        expect((initialPublishButton as HTMLButtonElement).disabled).toBe(true);
        expect(initialPublishButton.className).toContain('minimal-secondary');
        expect(initialPreviewButton.className).toContain('minimal-primary');
        expect(initialPreviewButton.className).toContain('minimal-preview-attention');
        expect(initialPreviewButton.className).toContain('minimal-guided-button--secondary');
        expect(screen.queryByText('Preview required before sharing.')).toBeNull();
        expect(api.materializeDraft).not.toHaveBeenCalled();
        await previewCurrentDraft(user);
        const publishButton = screen.getByRole('button', { name: /Share assignment/i });
        await waitFor(() => expect((publishButton as HTMLButtonElement).disabled).toBe(false));
        expect(publishButton.className).toContain('minimal-primary');
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it.each([
      {
        label: 'Regenerate study-text audio',
        payload: { regenerateStudyTextAudio: true, studyTextTtsProvider: 'elevenlabs' },
      },
      {
        label: 'Regenerate pronunciation audio',
        payload: {
          regeneratePronunciationMainAudio: true,
          pronunciationMainTtsProvider: 'elevenlabs',
          regeneratePronunciationChunkAudio: true,
          pronunciationChunkTtsProvider: 'gemini',
          pronunciationChunkTtsModel: 'gemini-3.8-flash-lite-tts',
        },
      },
      {
        label: 'Regenerate all audio',
        payload: {
          regenerateStudyTextAudio: true,
          studyTextTtsProvider: 'elevenlabs',
          regeneratePronunciationMainAudio: true,
          pronunciationMainTtsProvider: 'elevenlabs',
          regeneratePronunciationChunkAudio: true,
          pronunciationChunkTtsProvider: 'gemini',
          pronunciationChunkTtsModel: 'gemini-3.8-flash-lite-tts',
        },
      },
    ])('queues the $label quick rerun payload', async ({ label, payload }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = createTimerAwareMinimalUser();
      await renderPublishedActionsAssignment({ status: { state: 'succeeded' } });
      openAdvancedActions();

      const quickReruns = screen.getByRole('region', { name: /Quick reruns/i });
      await user.click(within(quickReruns).getByRole('button', { name: label }));

      await waitFor(() => {
        expect(api.rerunJob).toHaveBeenCalledExactlyOnceWith(
          'job-1',
          expect.objectContaining(payload),
        );
      });
      const request = vi.mocked(api.rerunJob).mock.calls[0]![1];
      const operationFlags = [
        'republishOnly',
        'regenerateStudyTextAudio',
        'regeneratePronunciationMainAudio',
        'regeneratePronunciationChunkAudio',
      ] as const;
      for (const flag of operationFlags) {
        expect(request?.[flag] ?? false, flag).toBe(Object.hasOwn(payload, flag));
      }
    });

    it(
      'submits custom rerun payload values',
      async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const user = createTimerAwareMinimalUser();
        await renderPublishedAssignment();
        openAdvancedActions();

        await openTechnicalRerunSettings(user);
        await user.click(screen.getByRole('checkbox', { name: /Study-text audio/i }));
        const studyTextSettings = getCustomRerunSettingsGroup(/^Study-text settings$/i);
        fireEvent.change(within(studyTextSettings).getByRole('textbox', { name: /^Voice ID$/i }), {
          target: { value: 'voice-new' },
        });
        fireEvent.change(within(studyTextSettings).getByRole('textbox', { name: /^Accent$/i }), {
          target: { value: 'british' },
        });
        fireEvent.change(within(studyTextSettings).getByRole('combobox', { name: /^Strategy$/i }), {
          target: { value: 'dialogue' },
        });
        expect(
          (
            within(studyTextSettings).getByRole('combobox', {
              name: /^Model$/i,
            }) as HTMLSelectElement
          ).value,
        ).toBe('eleven_v3');
        fireEvent.change(screen.getByPlaceholderText('e.g. es'), { target: { value: 'es' } });
        fireEvent.change(screen.getByPlaceholderText('0.42'), { target: { value: '0.42' } });
        fireEvent.change(screen.getByPlaceholderText('7'), { target: { value: '7' } });

        await user.click(screen.getByRole('button', { name: /Queue custom rerun/i }));

        await waitFor(() => {
          expect(api.rerunJob).toHaveBeenCalledWith(
            'job-1',
            expect.objectContaining({
              regenerateStudyTextAudio: true,
              studyTextVoiceId: 'voice-new',
              studyTextVoiceAccent: 'british',
              studyTextTtsStrategy: 'dialogue',
              studyTextTtsProvider: 'elevenlabs',
              studyTextTtsModel: 'eleven_v3',
              studyTextDialogueLanguage: 'es',
              studyTextDialogueStability: 0.42,
              studyTextDialogueSeed: 7,
            }),
          );
        });
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'defaults pronunciation chunks to Gemini when no draft is linked',
      async () => {
        const user = createMinimalUser();
        const _rendered = await renderPublishedAssignment({
          status: {
            draftId: null,
            pronunciationMode: 'connected_speech',
          },
        });
        openAdvancedActions();

        await openTechnicalRerunSettings(user);
        await user.click(screen.getByRole('checkbox', { name: /Pronunciation chunk audio/i }));
        const chunkSettings = getCustomRerunSettingsGroup(/^Pronunciation chunk settings$/i);

        expect(
          (
            within(chunkSettings).getByRole('combobox', {
              name: /^Provider$/i,
            }) as HTMLSelectElement
          ).value,
        ).toBe('gemini');
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'limits elevenlabs rerun model choices to valid paths',
      async () => {
        const user = createMinimalUser();
        await renderPublishedAssignment();
        openAdvancedActions();

        await openTechnicalRerunSettings(user);
        await user.click(screen.getByRole('checkbox', { name: /Study-text audio/i }));
        await user.click(screen.getByRole('checkbox', { name: /Main pronunciation audio/i }));
        await user.click(screen.getByRole('checkbox', { name: /Pronunciation chunk audio/i }));
        const studySettings = getCustomRerunSettingsGroup(/^Study-text settings$/i);
        const mainSettings = getCustomRerunSettingsGroup(/^Main pronunciation settings$/i);
        const chunkSettings = getCustomRerunSettingsGroup(/^Pronunciation chunk settings$/i);
        fireEvent.change(within(chunkSettings).getByRole('combobox', { name: /^Provider$/i }), {
          target: { value: 'elevenlabs' },
        });

        const studyModel = within(studySettings).getByRole('combobox', { name: /^Model$/i });
        const mainModel = within(mainSettings).getByRole('combobox', { name: /^Model$/i });
        const chunkModel = within(chunkSettings).getByRole('combobox', { name: /^Model$/i });

        expect(within(studyModel).queryByRole('option', { name: 'eleven_v3' })).toBeNull();
        expect(within(mainModel).queryByRole('option', { name: 'eleven_v3' })).toBeNull();
        expect(within(chunkModel).queryByRole('option', { name: 'eleven_v3' })).toBeNull();

        fireEvent.change(within(studySettings).getByRole('combobox', { name: /^Strategy$/i }), {
          target: { value: 'dialogue' },
        });
        expect(within(studyModel).getByRole('option', { name: 'eleven_v3' })).toBeTruthy();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'resets custom rerun settings when resuming a different assignment',
      async () => {
        const user = createMinimalUser();
        const jobA = makeJobStatus({
          jobId: 'job-a',
          studentId: 'student-alex',
          state: 'succeeded',
          htmlUrl: 'https://example.com/job-a.html',
          ttsProvider: 'elevenlabs',
          ttsModel: 'eleven_flash_v2_5',
        });
        const jobB = makeJobStatus({
          jobId: 'job-b',
          studentId: 'student-bella',
          state: 'succeeded',
          htmlUrl: 'https://example.com/job-b.html',
          ttsProvider: 'google',
          ttsModel: 'studio',
        });

        const rendered = await renderPublishedAssignment({
          status: jobA,
          jobs: [jobA, jobB],
        });
        openAdvancedActions();

        await openTechnicalRerunSettings(user);
        await user.click(screen.getByRole('checkbox', { name: /Study-text audio/i }));
        let studySettings = getCustomRerunSettingsGroup(/^Study-text settings$/i);
        fireEvent.change(within(studySettings).getByRole('textbox', { name: /^Voice ID$/i }), {
          target: { value: 'voice-from-a' },
        });
        fireEvent.change(within(studySettings).getByRole('combobox', { name: /^Provider$/i }), {
          target: { value: 'elevenlabs' },
        });

        vi.mocked(api.getJobStatus).mockResolvedValueOnce(jobB);
        vi.mocked(api.fetchJobProvenance).mockResolvedValueOnce({
          job: { sourceJobId: 'job-a' },
          promptPackage: { id: 'pkg-1' },
          draft: { id: 'draft-1' },
          tts: null,
          pronunciationWarnings: [],
          lineage: {},
          actions: [],
        } as never);

        rendered.unmount();
        globalThis.history.replaceState(null, '', '/?jobId=job-b');
        renderMinimalAssignment();

        await waitFor(() => {
          expect(screen.getAllByText(/Job ID: job-b/i).length).toBeGreaterThan(0);
        });

        openAdvancedActions();
        await openTechnicalRerunSettings(user);
        await user.click(screen.getByRole('checkbox', { name: /Study-text audio/i }));
        studySettings = getCustomRerunSettingsGroup(/^Study-text settings$/i);

        expect(
          (
            within(studySettings).getByRole('combobox', {
              name: /^Provider$/i,
            }) as HTMLSelectElement
          ).value,
        ).toBe('google');
        expect(
          (within(studySettings).getByRole('combobox', { name: /^Model$/i }) as HTMLSelectElement)
            .value,
        ).toBe('studio');
        expect(
          (within(studySettings).getByRole('textbox', { name: /^Voice ID$/i }) as HTMLInputElement)
            .value,
        ).toBe('');

        await user.click(screen.getByRole('button', { name: /Queue custom rerun/i }));

        await waitFor(() => {
          expect(api.rerunJob).toHaveBeenLastCalledWith(
            'job-b',
            expect.objectContaining({
              regenerateStudyTextAudio: true,
              studyTextTtsProvider: 'google',
              studyTextTtsModel: 'studio',
            }),
          );
        });
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'queues a republish-only rerun action for the current job',
      async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const user = createTimerAwareMinimalUser();
        await renderPublishedAssignment();
        openAdvancedActions();

        await user.click(screen.getByRole('button', { name: /Republish published version/i }));

        await waitFor(() => {
          expect(api.rerunJob).toHaveBeenCalledWith('job-1', { republishOnly: true });
        });
        expect(screen.getByText('Rerun queued')).toBeTruthy();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'keeps advanced actions open when a queued rerun switches to a new job id',
      async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const user = createTimerAwareMinimalUser();
        vi.mocked(api.rerunJob).mockResolvedValueOnce({
          success: true,
          message: 'Republish queued for follow-up job',
          jobId: 'job-2',
          actionType: 'rerun',
        });

        await renderPublishedAssignment();
        openAdvancedActions();
        vi.mocked(api.getJobStatus).mockResolvedValueOnce(
          makeJobStatus({
            jobId: 'job-2',
            state: 'queued',
          }) as never,
        );

        await user.click(screen.getByRole('button', { name: /Republish published version/i }));

        await waitFor(() => {
          expect(api.rerunJob).toHaveBeenCalledWith('job-1', { republishOnly: true });
          expect(screen.getByText('Republish queued for follow-up job')).toBeTruthy();
          expect(screen.queryByRole('button', { name: /Hide advanced actions/i })).toBeNull();
          expect(screen.queryByRole('button', { name: /Refresh actions/i })).toBeNull();
          expect(screen.getAllByText(/Job ID: job-2/i).length).toBeGreaterThan(0);
        });
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'offers cancellation without reopening Share while a historical job is running',
      async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const user = createTimerAwareMinimalUser();
        let resolveCancel!: (value: Awaited<ReturnType<typeof api.cancelJob>>) => void;
        vi.mocked(api.cancelJob).mockReturnValueOnce(
          new Promise((resolve) => {
            resolveCancel = resolve;
          }),
        );
        const publishedAssignment = await renderPublishedAssignment({
          status: {
            state: 'running',
            publishTarget: 'html',
            htmlUrl: null,
          },
        });
        const runningStatus = publishedAssignment.status;
        vi.mocked(api.getJobStatus)
          .mockResolvedValueOnce({
            ...runningStatus,
            state: 'running',
          } as never)
          .mockResolvedValueOnce({
            ...runningStatus,
            state: 'failed',
            error: 'cancelled: duplicate run',
          } as never);

        const reviewHeading = screen.getByRole('heading', { name: /Review and share/i });
        const reviewSection = reviewHeading.closest('section');
        if (!reviewSection) {
          throw new Error('Expected review section to be rendered');
        }
        expect(
          within(reviewSection).queryByRole('button', { name: /Share assignment/i }),
        ).toBeNull();
        expect(screen.queryByPlaceholderText('reason for cancellation')).toBeNull();

        const cancelButton = within(reviewSection).getByRole('button', { name: /^Cancel$/i });
        expect(cancelButton.className).toContain('product-button');
        expect(cancelButton.className).toContain('product-button--secondary');
        expect(cancelButton.className).not.toContain('minimal-secondary');

        await user.click(cancelButton);

        const busyCancelButton = within(reviewSection).getByRole('button', {
          name: /^Cancelling\.\.\.$/i,
        });
        expect(busyCancelButton.getAttribute('aria-busy')).toBe('true');
        expect((busyCancelButton as HTMLButtonElement).disabled).toBe(true);

        resolveCancel({
          success: true,
          message: 'Job cancelled',
          actionType: 'cancel',
          jobId: 'job-1',
        });

        await waitFor(() => {
          expect(api.cancelJob).toHaveBeenCalledWith('job-1');
        });
        expect(screen.getByText(/Job cancelled/i)).toBeTruthy();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'hides cancel for terminal jobs in review without duplicating it in advanced actions',
      async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await renderPublishedAssignment({ status: { state: 'succeeded' } });
        openAdvancedActions();

        const reviewHeading = screen.getByRole('heading', { name: /Review and share/i });
        const reviewSection = reviewHeading.closest('section');
        if (!reviewSection) {
          throw new Error('Expected review section to be rendered');
        }
        expect(within(reviewSection).queryByRole('button', { name: /^Cancel$/i })).toBeNull();

        const actionsHeading = screen.getByRole('heading', { name: /Republish and recovery/i });
        const actionsSection = actionsHeading.closest('section');
        if (!actionsSection) {
          throw new Error('Expected job actions section to be rendered');
        }
        expect(within(actionsSection).queryByRole('heading', { name: /Job controls/i })).toBeNull();
        expect(within(actionsSection).queryByRole('button', { name: /Cancel job/i })).toBeNull();
        expect(
          screen.queryByText(/Cancel is only available for queued or running jobs\./i),
        ).toBeNull();
        const support = screen.getByText(/^Support details$/i).closest('details')!;
        expect(actionsSection.contains(support)).toBe(false);
        expect(within(support).queryByRole('region', { name: /Quick reruns/i })).toBeNull();
        expect(
          within(support).queryByRole('button', { name: /^Technical rerun settings$/i }),
        ).toBeNull();
        expect(within(actionsSection).getByRole('region', { name: /Quick reruns/i })).toBeTruthy();
        expect(
          within(actionsSection).getByRole('button', { name: /^Technical rerun settings$/i }),
        ).toBeTruthy();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );
  });
}
