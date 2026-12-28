import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TemplateControlPlaneDto } from '@esl-pipeline/contracts';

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
let state: TemplateControlPlaneDto;

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/admin/prompts']}>
      <PromptTemplatesPage />
    </MemoryRouter>,
  );
}

async function confirmDialog(
  user: ReturnType<typeof userEvent.setup>,
  title: string,
  action: string,
) {
  const dialog = await screen.findByRole('dialog', { name: title });
  await user.click(within(dialog).getByRole('button', { name: action }));
}
beforeEach(() => {
  vi.clearAllMocks();
  const metadata = {
    status: 'active' as const,
    source: 'update' as const,
    createdAt: '2026-09-30T00:00:00Z',
    activatedAt: '2026-09-30T01:00:00Z',
    restoredFromRevisionId: null,
  };
  state = {
    templateId: 'template.md',
    label: 'Homework',
    databasePresent: true,
    active: {
      ...metadata,
      id: 'old',
      versionLabel: 'v14',
      contentHash: 'old-hash',
      content: 'Header\nOld instruction\nFooter',
    },
    shipped: {
      contentHash: 'shipped-hash',
      content: 'Header\nNew instruction\nFooter',
      imported: true,
      matchingRevision: {
        ...metadata,
        status: 'draft',
        activatedAt: null,
        id: 'shipped',
        versionLabel: 'v17',
        contentHash: 'shipped-hash',
        content: 'Header\nNew instruction\nFooter',
      },
    },
    drift: 'update_available',
  };
  api.listTemplateControlPlane.mockImplementation(async () => ({
    items: [state],
    defaultTemplateId: 'template.md',
  }));
  api.listTemplateRevisions.mockImplementation(async () => ({
    items: [state.shipped?.matchingRevision, state.active].filter(Boolean),
    total: 2,
  }));
  api.activateTemplateRevision.mockImplementation(async () => {
    state = {
      ...state,
      active: { ...state.shipped?.matchingRevision, status: 'active' } as NonNullable<
        TemplateControlPlaneDto['active']
      >,
      drift: 'in_sync',
    };
  });
});

describe('prompt control plane workflow', () => {
  it('opens the effective default, hides only the retired entry, and keeps other history selectable', async () => {
    const user = userEvent.setup();
    const retired = {
      templateId: 'hw prompt markdown block.md',
      label: 'Retired Markdown block',
      databasePresent: true,
      active: null,
      shipped: null,
      drift: 'not_shipped' as const,
    };
    const historical = {
      ...retired,
      templateId: 'hw_prompt_markdown_block2.md',
      label: 'Other history',
    };
    api.listTemplateControlPlane.mockResolvedValue({
      items: [retired, historical, state],
      defaultTemplateId: state.templateId,
    });
    api.listTemplateRevisions.mockImplementation(async (id: string) => {
      if (id === retired.templateId) throw new Error('404 not found');
      return { items: [], total: 0 };
    });

    renderPage();
    await screen.findByText('Update available');
    const select = screen.getByRole('combobox', { name: /Template/i }) as HTMLSelectElement;
    expect(select.value).toBe(state.templateId);
    expect(Array.from(select.options, (option) => option.value)).toEqual([
      historical.templateId,
      state.templateId,
    ]);
    expect(api.listTemplateRevisions).toHaveBeenCalledExactlyOnceWith(state.templateId, {
      limit: 25,
      offset: 0,
      order: 'desc',
    });

    await user.selectOptions(select, historical.templateId);
    await screen.findByText('No shipped asset');
    expect(select.value).toBe(historical.templateId);
    expect(api.listTemplateRevisions).toHaveBeenLastCalledWith(historical.templateId, {
      limit: 25,
      offset: 0,
      order: 'desc',
    });
    expect(api.deleteTemplateContent).not.toHaveBeenCalled();
    expect(api.activateTemplateRevision).not.toHaveBeenCalled();
  });

  it.each([null, 'missing.md'])(
    'falls back to the first visible template when default is %s',
    async (defaultTemplateId) => {
      api.listTemplateControlPlane.mockResolvedValue({ items: [state], defaultTemplateId });
      renderPage();
      await screen.findByText('Update available');
      expect((screen.getByRole('combobox', { name: /Template/i }) as HTMLSelectElement).value).toBe(
        state.templateId,
      );
    },
  );

  it.each(['active', 'shipped', 'default'] as const)(
    'keeps the retired ID visible if it becomes %s',
    async (condition) => {
      const retired = {
        ...state,
        templateId: 'hw prompt markdown block.md',
        active: condition === 'active' ? state.active : null,
        shipped: condition === 'shipped' ? state.shipped : null,
      };
      api.listTemplateControlPlane.mockResolvedValue({
        items: [state, retired],
        defaultTemplateId: condition === 'default' ? retired.templateId : state.templateId,
      });
      renderPage();
      await waitFor(() => expect(api.listTemplateRevisions).toHaveBeenCalled());
      const select = screen.getByRole('combobox', { name: /Template/i }) as HTMLSelectElement;
      expect(Array.from(select.options, (option) => option.value)).toContain(retired.templateId);
    },
  );

  it('shows release drift and a readable ordered diff, then refreshes after explicit activation', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    expect(await screen.findByText('Update available')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Active v14' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Shipped v17' })).toBeTruthy();
    expect(screen.getByLabelText('Active vs shipped diff').textContent).toContain(
      '− Old instruction',
    );
    expect(screen.getByLabelText('Active vs shipped diff').textContent).toContain(
      '+ New instruction',
    );
    expect(container.querySelector('.prompt-control-editor')?.hasAttribute('open')).toBe(false);
    expect(api.activateTemplateRevision).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Activate shipped v17' }));
    const dialog = screen.getByRole('dialog', { name: 'Activate v17?' });
    expect(dialog.textContent).toContain(
      'New prompt packages for Homework will use v17 instead of v14.',
    );
    expect(api.activateTemplateRevision).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Activate v17' }));
    await waitFor(() =>
      expect(api.activateTemplateRevision).toHaveBeenCalledWith('template.md', 'shipped'),
    );
    expect(await screen.findByText('Up to date')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Active v17' })).toBeTruthy();
  });

  it('shows unimported shipped content with an explicit import action and no read mutations', async () => {
    state.shipped = {
      content: 'New content',
      contentHash: 'new-hash',
      matchingRevision: null,
      imported: false,
    };
    state.databasePresent = false;
    state.active = null;
    state.drift = 'shipped_not_imported';
    renderPage();
    expect(await screen.findByText('Shipped content not imported')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Active None' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Activate shipped/ })).toBeNull();
    expect(api.listTemplateRevisions).not.toHaveBeenCalled();
    expect(api.activateTemplateRevision).not.toHaveBeenCalled();
    expect(api.upsertTemplateContent).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Import & activate' })).toBeTruthy();
    expect(api.importAndActivateShippedTemplate).not.toHaveBeenCalled();
  });

  it('imports and activates after confirmation and refreshes shipped, active, and history', async () => {
    const previous = state.active;
    const imported = state.shipped!.matchingRevision!;
    state.shipped!.matchingRevision = null;
    state.shipped!.imported = false;
    state.drift = 'shipped_not_imported';
    let complete!: () => void;
    api.importAndActivateShippedTemplate.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          complete = () => {
            state.active = { ...imported, status: 'active' };
            state.shipped!.matchingRevision = state.active;
            state.shipped!.imported = true;
            state.drift = 'in_sync';
            api.listTemplateRevisions.mockResolvedValue({
              items: [state.active, { ...previous, status: 'deprecated' }],
              total: 2,
            });
            resolve();
          };
        }),
    );
    const user = userEvent.setup();
    renderPage();
    const button = await screen.findByRole('button', { name: 'Import & activate' });
    await user.click(button);
    expect(api.importAndActivateShippedTemplate).not.toHaveBeenCalled();
    await confirmDialog(user, 'Import and activate shipped content?', 'Import & activate');
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(api.importAndActivateShippedTemplate).toHaveBeenCalledExactlyOnceWith('template.md');
    complete();
    expect(await screen.findByText('Up to date')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Active v17' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Shipped v17' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Inspect v14' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Import & activate' })).toBeNull();
  });

  it('refreshes a partial import failure and offers activation without claiming success', async () => {
    const imported = state.shipped!.matchingRevision!;
    state.shipped!.matchingRevision = null;
    state.drift = 'shipped_not_imported';
    api.importAndActivateShippedTemplate.mockImplementation(async () => {
      state.shipped!.matchingRevision = imported;
      state.shipped!.imported = true;
      state.drift = 'update_available';
      throw new Error('Imported v17 but activation failed. Retry activation.');
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Import & activate' }));
    await confirmDialog(user, 'Import and activate shipped content?', 'Import & activate');
    expect(
      await screen.findByText('Imported v17 but activation failed. Retry activation.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Activate shipped v17' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Active v14' })).toBeTruthy();
    expect(screen.queryByText('Shipped template imported and activated.')).toBeNull();
  });

  it('does not claim success when the persisted state cannot be refreshed', async () => {
    state.shipped!.matchingRevision = null;
    state.drift = 'shipped_not_imported';
    api.importAndActivateShippedTemplate.mockImplementation(async () => {
      api.listTemplateControlPlane.mockRejectedValue(new Error('read unavailable'));
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Import & activate' }));
    await confirmDialog(user, 'Import and activate shipped content?', 'Import & activate');
    expect(
      await screen.findByText(
        'Import and activation completed, but persisted state could not be refreshed. Reload the page.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Shipped template imported and activated.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Import & activate' })).toBeNull();
  });

  it('inspects historical content against active content without changing activation', async () => {
    const user = userEvent.setup();
    api.getTemplateRevision.mockResolvedValue({
      id: 'shipped',
      versionLabel: 'v17',
      content: 'Historical content',
    });
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Inspect v17' }));
    expect(await screen.findByLabelText('Active vs v17 diff')).toBeTruthy();
    expect(api.getTemplateRevision).toHaveBeenCalledWith('template.md', 'shipped');
    expect(api.activateTemplateRevision).not.toHaveBeenCalled();
  });
});
