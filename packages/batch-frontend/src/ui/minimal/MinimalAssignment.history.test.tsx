import { fireEvent, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { AssignmentDraftVersion } from '@esl-pipeline/contracts';

import {
  testApi as api,
  now,
  renderResumedAssignment,
  testScreen as screen,
  setupMinimalAssignmentTest,
  testWaitFor as waitFor,
} from './MinimalAssignment.test-harness';
import { makeAssignmentText, typedDraftFields } from './MinimalAssignment.typed-test-fixtures';

const version: AssignmentDraftVersion = {
  id: 'saved-7',
  number: 7,
  origin: 'saved',
  createdAt: now,
  model: null,
  current: false,
  available: true,
  source: 'unverified',
  context: 'same',
  canPreview: true,
  action: 'restore',
};
const text = makeAssignmentText('Earlier draft');
const content = typedDraftFields(text);
beforeEach(() => {
  setupMinimalAssignmentTest();
  vi.mocked(api.fetchDraftVersions).mockResolvedValue({ versions: [version], nextCursor: null });
  vi.mocked(api.fetchDraftVersion).mockResolvedValue({ version, ...content });
});

async function openPreview() {
  fireEvent.click(await screen.findByRole('button', { name: 'History' }));
  fireEvent.click(
    await screen.findByRole('button', { name: /^Version 7.*(Saved draft|Generated).*Preview/ }),
  );
  const dialog = within(screen.getByRole('dialog'));
  await dialog.findByText('Earlier draft');
  return dialog;
}

it('opens a displaced draft from empty Create only after preview and consent, without generation or sharing', async () => {
  vi.mocked(api.fetchGenerationRecovery).mockResolvedValue({
    runId: null,
    draft: { id: 'draft-old', promptPackageId: 'pkg-old' },
  });
  await renderResumedAssignment();
  await screen.findByText(/Open History to check/);
  const session = await api.fetchAssignmentSession('session-resumed');
  const draft = await api.fetchDraft('draft-1');
  vi.mocked(api.restoreDraftVersion)
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValue({
      session: { ...session, revision: session.revision + 1, draftId: draft.id },
      draft: { ...draft, ...content, text },
    });
  const dialog = await openPreview();
  expect(dialog.queryByRole('textbox')).toBeNull();
  expect(dialog.getByText(/transcript may have changed/)).toBeTruthy();
  expect(api.restoreDraftVersion).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: 'Use this version' }));
  expect(api.restoreDraftVersion).toHaveBeenCalledTimes(1);
  await dialog.findByText(/Couldn’t confirm the restore/);
  fireEvent.click(dialog.getByRole('button', { name: 'Use this version' }));
  expect(vi.mocked(api.restoreDraftVersion).mock.calls[1]).toEqual(
    vi.mocked(api.restoreDraftVersion).mock.calls[0],
  );
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Assignment title' }).textContent).toBe(
      'Earlier draft',
    ),
  );
  expect(api.restoreDraftVersion).toHaveBeenCalledWith(session.id, version.id, {
    expectedRevision: session.revision,
    expectedDraft: null,
    action: 'restore',
  });
  expect(api.updateAssignmentSessionRecovery).not.toHaveBeenCalled();
  expect(api.generateDraft).not.toHaveBeenCalled();
  expect(api.shareAssignmentSession).not.toHaveBeenCalled();
});

it('opens a generated copy with its own prompt and requires confirmation again', async () => {
  await renderResumedAssignment({ draftText: makeAssignmentText('My edits') });
  const session = await api.fetchAssignmentSession('session-resumed');
  const draft = await api.fetchDraft('draft-1');
  const generated = {
    ...version,
    origin: 'generated',
    source: 'same',
    model: 'Test model',
  } as const;
  vi.mocked(api.fetchDraftVersions).mockResolvedValue({ versions: [generated], nextCursor: null });
  vi.mocked(api.fetchDraftVersion).mockResolvedValue({ version: generated, ...content });
  const promptPackageId = 'pkg-older';
  vi.mocked(api.fetchPromptPackage).mockResolvedValue({
    ...(await api.fetchPromptPackage('pkg-1')),
    id: promptPackageId,
  });
  vi.mocked(api.restoreDraftVersion).mockResolvedValue({
    session: {
      ...session,
      revision: session.revision + 1,
      promptPackageId,
      confirmedStep: 'context',
      confirmed: { ...session.confirmed, create: null },
    },
    draft: { ...draft, ...content, text, workingVersion: 2, promptPackageId },
  });
  const dialog = await openPreview();
  expect(dialog.getByText('Test model')).toBeTruthy();
  expect(dialog.getByText(/saved draft stays in History/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: 'Use this version' }));
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Assignment title' }).textContent).toBe(
      'Earlier draft',
    ),
  );
  expect(api.fetchPromptPackage).toHaveBeenCalledWith(promptPackageId);
  expect(api.confirmAssignmentSessionStep).not.toHaveBeenCalled();
  expect(api.shareAssignmentSession).not.toHaveBeenCalled();
  expect(api.generateDraft).not.toHaveBeenCalled();
  expect(api.updateDraft).not.toHaveBeenCalled();
});

it('prepares current notes without AI and keeps the working version on a CAS conflict', async () => {
  await renderResumedAssignment({ draftText: makeAssignmentText('My work') });
  const session = await api.fetchAssignmentSession('session-resumed');
  const changed = {
    ...version,
    source: 'same',
    context: 'changed',
    action: 'use_as_basis',
  } as const;
  vi.mocked(api.fetchDraftVersions).mockResolvedValue({ versions: [changed], nextCursor: null });
  vi.mocked(api.fetchDraftVersion).mockResolvedValue({ version: changed, ...content });
  const conflict = (code: string) => ({
    isAxiosError: true,
    response: { status: 409, data: { code } },
  });
  vi.mocked(api.restoreDraftVersion)
    .mockRejectedValueOnce(conflict('assignment_version_prompt_required'))
    .mockRejectedValueOnce(conflict('artifact_working_conflict'));
  const dialog = await openPreview();
  fireEvent.click(dialog.getByRole('button', { name: 'Use as basis for current notes' }));
  await dialog.findByText(/changed in another tab/);
  expect(dialog.getByRole('button', { name: 'Use as basis for current notes' })).toHaveProperty(
    'disabled',
    true,
  );
  const expected = {
    expectedRevision: session.revision,
    expectedDraft: { id: 'draft-1', workingVersion: 1 },
    action: 'use_as_basis',
  };
  expect(api.restoreDraftVersion).toHaveBeenNthCalledWith(1, session.id, version.id, expected);
  expect(api.restoreDraftVersion).toHaveBeenNthCalledWith(2, session.id, version.id, {
    ...expected,
    promptPackageId: 'pkg-1',
  });
  expect(api.generateDraft).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }));
  expect(screen.getByRole('textbox', { name: 'Assignment title' }).textContent).toBe('My work');
});

it('discards a preview instead of rebasing consent after another tab changes the session', async () => {
  await renderResumedAssignment({ draftText: makeAssignmentText('My work') });
  const session = await api.fetchAssignmentSession('session-resumed');
  const dialog = await openPreview();
  const use = dialog.getByRole('button', { name: 'Use this version' });
  vi.mocked(api.fetchAssignmentSession).mockResolvedValue({
    ...session,
    revision: session.revision + 1,
  });
  fireEvent.focus(window);
  await waitFor(() => expect(use.isConnected).toBe(false));
  expect(screen.queryByText('Earlier draft')).toBeNull();
  expect(api.restoreDraftVersion).not.toHaveBeenCalled();
});

it('keeps unsaved edits while inspecting another version', async () => {
  await renderResumedAssignment({ draftText: makeAssignmentText('My work') });
  const title = screen.getByRole('textbox', { name: 'Assignment title' });
  title.textContent = 'Unsaved work';
  fireEvent.input(title);
  const dialog = await openPreview();
  expect(dialog.getByRole('button', { name: 'Use this version' })).toHaveProperty('disabled', true);
  fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }));
  expect(title.textContent).toBe('Unsaved work');
  expect(api.restoreDraftVersion).not.toHaveBeenCalled();
});

it('allows inspection during generation but cannot restore or start another run', async () => {
  await renderResumedAssignment({ draftText: makeAssignmentText('My work') });
  vi.mocked(api.generateDraft).mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
  await waitFor(() => expect(api.generateDraft).toHaveBeenCalledTimes(1));
  const dialog = await openPreview();
  expect(dialog.getByRole('button', { name: 'Use this version' })).toHaveProperty('disabled', true);
  expect(dialog.getByText(/Wait for generation/)).toBeTruthy();
  expect(api.restoreDraftVersion).not.toHaveBeenCalled();
  expect(api.generateDraft).toHaveBeenCalledTimes(1);
});

it('paginates past unavailable and redacted versions and only previews changed transcripts', async () => {
  await renderResumedAssignment();
  const changed = { ...version, source: 'changed', action: null } as const;
  vi.mocked(api.fetchDraftVersions)
    .mockResolvedValueOnce({
      versions: [
        { ...version, id: 'missing', available: false, canPreview: false, action: null },
        { ...version, id: 'other', source: 'different', canPreview: false, action: null },
      ],
      nextCursor: 'older',
    })
    .mockResolvedValueOnce({ versions: [changed], nextCursor: null });
  vi.mocked(api.fetchDraftVersion).mockResolvedValue({ version: changed, ...content });
  fireEvent.click(screen.getByRole('button', { name: 'History' }));
  const dialog = within(screen.getByRole('dialog'));
  for (const name of [/Unavailable/, /Different lesson source/]) {
    expect(((await dialog.findByRole('button', { name })) as HTMLButtonElement).disabled).toBe(
      true,
    );
  }
  expect(api.fetchDraftVersion).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: 'Show older versions' }));
  fireEvent.click(await dialog.findByRole('button', { name: /Transcript changed/ }));
  await dialog.findByText('Earlier draft');
  expect(api.fetchDraftVersions).toHaveBeenLastCalledWith('session-resumed', 'older');
  expect(dialog.queryByRole('button', { name: /^Use/ })).toBeNull();
});

it('offers only Generate until the assignment has a version', async () => {
  vi.mocked(api.fetchDraftVersions).mockResolvedValue({ versions: [], nextCursor: null });
  await renderResumedAssignment();
  await waitFor(() => expect(api.fetchDraftVersions).toHaveBeenCalled());
  expect(screen.getByRole('button', { name: 'Generate' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'History' })).toBeNull();
});

it.each([
  ['a version and no current draft', false],
  ['a history that could not be checked', true],
])('puts History above Generate for %s', async (_, fails) => {
  if (fails) vi.mocked(api.fetchDraftVersions).mockRejectedValue(new Error('offline'));
  await renderResumedAssignment();
  const history = await screen.findByRole('button', { name: 'History' });
  expect(history.closest('.minimal-stage-panel-header')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Generate' }).parentElement?.textContent).toBe(
    'Generate',
  );
});
