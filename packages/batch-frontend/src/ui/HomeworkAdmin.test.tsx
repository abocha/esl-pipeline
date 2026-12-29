import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HomeworkAdminOverview, OrganizationQuota } from '@esl-pipeline/contracts';

import HomeworkAdmin from './HomeworkAdmin';

const api = vi.hoisted(() => ({
  fetchHomeworkAdmin: vi.fn(),
  fetchOrganizationQuota: vi.fn(),
  updateHomeworkModel: vi.fn(),
}));
vi.mock('../utils/api', () => api);

const overview = (model: HomeworkAdminOverview['model']): HomeworkAdminOverview => ({
  model,
  recent: [],
});
const quota = (value: Partial<OrganizationQuota>): OrganizationQuota => ({
  asOf: '2026-12-28T09:00:00Z',
  status: 'reported',
  larger: 1000,
  efficient: 2000,
  ...value,
});

beforeEach(() => {
  vi.clearAllMocks();
  api.fetchHomeworkAdmin.mockResolvedValue(overview('gpt-6.3-astra'));
  api.fetchOrganizationQuota.mockResolvedValue(quota({}));
  api.updateHomeworkModel.mockResolvedValue(undefined);
});

function renderAdmin() {
  return render(
    <MemoryRouter>
      <HomeworkAdmin />
    </MemoryRouter>,
  );
}

async function modelButton(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  return button;
}

describe('HomeworkAdmin model switch', () => {
  it('asks before switching the model for every user and can be cancelled', async () => {
    const user = userEvent.setup();
    renderAdmin();

    await user.click(await modelButton('Sol 6.1'));
    expect(api.updateHomeworkModel).not.toHaveBeenCalled();
    const confirmation = screen.getByRole('group', { name: 'Подтверждение смены модели' });
    expect(confirmation.textContent).toContain('Sol 6.1');
    expect(confirmation.textContent).toContain('всех пользователей');
    // The backend snapshots the model when a run starts (startHomeworkRun).
    expect(confirmation.textContent).toContain('Уже начатые генерации не изменятся');
    const cancel = within(confirmation).getByRole('button', { name: 'Отмена' });
    expect(document.activeElement).toBe(cancel);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Подтверждение смены модели' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sol 6.1' }));

    await user.click(screen.getByRole('button', { name: 'Sol 6.1' }));
    await user.click(screen.getByRole('button', { name: 'Astra 6.3' }));
    expect(screen.queryByRole('group', { name: 'Подтверждение смены модели' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Sol 6.1' }));
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(api.updateHomeworkModel).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Astra 6.3' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('keeps an empty status live region in the accessibility tree', async () => {
    renderAdmin();
    await modelButton('Sol 6.1');
    expect(screen.getByRole('status').textContent).toBe('');
    const css = readFileSync(join(process.cwd(), 'src/ui/HomeworkAdmin.css'), 'utf8');
    const emptyNotice = css.match(/\.hw-notice:empty\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(emptyNotice).toContain('clip-path: inset(50%)');
    expect(emptyNotice).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });

  it('switches after confirmation and announces the result', async () => {
    const user = userEvent.setup();
    renderAdmin();

    await user.click(await modelButton('Sol 6.1'));
    await user.click(screen.getByRole('button', { name: 'Переключить на Sol 6.1' }));

    await waitFor(() => expect(api.updateHomeworkModel).toHaveBeenCalledWith('gpt-6.1-sol'));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Новые генерации будут использовать Sol 6.1.',
      ),
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sol 6.1' }));
    expect(screen.getByRole('button', { name: 'Sol 6.1' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.queryByRole('group', { name: 'Подтверждение смены модели' })).toBeNull();
  });

  it('supports switching to Luna 5.6 after confirmation', async () => {
    const user = userEvent.setup();
    renderAdmin();

    await user.click(await modelButton('Luna 5.6'));
    await user.click(screen.getByRole('button', { name: 'Переключить на Luna 5.6' }));

    await waitFor(() => expect(api.updateHomeworkModel).toHaveBeenCalledWith('gpt-5.6-luna'));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Новые генерации будут использовать Luna 5.6.',
      ),
    );
    expect(screen.getByRole('button', { name: 'Luna 5.6' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('re-reads the saved model when a switch cannot be confirmed', async () => {
    const user = userEvent.setup();
    renderAdmin();
    api.updateHomeworkModel.mockRejectedValueOnce(new Error('timeout'));
    // The request reached the server before the response was lost.
    api.fetchHomeworkAdmin.mockResolvedValueOnce(overview('gpt-6.1-sol'));

    await user.click(await modelButton('Sol 6.1'));
    await user.click(screen.getByRole('button', { name: 'Переключить на Sol 6.1' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Не удалось подтвердить смену модели. Показана модель, сохранённая на сервере.',
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Sol 6.1' }).getAttribute('aria-pressed')).toBe(
        'true',
      ),
    );
    expect(api.fetchOrganizationQuota).toHaveBeenCalledTimes(1);
  });
});

describe('HomeworkAdmin quota states', () => {
  it('separates a failed quota request from OpenAI being unavailable', async () => {
    api.fetchOrganizationQuota.mockRejectedValueOnce(new Error('network'));
    renderAdmin();

    expect(
      await screen.findByText('Не удалось загрузить расход. Нажмите «Обновить».'),
    ).toBeTruthy();
    expect(screen.queryByText(/OpenAI временно недоступны/)).toBeNull();
    expect(screen.getAllByText('Нет данных')).toHaveLength(2);
    expect(screen.queryByText(/— из/)).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it.each([
    ['unconfigured', 'Доступ к Usage API организации не настроен.'],
    ['incomplete', 'Нет полной разбивки по моделям и тарифам. Сверьте расход в Analytics.'],
    ['unavailable', 'Данные OpenAI временно недоступны.'],
  ] as const)('shows no figures when the status is %s', async (status, message) => {
    api.fetchOrganizationQuota.mockResolvedValueOnce(
      quota({ status, larger: null, efficient: null }),
    );
    renderAdmin();

    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getAllByText('Нет данных')).toHaveLength(2);
  });

  it('marks a group that is over its daily limit', async () => {
    api.fetchOrganizationQuota.mockResolvedValueOnce(quota({ larger: 260000, efficient: 5 }));
    renderAdmin();

    const over = await screen.findByText(/^Лимит превышен на 10\s000$/);
    expect(over.closest('.hw-over')).toBeTruthy();
    expect(screen.getAllByText(/Лимит превышен/)).toHaveLength(1);
  });
});
