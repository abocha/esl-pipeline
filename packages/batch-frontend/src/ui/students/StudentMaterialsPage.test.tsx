import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceTimezoneProvider } from '../../context/WorkspaceTimezoneContext';
import { StudentAreaShell } from './StudentAreaShell';
import StudentMaterialsPage from './StudentMaterialsPage';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
const getBusinessSettings = vi.hoisted(() => vi.fn());
vi.mock('../../utils/api-client', () => ({
  default: api,
  buildApiProxyPath: (path: string) => '/api' + path,
}));
vi.mock('../../utils/api', () => ({
  getBusinessSettings,
  getStudentProfile: async () => ({ id: 'anna', student: 'Anna' }),
  getProfileContent: async () => null,
}));
it('adds a standalone PDF from a learner card and links it to two lessons without re-uploading', async () => {
  const user = userEvent.setup();
  const lessons = ['12', '15'].map((day) => ({
    id: day,
    startsAt: '2026-12-' + day + 'T12:00:00Z',
    status: 'completed',
  }));
  lessons.push(
    ...Array.from({ length: 100 }, (_, index) => ({
      id: 'old-' + index,
      startsAt: new Date(Date.UTC(2025, 0, index + 1, 12)).toISOString(),
      status: 'completed',
    })),
  );
  const memo = {
    format: 'pdf',
    url: null,
    title: 'Grammar',
    category: 'reference',
    id: 'memo',
    createdAt: '2026-12-20',
    lessonIds: [],
  };
  api.get
    .mockResolvedValueOnce({ data: { lessons, materials: [] } })
    .mockResolvedValue({ data: { lessons, materials: [memo] } });
  const router = createMemoryRouter(
    [
      {
        path: '/students/:studentId',
        element: <StudentAreaShell />,
        children: [
          { path: 'billing', element: <p>Billing</p> },
          { path: 'materials', element: <StudentMaterialsPage /> },
        ],
      },
    ],
    { initialEntries: ['/students/anna/billing'] },
  );
  getBusinessSettings.mockResolvedValue({ timezone: 'UTC' });
  render(
    <WorkspaceTimezoneProvider onLogout={vi.fn()}>
      <RouterProvider router={router} />
    </WorkspaceTimezoneProvider>,
  );
  await user.click(await screen.findByRole('link', { name: 'Materials' }));
  await user.click(await screen.findByRole('button', { name: 'Add material' }));
  const file = new File(['%PDF-1.4\n%%EOF'], 'Grammar.pdf', { type: 'application/pdf' });
  await user.upload(screen.getByLabelText('Choose file'), file);
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Add material' }),
  );
  const button = await screen.findByRole('button', { name: 'Edit lessons for Grammar' });
  expect(api.post.mock.calls[0]?.[0]).toBe('/api/students/anna/materials');
  const body = api.post.mock.calls[0]?.[1] as FormData;
  expect(body.get('file')).toBe(file);
  expect(JSON.parse(String(body.get('metadata')))).toEqual({
    title: 'Grammar',
    lessonIds: [],
    category: 'reference',
  });
  await user.click(button);
  const picker = screen.getByRole('group', { name: /Linked lessons/ });
  expect(within(picker).getAllByRole('button', { name: /completed/ })).toHaveLength(102);
  const search = within(picker).getByRole('searchbox', { name: 'Find a lesson' });
  await user.type(search, '2026-12-12');
  await user.click(within(picker).getByRole('button', { name: /completed/ }));
  await user.clear(search);
  await user.type(search, '2025-01-01');
  await user.click(within(picker).getByRole('button', { name: /completed/ }));
  expect(
    within(picker)
      .getByRole('button', { name: /completed/ })
      .getAttribute('aria-pressed'),
  ).toBe('true');
  await user.click(within(picker).getByRole('button', { name: '2 selected' }));
  expect(within(picker).getAllByRole('button', { name: /completed/, pressed: true })).toHaveLength(
    2,
  );
  await user.click(screen.getByRole('button', { name: 'Save links' }));
  await screen.findByRole('button', { name: 'Edit lessons for Grammar' });
  expect(api.put).toHaveBeenCalledWith('/api/students/anna/materials/memo/lessons', {
    lessonIds: ['12', 'old-0'],
  });
  expect(api.post).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Add material' }));
  await user.click(screen.getByRole('button', { name: 'Link' }));
  await user.type(screen.getByLabelText('HTTPS link'), 'https://dictionary.cambridge.org/');
  await user.type(screen.getByLabelText('Title'), 'Dictionary');
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Add material' }),
  );
  expect(api.post).toHaveBeenLastCalledWith('/api/students/anna/materials', {
    title: 'Dictionary',
    category: 'reference',
    lessonIds: [],
    url: 'https://dictionary.cambridge.org/',
  });
});

it.each([
  ['America/New_York', '1 Jan 2026, 19:30', ['2026-01-01', '01.01.2026']],
  ['Invalid/Zone', '—', []],
])('uses the workspace clock for linked lessons (%s)', async (timezone, label, dateQueries) => {
  const user = userEvent.setup();
  getBusinessSettings.mockResolvedValue({ timezone });
  api.get.mockResolvedValue({
    data: {
      lessons: [{ id: 'lesson', startsAt: '2026-01-02T00:30:00Z', status: 'completed' }],
      materials: [
        {
          id: 'memo',
          title: 'Grammar',
          format: 'pdf',
          category: 'reference',
          url: null,
          lessonIds: ['lesson'],
        },
      ],
    },
  });
  const router = createMemoryRouter(
    [{ path: '/students/:studentId/materials', element: <StudentMaterialsPage /> }],
    { initialEntries: ['/students/anna/materials'] },
  );
  render(
    <WorkspaceTimezoneProvider onLogout={vi.fn()}>
      <RouterProvider router={router} />
    </WorkspaceTimezoneProvider>,
  );

  const linkedLesson = await screen.findByRole('button', { name: 'Edit lessons for Grammar' });
  expect(linkedLesson.textContent).toBe(label);
  await user.click(linkedLesson);
  const dialog = within(screen.getByRole('dialog'));
  const search = dialog.getByRole('searchbox', { name: 'Find a lesson' });
  for (const query of ['completed', ...dateQueries]) {
    await user.clear(search);
    await user.type(search, query);
    expect(dialog.getByRole('button', { name: /completed/, pressed: true }).textContent).toContain(
      label,
    );
  }
  for (const query of ['2026-01-02', '02.01.2026']) {
    await user.clear(search);
    await user.type(search, query);
    expect(dialog.getByRole('status').textContent).toBe('No matching lessons');
  }
});

describe('library and save recovery', () => {
  const material = (id: string, title: string, extra = {}) => ({
    id,
    title,
    format: 'pdf',
    category: 'reference',
    url: null,
    createdAt: '2026-06-0' + id + 'T10:00:00Z',
    lessonIds: [],
    ...extra,
  });
  const library = {
    lessons: [{ id: 'lesson', startsAt: '2026-06-11T12:00:00Z', status: 'completed' }],
    materials: [
      material('1', 'Role cards', { lessonIds: ['lesson'], category: 'practice' }),
      material('2', 'Dictionary', { format: 'link', url: 'https://dictionary.cambridge.org/' }),
    ],
  };

  beforeEach(() => {
    api.get.mockReset().mockResolvedValue({ data: library });
    api.post.mockReset();
    api.put.mockReset();
    getBusinessSettings.mockResolvedValue({ timezone: 'UTC' });
    const router = createMemoryRouter(
      [{ path: '/students/:studentId/materials', element: <StudentMaterialsPage /> }],
      { initialEntries: ['/students/anna/materials'] },
    );
    render(
      <WorkspaceTimezoneProvider onLogout={vi.fn()}>
        <RouterProvider router={router} />
      </WorkspaceTimezoneProvider>,
    );
  });
  const titles = () => screen.getAllByRole('listitem').map((row) => row.textContent);

  it('finds materials by linked lesson date and opens links safely', async () => {
    const user = userEvent.setup();
    const link = await screen.findByRole('link', { name: /Dictionary/ });
    expect(link.getAttribute('href')).toBe('https://dictionary.cambridge.org/');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(titles()[0]).toContain('Dictionary');
    const search = screen.getByRole('searchbox', { name: 'Search materials' });
    await user.type(search, '11 Jun 2026');
    expect(titles()).toHaveLength(1);
    expect(titles()[0]).toContain('Role cards');
    await user.type(search, ' missing');
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(titles()).toHaveLength(2);
  });

  it('does not publish a material when Enter is pressed in the lesson search', async () => {
    const user = userEvent.setup();
    await screen.findByText('Role cards');
    await user.click(screen.getByRole('button', { name: 'Add material' }));
    await user.upload(
      screen.getByLabelText('Choose file'),
      new File(['text'], 'Notes.txt', { type: 'text/plain' }),
    );
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Notes');
    await user.type(screen.getByRole('searchbox', { name: 'Find a lesson' }), 'jun{Enter}');
    expect(api.post).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('rechecks the list after a save with no response', async () => {
    const user = userEvent.setup();
    await screen.findByText('Role cards');
    const add = screen.getByRole('button', { name: 'Add material' });
    await user.click(add);
    await user.upload(
      screen.getByLabelText('Choose file'),
      new File(['text'], 'Notes.txt', { type: 'text/plain' }),
    );
    api.post.mockRejectedValueOnce(new AxiosError('lost', AxiosError.ERR_NETWORK));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Add material' }));
    expect((await dialog.findByRole('alert')).textContent).toMatch(/wasn’t confirmed/);
    api.get.mockResolvedValue({
      data: { ...library, materials: [material('3', 'Notes'), ...library.materials] },
    });
    await user.click(dialog.getByRole('button', { name: 'Close dialog' }));
    expect(await screen.findByText('Notes')).toBeTruthy();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(add);
  });

  it('confirms a save separately from a failed refresh and blocks stale edits', async () => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Edit lessons for Role cards' }));
    api.put.mockResolvedValue({ data: { id: '1' } });
    api.get.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Save links' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not refresh');
    expect(screen.getByText('Lesson links saved.')).toBeTruthy();
    const edit = screen.getByRole('button', { name: 'Edit lessons for Role cards' });
    await user.click(edit);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    await user.click(edit);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('keeps focus and the row when a lesson is unchecked in the selected view', async () => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Edit lessons for Role cards' }));
    await user.click(screen.getByRole('button', { name: '1 selected' }));
    const row = screen.getByRole('button', { name: /completed/, pressed: true });
    row.focus();
    await user.keyboard(' ');
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Show all' })).toBeTruthy();
  });

  it('asks before discarding changes and closes untouched forms at once', async () => {
    const user = userEvent.setup();
    await screen.findByText('Role cards');
    await user.click(screen.getByRole('button', { name: 'Add material' }));
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add material' }));
    const title = screen.getByLabelText('Title') as HTMLInputElement;
    await user.type(title, 'Draft');
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    const keep = screen.getByRole('button', { name: 'Keep editing' });
    expect(document.activeElement).toBe(keep);
    await user.click(keep);
    expect(document.activeElement).toBe(title);
    expect(title.value).toBe('Draft');
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });
});
