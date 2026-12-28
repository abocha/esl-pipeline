import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TemplateContentResponse, TemplateRevisionListResponse } from '../../utils/api';
import { PromptTemplatesPage } from './PromptTemplatesPage';

const apiMocks = vi.hoisted(() => ({
  activateTemplateRevision: vi.fn(),
  importAndActivateShippedTemplate: vi.fn(),
  deleteTemplateContent: vi.fn(),
  getTemplateContent: vi.fn(),
  listTemplateContents: vi.fn(),
  listTemplateControlPlane: vi.fn(),
  getTemplateRevision: vi.fn(),
  listTemplateRevisions: vi.fn(),
  restoreTemplateRevision: vi.fn(),
  setDefaultTemplateContent: vi.fn(),
  upsertTemplateContent: vi.fn(),
}));

vi.mock('../../utils/api', () => apiMocks);

const STARTER_TEMPLATE_SNIPPET = 'Expert ESL Content Assistant';
const now = '2026-05-01T09:00:00.000Z';

function seedPromptTemplateMocks() {
  apiMocks.listTemplateControlPlane.mockImplementation(async () => {
    const catalog = await apiMocks.listTemplateContents();
    const items = await Promise.all(
      catalog.templates.map(async (option: { id: string; label: string }) => {
        const content = await apiMocks.getTemplateContent(option.id);
        const active = {
          id: content.currentRevisionId,
          versionLabel:
            content.currentRevisionId === 'revision-concurrent'
              ? 'v3'
              : content.currentRevisionId === 'revision-saved'
                ? 'v2'
                : 'v1',
          content: content.content,
          contentHash: 'hash-1',
          status: 'active',
          source: 'create',
          createdAt: now,
          activatedAt: now,
          restoredFromRevisionId: null,
        };
        return {
          templateId: option.id,
          label: option.label,
          databasePresent: true,
          active,
          shipped: {
            content: active.content,
            contentHash: active.contentHash,
            matchingRevision: active,
            imported: true,
          },
          drift: 'in_sync',
        };
      }),
    );
    return { items, defaultTemplateId: catalog.defaultTemplateId };
  });
  apiMocks.listTemplateContents.mockResolvedValue({
    defaultTemplateId: 'hw/default.md',
    templates: [
      { id: 'hw/default.md', label: 'Default Homework' },
      { id: 'hw/alternate.md', label: 'Alternate Homework' },
    ],
  });
  apiMocks.getTemplateContent.mockImplementation(async (templateId: string) => ({
    id: templateId,
    label: templateId === 'hw/alternate.md' ? 'Alternate Homework' : 'Default Homework',
    content: templateId === 'hw/alternate.md' ? 'ALTERNATE TEMPLATE' : 'DEFAULT TEMPLATE',
    currentRevisionId: templateId === 'hw/alternate.md' ? 'revision-2' : 'revision-1',
    updatedAt: now,
  }));
  apiMocks.listTemplateRevisions.mockImplementation(async (templateId: string) => ({
    items: [
      {
        id: templateId === 'hw/alternate.md' ? 'revision-2' : 'revision-1',
        templateId,
        contentHash: 'hash-1',
        source: 'create',
        status: 'active',
        versionNumber: 1,
        versionLabel: 'v1',
        activatedAt: now,
        deprecatedAt: null,
        createdAt: now,
        createdBy: 'user-1',
        restoredFromRevisionId: null,
      },
    ],
    total: 1,
    limit: 25,
    offset: 0,
    order: 'desc',
  }));
  apiMocks.upsertTemplateContent.mockImplementation(
    async (templateId: string, content: string) => ({
      id: templateId,
      label: templateId,
      content,
      currentRevisionId: 'revision-saved',
      updatedAt: now,
    }),
  );
  apiMocks.restoreTemplateRevision.mockResolvedValue({
    id: 'hw/default.md',
    label: 'Default Homework',
    content: 'RESTORED TEMPLATE',
    currentRevisionId: 'revision-restored',
    updatedAt: now,
  });
  apiMocks.activateTemplateRevision.mockResolvedValue({
    id: 'revision-1',
    templateId: 'hw/default.md',
    contentHash: 'hash-1',
    source: 'create',
    status: 'active',
    versionNumber: 1,
    versionLabel: 'v1',
    activatedAt: now,
    deprecatedAt: null,
    createdAt: now,
    createdBy: 'user-1',
    restoredFromRevisionId: null,
    content: 'DEFAULT TEMPLATE',
  });
  apiMocks.deleteTemplateContent.mockResolvedValue(undefined);
  apiMocks.setDefaultTemplateContent.mockImplementation(async (templateId: string) => {
    apiMocks.listTemplateContents.mockResolvedValue({
      defaultTemplateId: templateId,
      templates: [
        { id: 'hw/default.md', label: 'Default Homework' },
        { id: 'hw/alternate.md', label: 'Alternate Homework' },
      ],
    });
    return {
      id: templateId,
      label: templateId === 'hw/alternate.md' ? 'Alternate Homework' : 'Default Homework',
      content: templateId === 'hw/alternate.md' ? 'ALTERNATE TEMPLATE' : 'DEFAULT TEMPLATE',
      currentRevisionId: templateId === 'hw/alternate.md' ? 'revision-2' : 'revision-1',
      updatedAt: now,
    };
  });
}

function renderPromptTemplatesPage() {
  const result = render(
    <MemoryRouter>
      <PromptTemplatesPage />
    </MemoryRouter>,
  );
  result.container.querySelector('.prompt-control-editor')?.setAttribute('open', '');
  return result;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

describe('PromptTemplatesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedPromptTemplateMocks();
  });

  it('shows the empty catalog only after the initial request resolves empty', async () => {
    const catalog = deferred<{ items: []; defaultTemplateId: null }>();
    apiMocks.listTemplateControlPlane.mockReturnValueOnce(catalog.promise);
    renderPromptTemplatesPage();

    expect(screen.queryByText('No active assignment templates')).toBeNull();
    expect(screen.getByRole('status', { name: 'Template catalog' }).textContent).toBe(
      'Loading assignment templates…',
    );
    expect(screen.queryByRole('main')).toBeNull();

    catalog.resolve({ items: [], defaultTemplateId: null });

    const emptyNotice = await screen.findByText('No active assignment templates');
    expect(emptyNotice.closest('[role="status"]')).toBeTruthy();
    expect(screen.queryByText('Loading assignment templates…')).toBeNull();
  });

  it('announces an initial catalog failure and lets the operator retry', async () => {
    const user = userEvent.setup();
    apiMocks.listTemplateControlPlane.mockRejectedValueOnce(new Error('Catalog unavailable'));
    renderPromptTemplatesPage();

    await screen.findByText('Catalog unavailable');
    expect(screen.getByRole('alert').textContent).toBe('Catalog unavailable');
    expect(screen.queryByText('No active assignment templates')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByDisplayValue('DEFAULT TEMPLATE')).toBeTruthy();
    expect(screen.queryByText('Catalog unavailable')).toBeNull();
  });

  it('keeps the loaded template visible during refresh and after a catalog failure', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    await screen.findByDisplayValue('DEFAULT TEMPLATE');
    const revision = within(screen.getByLabelText('Template revisions')).getByText('v1');
    const catalog = deferred<never>();
    apiMocks.listTemplateControlPlane.mockReturnValueOnce(catalog.promise);

    await user.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(screen.getByRole('button', { name: 'Refreshing...' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Template' })).toHaveProperty(
      'value',
      'hw/default.md',
    );
    expect(screen.getByDisplayValue('DEFAULT TEMPLATE')).toBeTruthy();
    expect(revision.isConnected).toBe(true);
    expect(screen.queryByText('No active assignment templates')).toBeNull();

    catalog.reject(new Error('Refresh unavailable'));

    await screen.findByText('Refresh unavailable');
    expect(screen.getByRole('alert').textContent).toBe('Refresh unavailable');
    expect(screen.getByDisplayValue('DEFAULT TEMPLATE')).toBeTruthy();
    expect(revision.isConnected).toBe(true);
  });

  it('loads active templates, selected content, and revision history', async () => {
    renderPromptTemplatesPage();

    expect(await screen.findByRole('heading', { name: /^Prompts$/i })).toBeTruthy();
    expect(await screen.findByDisplayValue('DEFAULT TEMPLATE')).toBeTruthy();
    expect((screen.getByRole('combobox', { name: /Template/i }) as HTMLSelectElement).value).toBe(
      'hw/default.md',
    );
    expect(screen.getAllByText(/v1/).length).toBeGreaterThan(0);
    expect(screen.getByText('Default')).toBeTruthy();
    expect(apiMocks.getTemplateContent).toHaveBeenCalledWith('hw/default.md');
    expect(apiMocks.listTemplateRevisions).toHaveBeenCalledWith('hw/default.md', {
      limit: 25,
      offset: 0,
      order: 'desc',
    });
  });

  it('shows the template-list error without normal empty-state copy', async () => {
    apiMocks.listTemplateContents.mockRejectedValueOnce(new Error('Template catalog unavailable.'));

    renderPromptTemplatesPage();

    expect(await screen.findByText('Template catalog unavailable.')).toBeTruthy();
    expect(screen.queryByText(/No active assignment templates/i)).toBeNull();
    expect(
      screen.queryByText(/Create one from the starter scaffold to unblock generation/i),
    ).toBeNull();
  });

  it('marks the selected active template as default', async () => {
    const user = userEvent.setup();
    apiMocks.listTemplateContents
      .mockResolvedValueOnce({
        defaultTemplateId: 'hw/default.md',
        templates: [
          { id: 'hw/default.md', label: 'Default Homework' },
          { id: 'hw/alternate.md', label: 'Alternate Homework' },
        ],
      })
      .mockResolvedValueOnce({
        defaultTemplateId: 'hw/alternate.md',
        templates: [
          { id: 'hw/default.md', label: 'Default Homework' },
          { id: 'hw/alternate.md', label: 'Alternate Homework' },
        ],
      });
    renderPromptTemplatesPage();
    await screen.findByDisplayValue('DEFAULT TEMPLATE');

    fireEvent.change(screen.getByRole('combobox', { name: /Template/i }), {
      target: { value: 'hw/alternate.md' },
    });
    await screen.findByDisplayValue('ALTERNATE TEMPLATE');
    await user.click(screen.getByRole('button', { name: /Make Default/i }));
    const dialog = screen.getByRole('dialog', { name: 'Make Alternate Homework the default?' });
    expect(dialog.textContent).toContain(
      'New assignments will use Alternate Homework by default instead of Default Homework.',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Make default' }));

    await waitFor(() => {
      expect(apiMocks.setDefaultTemplateContent).toHaveBeenCalledWith('hw/alternate.md');
    });
    expect(screen.getByText(/Alternate Homework is now the default template/i)).toBeTruthy();
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: /Make Default/i }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
  });

  it('saves edited template content and refreshes revision history', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();

    const editor = (await screen.findByLabelText(/Template content/i)) as HTMLTextAreaElement;
    apiMocks.getTemplateContent.mockResolvedValueOnce({
      id: 'hw/default.md',
      label: 'Default Homework',
      content: 'UPDATED TEMPLATE',
      currentRevisionId: 'revision-saved',
      updatedAt: now,
    });
    await user.clear(editor);
    await user.type(editor, 'UPDATED TEMPLATE');
    await user.click(screen.getByRole('button', { name: /Save Template/i }));

    await waitFor(() => {
      expect(apiMocks.upsertTemplateContent).toHaveBeenCalledWith(
        'hw/default.md',
        'UPDATED TEMPLATE',
      );
    });
    expect(screen.getByText(/Template saved/i)).toBeTruthy();
    expect(screen.queryByText('Unsaved')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save Template' })).toHaveProperty('disabled', true);
  });

  it('activates the submitted snapshot and retains edits made during the save and refresh', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    const editor = await screen.findByDisplayValue('DEFAULT TEMPLATE');
    const save = deferred<TemplateContentResponse>();
    const history = deferred<TemplateRevisionListResponse>();
    apiMocks.upsertTemplateContent.mockReturnValueOnce(save.promise);
    apiMocks.listTemplateRevisions.mockReturnValueOnce(history.promise);

    const saved = {
      id: 'hw/default.md',
      label: 'Default Homework',
      content: 'SUBMITTED TEMPLATE',
      currentRevisionId: 'revision-saved',
      updatedAt: now,
    };
    await user.clear(editor);
    await user.type(editor, saved.content);
    await user.click(screen.getByRole('button', { name: 'Save Template' }));
    await user.click(screen.getByRole('button', { name: 'Saving...' }));
    await user.type(editor, ' with later edits');
    expect(apiMocks.upsertTemplateContent).toHaveBeenCalledExactlyOnceWith(saved.id, saved.content);

    apiMocks.getTemplateContent.mockResolvedValue(saved);
    save.resolve(saved);
    await waitFor(() => expect(apiMocks.listTemplateRevisions).toHaveBeenCalledTimes(2));
    expect(editor).toHaveProperty('value', `${saved.content} with later edits`);
    await user.type(editor, ' during refresh');
    history.resolve({
      items: [
        {
          id: saved.currentRevisionId,
          templateId: saved.id,
          versionLabel: 'v2',
          contentHash: 'hash-saved',
          status: 'active',
          source: 'update',
          createdAt: now,
          activatedAt: now,
          createdBy: 'user-1',
          restoredFromRevisionId: null,
        },
      ],
      total: 1,
      limit: 25,
      offset: 0,
      order: 'desc',
    });

    await screen.findByText('Template saved.');
    expect(editor).toHaveProperty('value', `${saved.content} with later edits during refresh`);
    expect(screen.getByText('Unsaved')).toBeTruthy();
    expect(within(screen.getByLabelText('Template revisions')).getByText('v2')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save Template' })).toHaveProperty('disabled', false);
    expect(apiMocks.upsertTemplateContent).toHaveBeenCalledTimes(1);
    expect(apiMocks.activateTemplateRevision).not.toHaveBeenCalled();
  });

  it.each([
    ['the submitted text', 'FIRST ADMIN', true],
    ['newer local edits', 'FIRST ADMIN with edits', true],
    ['edits matching the active revision', 'SECOND ADMIN', false],
  ])('compares %s with the concurrently activated revision', async (_name, draft, dirty) => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    const editor = await screen.findByDisplayValue('DEFAULT TEMPLATE');
    const save = deferred<TemplateContentResponse>();
    apiMocks.upsertTemplateContent.mockReturnValueOnce(save.promise);
    const saved = {
      id: 'hw/default.md',
      label: 'Default Homework',
      content: 'FIRST ADMIN',
      currentRevisionId: 'revision-saved',
      updatedAt: now,
    };

    fireEvent.change(editor, { target: { value: saved.content } });
    await user.click(screen.getByRole('button', { name: 'Save Template' }));
    fireEvent.change(editor, { target: { value: draft } });
    apiMocks.getTemplateContent.mockResolvedValueOnce({
      ...saved,
      content: 'SECOND ADMIN',
      currentRevisionId: 'revision-concurrent',
    });
    save.resolve(saved);

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Saving...' })).toBeNull());
    expect(screen.getByRole('heading', { name: 'Active v3' })).toBeTruthy();
    expect(editor).toHaveProperty('value', draft);
    expect(Boolean(screen.queryByText('Unsaved'))).toBe(dirty);
    expect(screen.getByRole('button', { name: 'Save Template' })).toHaveProperty(
      'disabled',
      !dirty,
    );
    expect(apiMocks.upsertTemplateContent).toHaveBeenCalledExactlyOnceWith(saved.id, saved.content);
    expect(screen.getByText('Template saved. The active revision has since changed.')).toBeTruthy();
  });

  it('keeps the saved baseline and newer draft when revision history cannot refresh', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    const editor = await screen.findByDisplayValue('DEFAULT TEMPLATE');
    const history = deferred<never>();
    apiMocks.listTemplateRevisions.mockReturnValueOnce(history.promise);
    apiMocks.getTemplateContent.mockResolvedValueOnce({
      id: 'hw/default.md',
      label: 'Default Homework',
      content: 'DEFAULT TEMPLATE updated',
      currentRevisionId: 'revision-saved',
      updatedAt: now,
    });

    await user.type(editor, ' updated');
    await user.click(screen.getByRole('button', { name: 'Save Template' }));
    await waitFor(() => expect(apiMocks.listTemplateRevisions).toHaveBeenCalledTimes(2));
    await user.type(editor, ' with more edits');
    history.reject(new Error('Revision history unavailable.'));

    await screen.findByText('Template saved.');
    expect(screen.getByRole('alert').textContent).toBe('Revision history unavailable.');
    expect(screen.getByRole('heading', { name: 'Active v2' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Active v1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Inspect v1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    expect(editor).toHaveProperty('value', 'DEFAULT TEMPLATE updated with more edits');
    expect(screen.getByText('Unsaved')).toBeTruthy();
    fireEvent.change(editor, { target: { value: 'DEFAULT TEMPLATE updated' } });
    expect(screen.queryByText('Unsaved')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save Template' })).toHaveProperty('disabled', true);
    expect(apiMocks.upsertTemplateContent).toHaveBeenCalledTimes(1);
  });

  it('hides unverified revision details and keeps the draft when the catalog cannot refresh', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    const editor = await screen.findByDisplayValue('DEFAULT TEMPLATE');
    expect(screen.getByRole('heading', { name: 'Active v1' })).toBeTruthy();
    const catalog = deferred<never>();
    apiMocks.listTemplateControlPlane.mockReturnValueOnce(catalog.promise);

    await user.type(editor, ' updated');
    await user.click(screen.getByRole('button', { name: 'Save Template' }));
    await waitFor(() => expect(apiMocks.listTemplateControlPlane).toHaveBeenCalledTimes(2));
    await user.type(editor, ' with more edits');
    catalog.reject(new Error('Catalog unavailable.'));

    await screen.findByText('Template saved.');
    expect(screen.getByRole('alert').textContent).toBe('Catalog unavailable.');
    expect(screen.queryByRole('heading', { name: 'Active v1' })).toBeNull();
    expect(screen.queryByLabelText('Active vs shipped diff')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Inspect v1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    expect(editor).toHaveProperty('value', 'DEFAULT TEMPLATE updated with more edits');
    expect(screen.getByText('Unsaved')).toBeTruthy();
    expect(apiMocks.upsertTemplateContent).toHaveBeenCalledTimes(1);
  });

  it('retains edits after a failed save and submits the latest draft on explicit retry', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    const editor = await screen.findByDisplayValue('DEFAULT TEMPLATE');
    const failedSave = deferred<never>();
    const retry = deferred<TemplateContentResponse>();
    apiMocks.upsertTemplateContent
      .mockReturnValueOnce(failedSave.promise)
      .mockReturnValueOnce(retry.promise);

    await user.clear(editor);
    await user.type(editor, 'FIRST DRAFT');
    await user.click(screen.getByRole('button', { name: 'Save Template' }));
    await user.type(editor, ' with edits');
    failedSave.reject(new Error('Save temporarily unavailable.'));

    await screen.findByText('Save temporarily unavailable.');
    expect(editor).toHaveProperty('value', 'FIRST DRAFT with edits');
    expect(screen.getByText('Unsaved')).toBeTruthy();
    expect(apiMocks.listTemplateRevisions).toHaveBeenCalledTimes(1);
    expect(apiMocks.upsertTemplateContent).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Save Template' }));
    await user.type(editor, ' during retry');
    const saved = {
      id: 'hw/default.md',
      label: 'Default Homework',
      content: 'FIRST DRAFT with edits',
      currentRevisionId: 'revision-retried',
      updatedAt: now,
    };
    apiMocks.getTemplateContent.mockResolvedValue(saved);
    retry.resolve(saved);

    await screen.findByText('Template saved.');
    expect(screen.queryByText('Save temporarily unavailable.')).toBeNull();
    expect(editor).toHaveProperty('value', 'FIRST DRAFT with edits during retry');
    expect(screen.getByText('Unsaved')).toBeTruthy();
    expect(apiMocks.upsertTemplateContent.mock.calls).toEqual([
      [saved.id, 'FIRST DRAFT'],
      [saved.id, saved.content],
    ]);
    expect(apiMocks.activateTemplateRevision).not.toHaveBeenCalled();
  });

  it('creates a template from the clean starter scaffold and selects it', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();

    await user.type(await screen.findByLabelText(/New template ID/i), 'hw/custom.md');
    await user.click(screen.getByRole('button', { name: /Create Template/i }));

    await waitFor(() => {
      expect(apiMocks.upsertTemplateContent).toHaveBeenCalledWith(
        'hw/custom.md',
        expect.stringContaining(STARTER_TEMPLATE_SNIPPET),
      );
    });
    expect(apiMocks.listTemplateControlPlane).toHaveBeenCalled();
  });

  it.each(['hw/default.md', '/hw/./default.md ', 'hw\\default.md'])(
    'does not create over the existing template ID %j',
    async (templateId) => {
      const user = userEvent.setup();
      renderPromptTemplatesPage();
      await screen.findByDisplayValue('DEFAULT TEMPLATE');

      const input = screen.getByLabelText(/New template ID/i);
      await user.type(input, templateId);
      const create = screen.getByRole('button', { name: /Create Template/i }) as HTMLButtonElement;

      expect(create.disabled).toBe(true);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(input.getAttribute('aria-describedby')).toBe('prompt-template-id-exists');
      expect(screen.getByText(/This ID is already in use/)).toBeTruthy();
      await user.clear(input);
      await user.type(input, 'hw/new.md');
      expect(create.disabled).toBe(false);
      expect(screen.queryByText(/This ID is already in use/)).toBeNull();
      expect(apiMocks.upsertTemplateContent).not.toHaveBeenCalled();
    },
  );

  it('restores and activates revisions from the revision list', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();

    const revisionList = await screen.findByLabelText(/Template revisions/i);
    await user.click(within(revisionList).getByRole('button', { name: /^Restore$/i }));
    expect(apiMocks.restoreTemplateRevision).not.toHaveBeenCalled();
    await user.click(
      within(screen.getByRole('dialog', { name: 'Restore v1?' })).getByRole('button', {
        name: 'Restore',
      }),
    );

    await waitFor(() => {
      expect(apiMocks.restoreTemplateRevision).toHaveBeenCalledWith('hw/default.md', 'revision-1');
    });
    const restoredNotice = await screen.findByText('Template revision restored.');
    expect(restoredNotice.closest('[role="status"]')).toBeTruthy();

    await user.click(within(revisionList).getByText(/More actions/i));
    await user.click(within(revisionList).getByRole('button', { name: /Activate v1/i }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Activate v1?' })).getByRole('button', {
        name: 'Activate v1',
      }),
    );

    await waitFor(() => {
      expect(apiMocks.activateTemplateRevision).toHaveBeenCalledWith('hw/default.md', 'revision-1');
    });
  });

  it('requires confirmation before archiving a template and clears the editor after archive', async () => {
    const user = userEvent.setup();
    apiMocks.listTemplateContents
      .mockResolvedValueOnce({
        defaultTemplateId: 'hw/default.md',
        templates: [
          { id: 'hw/default.md', label: 'Default Homework' },
          { id: 'hw/alternate.md', label: 'Alternate Homework' },
        ],
      })
      .mockResolvedValueOnce({ defaultTemplateId: null, templates: [] });

    renderPromptTemplatesPage();
    await screen.findByDisplayValue('DEFAULT TEMPLATE');
    await user.click(screen.getByRole('button', { name: /Archive Template/i }));
    expect(apiMocks.deleteTemplateContent).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog', { name: 'Archive Default Homework?' });
    await user.click(within(dialog).getByRole('button', { name: 'Archive template' }));

    await waitFor(() => {
      expect(apiMocks.deleteTemplateContent).toHaveBeenCalledWith('hw/default.md');
    });
    expect(screen.getByText(/No active assignment templates/i)).toBeTruthy();
  });

  it('keeps unsaved edits when template switching is cancelled', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();

    const editor = (await screen.findByLabelText(/Template content/i)) as HTMLTextAreaElement;
    await user.clear(editor);
    await user.type(editor, 'UNSAVED TEMPLATE');
    fireEvent.change(screen.getByRole('combobox', { name: /Template/i }), {
      target: { value: 'hw/alternate.md' },
    });
    await user.click(
      within(screen.getByRole('dialog', { name: 'Discard unsaved changes?' })).getByRole('button', {
        name: 'Keep editing',
      }),
    );

    expect((screen.getByRole('combobox', { name: /Template/i }) as HTMLSelectElement).value).toBe(
      'hw/default.md',
    );
    expect(screen.getByDisplayValue('UNSAVED TEMPLATE')).toBeTruthy();
    expect(apiMocks.listTemplateControlPlane).toHaveBeenCalledTimes(1);
  });

  it('shows loading errors without clearing the existing editor content', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    await screen.findByDisplayValue('DEFAULT TEMPLATE');

    apiMocks.listTemplateControlPlane.mockRejectedValueOnce(new Error('Template unavailable'));
    fireEvent.change(screen.getByRole('combobox', { name: /Template/i }), {
      target: { value: 'hw/alternate.md' },
    });

    expect(await screen.findByText(/Template unavailable/i)).toBeTruthy();
    expect(screen.getByDisplayValue('DEFAULT TEMPLATE')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(apiMocks.listTemplateContents).toHaveBeenCalled();
  });

  it('does not save stale editor content into a template that failed to load', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();
    await screen.findByDisplayValue('DEFAULT TEMPLATE');

    apiMocks.listTemplateControlPlane.mockRejectedValueOnce(new Error('Template unavailable'));
    fireEvent.change(screen.getByRole('combobox', { name: /Template/i }), {
      target: { value: 'hw/alternate.md' },
    });

    expect(await screen.findByText(/Template unavailable/i)).toBeTruthy();
    expect((screen.getByRole('combobox', { name: /Template/i }) as HTMLSelectElement).value).toBe(
      'hw/default.md',
    );

    const editor = screen.getByLabelText(/Template content/i) as HTMLTextAreaElement;
    await user.clear(editor);
    await user.type(editor, 'STALE EDIT');
    await user.click(screen.getByRole('button', { name: /Save Template/i }));

    await waitFor(() => {
      expect(apiMocks.upsertTemplateContent).toHaveBeenCalledWith('hw/default.md', 'STALE EDIT');
    });
    expect(apiMocks.upsertTemplateContent).not.toHaveBeenCalledWith(
      'hw/alternate.md',
      'STALE EDIT',
    );
  });

  it('keeps unsaved edits when refresh is cancelled', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();

    const editor = (await screen.findByLabelText(/Template content/i)) as HTMLTextAreaElement;
    await user.clear(editor);
    await user.type(editor, 'UNSAVED BEFORE REFRESH');
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    expect(screen.getByDisplayValue('UNSAVED BEFORE REFRESH')).toBeTruthy();
    expect(apiMocks.listTemplateContents).toHaveBeenCalledTimes(1);
  });

  it('does not create and switch templates when unsaved edits are not discarded', async () => {
    const user = userEvent.setup();
    renderPromptTemplatesPage();

    const editor = (await screen.findByLabelText(/Template content/i)) as HTMLTextAreaElement;
    await user.clear(editor);
    await user.type(editor, 'UNSAVED BEFORE CREATE');
    await user.type(screen.getByLabelText(/New template ID/i), 'hw/custom.md');
    await user.click(screen.getByRole('button', { name: /Create Template/i }));
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));

    expect(apiMocks.upsertTemplateContent).not.toHaveBeenCalledWith(
      'hw/custom.md',
      expect.any(String),
    );
    expect(screen.getByDisplayValue('UNSAVED BEFORE CREATE')).toBeTruthy();
  });
});
