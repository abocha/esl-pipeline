import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TemplateControlPlaneDto } from '@esl-pipeline/contracts';

import { CalmStudioShell } from '../shell/CalmStudioShell';
import { PromptTemplatesPage } from './PromptTemplatesPage';

const api = vi.hoisted(() => ({
  listTemplateControlPlane: vi.fn(),
  listTemplateRevisions: vi.fn(),
  activateTemplateRevision: vi.fn(),
  importAndActivateShippedTemplate: vi.fn(),
  getTemplateRevision: vi.fn(),
  restoreTemplateRevision: vi.fn(),
  setDefaultTemplateContent: vi.fn(),
  deleteTemplateContent: vi.fn(),
  upsertTemplateContent: vi.fn(),
}));
vi.mock('../../utils/api', () => api);

const state: TemplateControlPlaneDto = {
  templateId: 'hw/fixture.md',
  label: 'Fixture prompt',
  databasePresent: true,
  active: {
    id: 'rev-1',
    versionLabel: 'v1',
    contentHash: 'a'.repeat(64),
    content: 'SAVED PROMPT',
    status: 'active',
    source: 'create',
    createdAt: '2026-12-01T00:00:00Z',
    activatedAt: '2026-12-01T00:00:00Z',
    restoredFromRevisionId: null,
  },
  shipped: null,
  drift: 'not_shipped',
};

beforeEach(() => {
  vi.clearAllMocks();
  api.listTemplateControlPlane.mockResolvedValue({
    items: [state],
    defaultTemplateId: state.templateId,
  });
  api.listTemplateRevisions.mockResolvedValue({ items: [], total: 0 });
  api.deleteTemplateContent.mockResolvedValue(undefined);
});

function renderInShell() {
  const router = createMemoryRouter(
    [
      {
        path: '/',
        element: (
          <CalmStudioShell
            user={{ id: 'admin-1', email: 'admin@example.test', role: 'admin', isActive: true }}
            onLogout={vi.fn()}
          >
            <Outlet />
          </CalmStudioShell>
        ),
        children: [
          { path: 'admin/prompts', element: <PromptTemplatesPage /> },
          { path: 'admins', element: <span>Homework route</span> },
        ],
      },
    ],
    { initialEntries: ['/admin/prompts'] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

async function editDraft(user: ReturnType<typeof userEvent.setup>) {
  const editor = await screen.findByLabelText<HTMLTextAreaElement>('Template content');
  await waitFor(() => expect(editor.value).toBe('SAVED PROMPT'));
  await user.clear(editor);
  await user.type(editor, 'UNSAVED DRAFT');
  return editor;
}

describe('PromptTemplatesPage unsaved draft protection', () => {
  it('asks before workspace navigation discards an unsaved draft', async () => {
    const user = userEvent.setup();
    const router = renderInShell();
    await editDraft(user);

    await user.click(screen.getByRole('link', { name: 'Homework' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    expect(router.state.location.pathname).toBe('/admin/prompts');
    const keep = within(dialog).getByRole('button', { name: 'Keep editing' });
    expect(document.activeElement).toBe(keep);

    await user.click(keep);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(router.state.location.pathname).toBe('/admin/prompts');
    expect(screen.getByDisplayValue('UNSAVED DRAFT')).toBeTruthy();

    await user.click(screen.getByRole('link', { name: 'Homework' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard changes' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/admins'));
  });

  it('does not ask when the active Prompts link keeps the page and its draft', async () => {
    const user = userEvent.setup();
    const router = renderInShell();
    await editDraft(user);

    await user.click(screen.getByRole('link', { name: 'Prompts' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/prompts'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByDisplayValue('UNSAVED DRAFT')).toBeTruthy();
  });

  it('leaves without a prompt when there is no draft', async () => {
    const user = userEvent.setup();
    const router = renderInShell();
    const editor = await screen.findByLabelText<HTMLTextAreaElement>('Template content');
    await waitFor(() => expect(editor.value).toBe('SAVED PROMPT'));

    await user.click(screen.getByRole('link', { name: 'Homework' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/admins'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks the browser to confirm closing or reloading the tab with a draft', async () => {
    const user = userEvent.setup();
    renderInShell();
    const beforeEdit = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeEdit);
    expect(beforeEdit.defaultPrevented).toBe(false);

    await editDraft(user);
    const afterEdit = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterEdit);
    expect(afterEdit.defaultPrevented).toBe(true);
  });

  it('asks once before an activation that would also discard the draft', async () => {
    const user = userEvent.setup();
    api.listTemplateRevisions.mockResolvedValue({
      items: [{ ...state.active, status: 'active', versionNumber: 1 }],
      total: 1,
    });
    renderInShell();
    await editDraft(user);

    const revisions = screen.getByLabelText('Template revisions');
    await user.click(within(revisions).getByRole('button', { name: 'Restore' }));
    const dialogs = screen.getAllByRole('dialog');
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.textContent).toContain('Unsaved edits will be discarded.');
    expect(document.activeElement).toBe(
      within(dialogs[0]!).getByRole('button', { name: 'Cancel' }),
    );
    await user.click(within(dialogs[0]!).getByRole('button', { name: 'Cancel' }));

    expect(api.restoreTemplateRevision).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('UNSAVED DRAFT')).toBeTruthy();
  });

  it('does not ask before inspecting a revision', async () => {
    const user = userEvent.setup();
    api.listTemplateRevisions.mockResolvedValue({
      items: [{ ...state.active, status: 'active', versionNumber: 1 }],
      total: 1,
    });
    api.getTemplateRevision.mockResolvedValue({ ...state.active, content: 'OLDER PROMPT' });
    renderInShell();
    await editDraft(user);

    await user.click(screen.getByRole('button', { name: 'Inspect v1' }));
    expect(await screen.findByLabelText('Active vs v1 diff')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByDisplayValue('UNSAVED DRAFT')).toBeTruthy();
  });

  it('confirms archive in a product dialog with Cancel focused', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    renderInShell();
    await editDraft(user);

    await user.click(screen.getByRole('button', { name: 'Archive Template' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive Fixture prompt?' });
    expect(dialog.textContent).toContain('New prompt packages cannot use it');
    expect(within(dialog).getByText(/unsaved edits will be discarded/i)).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    // jsdom has no native Escape-to-cancel; dispatch the dialog's cancel event instead.
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.deleteTemplateContent).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Archive Template' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Archive template' }),
    );
    await waitFor(() => expect(api.deleteTemplateContent).toHaveBeenCalledWith('hw/fixture.md'));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
