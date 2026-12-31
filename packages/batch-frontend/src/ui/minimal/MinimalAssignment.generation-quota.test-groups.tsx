import { fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, it } from 'vitest';

import type * as ApiTypes from '../../utils/api';
import {
  testAct as act,
  testApi as api,
  createMinimalUser,
  createTimerAwareMinimalUser,
  testExpect as expect,
  INTEGRATION_TEST_TIMEOUT_MS,
  now,
  preparePromptReady,
  previewCurrentDraft,
  renderGenerationReadyAssignment,
  renderMinimalAssignment,
  renderPromptReadyAssignment,
  renderResumedAssignment,
  testScreen as screen,
  setupMinimalAssignmentTest,
  UI_WAIT_TIMEOUT_MS,
  testVi as vi,
  testWaitFor as waitFor,
} from './MinimalAssignment.test-harness';
import { makeAssignmentText, typedDraftFields } from './MinimalAssignment.typed-test-fixtures';

export function registerGenerationDefaultsTests() {
  describe('MinimalAssignment - generation defaults', () => {
    beforeEach(() => {
      setupMinimalAssignmentTest();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it(
      'rejoins the server run in a tab that has no record of it and saves without dispatching twice',
      async () => {
        const user = createMinimalUser();
        vi.mocked(api.generateDraft).mockImplementationOnce(() => new Promise(() => {}));
        const first = await renderResumedAssignment();
        await user.click(screen.getByRole('button', { name: 'Generate' }));
        await screen.findByText('Usually takes 1–3 minutes');
        const runId = vi.mocked(api.generateDraft).mock.calls[0]![0].runId;
        expect(location.search).toContain('sessionId=session-resumed');
        first.unmount();
        // A new tab has no record of the run. The server names it.
        sessionStorage.clear();
        vi.mocked(api.fetchGenerationRecovery).mockResolvedValue({ runId: runId!, draft: null });
        vi.mocked(api.fetchDraftGenerationStatus)
          .mockResolvedValueOnce({ status: 'running', durationMs: 190000 })
          .mockResolvedValue({
            status: 'succeeded',
            durationMs: 194000,
            result: {
              ...typedDraftFields(makeAssignmentText('# Recovered draft')),
              text: makeAssignmentText('# Recovered draft'),
              provider: 'openai',
              model: 'gpt-6.3-astra',
              quota: { source: 'hybrid', lastUpdatedAt: now },
            },
          });
        renderMinimalAssignment();
        await screen.findByText('Taking longer than usual. Still generating');
        expect(api.fetchDraftGenerationStatus).toHaveBeenCalledWith(runId, 'pkg-1');
        expect(screen.getByRole('timer').textContent).toMatch(/^3:1[0-4]$/);
        await screen.findByText('Recovered draft', {}, { timeout: 7000 });
        await waitFor(() =>
          expect(api.updateAssignmentSessionRecovery).toHaveBeenCalledWith(
            'session-resumed',
            expect.objectContaining({ patch: expect.objectContaining({ draftId: 'draft-1' }) }),
          ),
        );
        expect(api.generateDraft).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('timer')).toBeNull();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'restores the replaced draft only when asked and without generating',
      async () => {
        const user = createMinimalUser();
        const first = await renderResumedAssignment();
        await user.click(screen.getByRole('button', { name: 'Generate' }));
        await waitFor(() => expect(api.generateDraft).toHaveBeenCalledTimes(1));
        first.unmount();
        vi.mocked(api.generateDraft).mockClear();
        vi.mocked(api.updateAssignmentSessionRecovery).mockClear();
        vi.mocked(api.fetchGenerationRecovery).mockResolvedValue({
          runId: null,
          draft: { id: 'draft-old', promptPackageId: 'pkg-old' },
        });
        renderMinimalAssignment();
        const restore = await screen.findByRole('button', { name: 'Restore saved draft' });
        expect(api.updateAssignmentSessionRecovery).not.toHaveBeenCalled();
        await user.click(restore);
        await waitFor(() =>
          expect(api.updateAssignmentSessionRecovery).toHaveBeenCalledWith('session-resumed', {
            expectedRevision: expect.any(Number),
            patch: { promptPackageId: 'pkg-old', draftId: 'draft-old' },
          }),
        );
        expect(api.generateDraft).not.toHaveBeenCalled();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'follows a pending replacement on reload and opens what the server saved once',
      async () => {
        const first = await renderResumedAssignment({
          draftText: makeAssignmentText('# Original'),
        });
        first.unmount();
        const saved = await api.fetchAssignmentSession('session-resumed');
        const generation = {
          runId: 'pending-replacement',
          promptPackageId: 'pkg-replacement',
          status: 'running' as const,
        };
        vi.mocked(api.listAssignmentSessions).mockResolvedValue({
          sessions: [{ ...saved, generation }],
          total: 1,
          limit: 20,
        });
        vi.mocked(api.fetchAssignmentSession).mockResolvedValue({ ...saved, generation });
        vi.mocked(api.fetchGenerationRecovery).mockResolvedValue({
          runId: 'pending-replacement',
          runPromptPackageId: 'pkg-replacement',
          draft: null,
        });
        vi.mocked(api.fetchDraftGenerationStatus).mockResolvedValueOnce({
          status: 'running',
          durationMs: 190000,
        });
        renderMinimalAssignment();
        await screen.findByText('Taking longer than usual. Still generating');
        expect(api.fetchDraftGenerationStatus).toHaveBeenCalledWith(
          'pending-replacement',
          'pkg-replacement',
        );
        // The page keeps the old assignment until the saved one is read. It must not rejoin the
        // ended run meanwhile, and a failed read waits for the tutor.
        vi.mocked(api.fetchDraftGenerationStatus).mockClear();
        vi.mocked(api.fetchDraftGenerationStatus).mockResolvedValue({
          status: 'succeeded',
          durationMs: 194000,
          delivery: { state: 'attached', draftId: 'draft-1' },
        });
        vi.mocked(api.fetchAssignmentSession).mockImplementation(
          () =>
            new Promise((_, reject) => {
              setTimeout(() => reject(new Error('offline')), 300);
            }),
        );
        const check = await screen.findByRole(
          'button',
          { name: 'Check status' },
          { timeout: 7000 },
        );
        expect(api.fetchDraftGenerationStatus).toHaveBeenCalledTimes(1);
        vi.mocked(api.fetchAssignmentSession).mockResolvedValue({
          ...saved,
          revision: saved.revision + 10,
          generation: null,
        });
        const oldDraft = await api.fetchDraft('draft-1');
        vi.mocked(api.fetchDraft).mockResolvedValue({
          ...oldDraft,
          ...typedDraftFields(makeAssignmentText('# Replacement')),
          text: makeAssignmentText('# Replacement'),
          workingVersion: 2,
        });
        await waitFor(() => expect(check).toHaveProperty('disabled', false));
        fireEvent.click(check);
        await screen.findByText('Replacement');
        expect(api.fetchDraftGenerationStatus).toHaveBeenCalledTimes(2);
        expect(api.generateDraft).not.toHaveBeenCalled();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it.each([
      { step: 'transcript', saves: true },
      { step: 'transcript', saves: false },
      { step: 'guidance', saves: true },
      { step: 'guidance', saves: false },
    ])(
      'keeps a $step edit when a followed generation ends before its autosave (save works: $saves)',
      async ({ step, saves }) => {
        const first = await renderResumedAssignment();
        first.unmount();
        const inSource = step === 'transcript';
        const settled = await api.fetchAssignmentSession('session-resumed');
        const material = {
          mode: 'generated' as const,
          sourceUrl: '',
          sourceText: '',
          sourceTextUrl: '',
        };
        // The server's copy. Reopening reads it, so an unsaved edit would disappear.
        let session = {
          ...settled,
          promptPackageId: null,
          material,
          confirmedStep: inSource ? ('student' as const) : ('source' as const),
          confirmed: {
            ...settled.confirmed,
            source: inSource ? null : settled.confirmed.source,
            context: null,
          },
          generation: { runId: 'old-run', promptPackageId: 'pkg-old', status: 'running' as const },
        } as typeof settled;
        let transcript = await api.fetchRecordingTranscript('rec-1');
        vi.mocked(api.listAssignmentSessions).mockImplementation(async () => ({
          sessions: [session],
          total: 1,
          limit: 20,
        }));
        vi.mocked(api.fetchAssignmentSession).mockImplementation(async () => session);
        vi.mocked(api.fetchRecordingTranscript).mockImplementation(async () => transcript);
        vi.mocked(api.updateRecordingTranscript).mockImplementation(async (_id, text) => {
          if (!saves) throw new Error('offline');
          transcript = { ...transcript, text, workingVersion: transcript.workingVersion! + 1 };
          return transcript;
        });
        vi.mocked(api.updateAssignmentSessionRecovery).mockImplementation(async (_id, request) => {
          if (!saves) throw new Error('offline');
          session = {
            ...session,
            ...request.patch,
            revision: session.revision + 1,
          } as typeof session;
          return session;
        });
        let follow = (_: Awaited<ReturnType<typeof api.fetchGenerationRecovery>>) => {};
        vi.mocked(api.fetchGenerationRecovery)
          .mockResolvedValue({ runId: null, draft: null })
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                follow = resolve;
              }),
          );
        let settle = (_: Awaited<ReturnType<typeof api.fetchDraftGenerationStatus>>) => {};
        vi.mocked(api.fetchDraftGenerationStatus).mockImplementation(
          () =>
            new Promise((resolve) => {
              settle = resolve;
            }),
        );
        renderMinimalAssignment();
        const field = () =>
          screen.getByRole<HTMLTextAreaElement>('textbox', {
            name: inSource ? 'Transcript text' : /Lesson guidance/i,
          });
        await waitFor(() => expect(field().readOnly).toBe(false));
        await waitFor(() => expect(api.fetchGenerationRecovery).toHaveBeenCalled());

        // Typed just before the page starts to follow the run, and not saved when the run ends.
        fireEvent.change(field(), { target: { value: 'My unsaved edit' } });
        await act(async () =>
          follow({ runId: 'old-run', runPromptPackageId: 'pkg-old', draft: null }),
        );
        await waitFor(() => expect(api.fetchDraftGenerationStatus).toHaveBeenCalled());
        expect(field().readOnly).toBe(true);
        vi.mocked(api.fetchAssignmentSession).mockClear();
        session = { ...session, generation: null };
        await act(async () =>
          settle({
            status: 'succeeded',
            durationMs: 1000,
            delivery: { state: 'set_aside', draftId: 'draft-old' },
          }),
        );

        if (saves) {
          await screen.findByText(/so the new draft was not used/);
          expect(inSource ? transcript.text : session.teacherNotes).toBe('My unsaved edit');
        }
        await waitFor(() => expect(field().readOnly).toBe(false));
        expect(field().value).toBe('My unsaved edit');
        expect(api.fetchAssignmentSession).toHaveBeenCalledTimes(saves ? 1 : 0);
        expect(api.generateDraft).not.toHaveBeenCalled();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'does not generate over a draft that another tab saved and this one never showed',
      async () => {
        const { user } = await renderResumedAssignment();
        const save = vi.mocked(api.updateAssignmentSessionRecovery).getMockImplementation()!;
        vi.mocked(api.updateAssignmentSessionRecovery).mockImplementation(async (id, request) => ({
          ...(await save(id, request)),
          draftId: 'draft-from-another-tab',
        }));
        vi.mocked(api.confirmAssignmentSessionStep).mockClear();
        await user.click(await screen.findByRole('button', { name: 'Generate' }));
        await screen.findByText(/changed in another tab\. Nothing was sent to the AI/);
        expect(api.confirmAssignmentSessionStep).not.toHaveBeenCalled();
        expect(api.generateDraft).not.toHaveBeenCalled();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'rechecks an unconfirmed run instead of paying for a second one',
      async () => {
        const first = await renderResumedAssignment();
        first.unmount();
        vi.mocked(api.fetchGenerationRecovery).mockResolvedValue({
          runId: 'unconfirmed-run',
          draft: null,
        });
        vi.useFakeTimers({ shouldAdvanceTime: true });
        vi.mocked(api.fetchDraftGenerationStatus).mockRejectedValue(new Error('offline'));
        renderMinimalAssignment();
        await vi.waitFor(() => expect(api.fetchDraftGenerationStatus).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(13000);
        fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
        vi.mocked(api.fetchDraftGenerationStatus).mockResolvedValue({
          status: 'failed',
          durationMs: 1000,
          failureCode: 'generation_output_unusable',
        });
        await vi.advanceTimersByTimeAsync(5000);
        await screen.findByText(/This attempt used AI tokens and may be charged/);
        expect(screen.getByRole('button', { name: 'Generate again' })).toBeTruthy();
        expect(api.generateDraft).not.toHaveBeenCalled();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it('uses generation defaults without exposing provider, model, or quota controls', async () => {
      const user = createMinimalUser();
      await renderGenerationReadyAssignment();

      expect(screen.queryByRole('combobox', { name: /Generation provider/i })).toBeNull();
      expect(screen.queryByRole('combobox', { name: /Generation model/i })).toBeNull();
      expect(screen.queryByText(/Generation settings/i)).toBeNull();
      expect(screen.queryByText(/Generation limits/i)).toBeNull();
      expect(screen.queryByText(/RPM:/i)).toBeNull();
      expect(screen.queryByText(/TPM:/i)).toBeNull();
      expect(screen.queryByText(/RPD:/i)).toBeNull();
      expect(screen.getByRole('button', { name: /^Generate$/i }).className).toContain(
        'minimal-secondary',
      );

      await user.click(screen.getByRole('button', { name: /^Generate$/i }));

      await waitFor(() => {
        expect(api.generateDraft).toHaveBeenCalledWith({
          promptPackageId: 'pkg-1',
          runId: expect.any(String),
          assignment: {
            sessionId: expect.any(String),
            replaces: { draftId: 'draft-1', workingVersion: 1 },
          },
        });
      });
      expect(await screen.findByText('Generated assignment draft')).toBeTruthy();
      expect(screen.queryByText(/Assignment draft ready\. Review and edit below\./i)).toBeNull();
      expect(screen.getByRole('button', { name: 'Your goal' }).getAttribute('aria-current')).toBe(
        'page',
      );
    });

    it(
      'keeps generate draft hidden until the assignment stage is ready',
      async () => {
        const user = createMinimalUser();
        renderMinimalAssignment();

        expect(screen.queryByRole('button', { name: /^Generate$/i })).toBeNull();

        await preparePromptReady(user);

        expect(await screen.findByText('Generated assignment draft')).toBeTruthy();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'lets the server select the model for the draft',
      async () => {
        const user = createMinimalUser();
        await renderGenerationReadyAssignment();

        await user.click(screen.getByRole('button', { name: /^Generate$/i }));

        await waitFor(() => {
          expect(api.generateDraft).toHaveBeenCalledWith({
            promptPackageId: 'pkg-1',
            runId: expect.any(String),
            assignment: {
              sessionId: expect.any(String),
              replaces: { draftId: 'draft-1', workingVersion: 1 },
            },
          });
        });
        expect(await screen.findByText('Generated assignment draft')).toBeTruthy();
        expect(screen.queryByText(/Assignment draft ready\. Review and edit below\./i)).toBeNull();
        expect(screen.getByRole('button', { name: 'Your goal' }).getAttribute('aria-current')).toBe(
          'page',
        );
        await waitFor(() => {
          expect(api.updateDraft).toHaveBeenCalledWith(
            'draft-1',
            makeAssignmentText('# Generated assignment draft'),
            1,
          );
        });
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'recovers edited session notes without confirming them',
      async () => {
        const { user } = await renderPromptReadyAssignment();
        await user.click(screen.getByRole('button', { name: /Teaching context/i }));
        await screen.findByRole('textbox', { name: /Lesson guidance/i });
        vi.mocked(api.confirmStudentAssignmentSession).mockClear();
        vi.mocked(api.updateAssignmentSessionRecovery).mockClear();
        vi.mocked(api.confirmAssignmentSessionStep).mockClear();
        vi.useFakeTimers();

        fireEvent.change(screen.getByRole('textbox', { name: /Lesson guidance/i }), {
          target: { value: 'Use more travel vocabulary.' },
        });

        await act(async () => {
          vi.advanceTimersByTime(1500);
          await Promise.resolve();
        });

        expect(api.updateAssignmentSessionRecovery).toHaveBeenCalledWith(
          'session-1',
          expect.objectContaining({
            patch: expect.objectContaining({ teacherNotes: 'Use more travel vocabulary.' }),
          }),
        );
        expect(api.confirmAssignmentSessionStep).not.toHaveBeenCalled();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );
  });
}

export function registerGenerationThrottleTests() {
  describe('MinimalAssignment - generation throttle and error flows', () => {
    beforeEach(() => {
      setupMinimalAssignmentTest();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it(
      'preserves the latest manual edit when autosave overlaps an older save',
      async () => {
        const firstSavedDraft = {
          ...typedDraftFields(makeAssignmentText('# First autosave')),
          id: 'draft-1',
          promptPackageId: 'pkg-1',
          studentId: null,
          storageUri: 'memory://drafts/draft-1',
          createdBy: 'user-1',
          text: makeAssignmentText('# First autosave'),
          workingVersion: 2,
          contentHash: 'a'.repeat(64),
          createdAt: now,
          updatedAt: now,
        };
        const finalSavedDraft = {
          ...firstSavedDraft,
          ...typedDraftFields(makeAssignmentText('# Final autosave')),
          text: makeAssignmentText('# Final autosave'),
          workingVersion: 3,
        };
        let resolveFirstSave: (value: typeof firstSavedDraft) => void = () => {};
        vi.mocked(api.updateDraft)
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolveFirstSave = resolve;
              }),
          )
          .mockResolvedValueOnce(finalSavedDraft);

        await renderGenerationReadyAssignment();
        vi.useFakeTimers();
        const draftTitle = screen.getByRole('textbox', {
          name: /^Assignment title$/i,
        }) as HTMLElement;

        draftTitle.textContent = 'First autosave';
        fireEvent.input(draftTitle);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5000);
        });
        expect(api.updateDraft).toHaveBeenCalledWith('draft-1', expect.any(String), 1);
        expect(JSON.parse(vi.mocked(api.updateDraft).mock.calls[0]![1]).metadata.title).toBe(
          'First autosave',
        );

        draftTitle.textContent = 'Final autosave';
        fireEvent.input(draftTitle);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5000);
        });
        expect(api.updateDraft).toHaveBeenCalledTimes(1);

        await act(async () => {
          resolveFirstSave(firstSavedDraft);
          await Promise.resolve();
        });
        expect(draftTitle.textContent).toBe('Final autosave');

        await act(async () => {
          await vi.advanceTimersByTimeAsync(5000);
        });
        expect(api.updateDraft).toHaveBeenCalledWith('draft-1', expect.any(String), 2);
        expect(JSON.parse(vi.mocked(api.updateDraft).mock.calls[1]![1]).metadata.title).toBe(
          'Final autosave',
        );
        expect(draftTitle.textContent).toBe('Final autosave');
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'releases runtime RPM quota lock after minute window rollover',
      async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          vi.setSystemTime(new Date('2026-02-18T00:00:40.000Z'));
          const user = createTimerAwareMinimalUser();
          vi.mocked(api.generateDraft).mockResolvedValueOnce({
            ...typedDraftFields(makeAssignmentText('# Generated assignment draft')),
            text: makeAssignmentText('# Generated assignment draft'),
            provider: 'openai',
            model: 'gpt-5.2',
            quota: {
              source: 'provider',
              lastUpdatedAt: '2026-02-18T00:00:30.000Z',
              rpmBudget: 5,
              rpmUsed: 5,
              rpmRemaining: 0,
            },
          });

          await renderResumedAssignment();

          const generateDraftButton = screen.getByRole('button', {
            name: /^Generate$/i,
          });
          await user.click(generateDraftButton);

          await waitFor(() => {
            expect(screen.getByText(/Per-minute request budget exhausted/i)).toBeTruthy();
          });
          expect(
            (
              screen.getByRole('button', {
                name: /^Generate$/i,
              }) as HTMLButtonElement
            ).disabled,
          ).toBe(true);

          vi.setSystemTime(new Date('2026-02-18T00:01:05.000Z'));
          act(() => {
            vi.advanceTimersByTime(15_000);
          });

          await waitFor(() => {
            expect(
              (
                screen.getByRole('button', {
                  name: /^Generate$/i,
                }) as HTMLButtonElement
              ).disabled,
            ).toBe(false);
          });
          expect(screen.queryByText(/Per-minute request budget exhausted/i)).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'warns that a timed-out generation may still be charged',
      async () => {
        const user = createMinimalUser();
        vi.mocked(api.generateDraft).mockRejectedValueOnce(
          new api.GenerationDraftApiError('Provider timed out', {
            code: 'provider_timeout',
            provider: 'openai',
            model: 'gpt-5.2',
            requestId: 'req-timeout-1',
          }),
        );

        await renderGenerationReadyAssignment();
        await user.click(screen.getByRole('button', { name: /^Generate$/i }));

        await waitFor(() => {
          expect(api.generateDraft).toHaveBeenCalledWith({
            promptPackageId: 'pkg-1',
            runId: expect.any(String),
            assignment: {
              sessionId: expect.any(String),
              replaces: { draftId: 'draft-1', workingVersion: 1 },
            },
          });
        });

        await screen.findByText(
          /failed or timed out before returning an assignment\. This attempt may still be charged/,
        );
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'clears preview readiness and re-gates publish after generated draft replacement',
      async () => {
        const user = createMinimalUser();
        vi.mocked(api.generateDraft).mockResolvedValueOnce({
          ...typedDraftFields(makeAssignmentText('# Generated assignment draft')),
          text: makeAssignmentText('# Generated assignment draft'),
          provider: 'openai',
          model: 'gpt-5.2',
          quota: {
            source: 'hybrid',
            lastUpdatedAt: now,
          },
        });
        await renderGenerationReadyAssignment();

        const draftTitle = screen.getByRole('textbox', { name: /^Assignment title$/i });
        draftTitle.textContent = 'Existing draft';
        fireEvent.input(draftTitle);
        await user.click(
          screen.getByRole('button', { name: /Confirm and continue|Continue to Create/i }),
        );
        await screen.findByRole('heading', { name: /Review and share/i });
        await previewCurrentDraft(user);

        const publishButton = screen.getByRole('button', { name: /Share assignment/i });
        expect((publishButton as HTMLButtonElement).disabled).toBe(false);

        await user.click(screen.getByRole('button', { name: /^Step 4Create$/i }));
        const generateDraftButton = await screen.findByRole('button', {
          name: /^Generate$/i,
        });
        await waitFor(() => {
          expect((generateDraftButton as HTMLButtonElement).disabled).toBe(false);
        });
        await user.click(generateDraftButton);

        await waitFor(() => {
          expect(api.generateDraft).toHaveBeenCalledWith({
            promptPackageId: 'pkg-1',
            runId: expect.any(String),
            assignment: {
              sessionId: expect.any(String),
              replaces: { draftId: 'draft-1', workingVersion: 2 },
            },
          });
          expect(screen.getByText('Generated assignment draft')).toBeTruthy();
        });
        await user.click(
          screen.getByRole('button', { name: /Confirm and continue|Continue to Create/i }),
        );
        await waitFor(() =>
          expect(api.confirmAssignmentSessionStep).toHaveBeenCalledWith(
            'session-resumed',
            expect.objectContaining({ step: 'create' }),
          ),
        );
        await screen.findByRole('heading', { name: /Review and share/i });
        const refreshedPublishButton = screen.getByRole('button', { name: /Share assignment/i });
        expect((refreshedPublishButton as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByRole('button', { name: /Preview assignment/i }).className).toContain(
          'minimal-preview-attention',
        );
        expect(screen.queryByText('Preview required before sharing.')).toBeNull();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      'ignores stale generation responses after flow reset',
      async () => {
        const user = createMinimalUser();
        let resolveGeneration: (value: ApiTypes.GenerateDraftResponse) => void = () => {};
        vi.mocked(api.generateDraft).mockImplementationOnce(
          () =>
            new Promise<ApiTypes.GenerateDraftResponse>((resolve) => {
              resolveGeneration = resolve;
            }),
        );

        await renderResumedAssignment();

        await user.click(screen.getByRole('button', { name: /^Generate$/i }));
        await waitFor(() => {
          expect(api.generateDraft).toHaveBeenCalledWith({
            promptPackageId: 'pkg-1',
            runId: expect.any(String),
            assignment: { sessionId: expect.any(String), replaces: null },
          });
        });

        await user.click(screen.getByRole('button', { name: /Student/i }));
        await user.click(screen.getByRole('button', { name: /Change assignment/i }));

        await act(async () => {
          resolveGeneration({
            ...typedDraftFields(makeAssignmentText('# Stale generated draft')),
            text: makeAssignmentText('# Stale generated draft'),
            provider: 'openai',
            model: 'gpt-5.2',
            quota: {
              source: 'hybrid',
              lastUpdatedAt: now,
            },
          });
          await Promise.resolve();
        });

        await waitFor(
          () => {
            expect(screen.queryByText('Stale generated draft')).toBeNull();
          },
          { timeout: UI_WAIT_TIMEOUT_MS },
        );
        expect(screen.queryByText(/Assignment draft ready/i)).toBeNull();
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );
  });
}
