import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { expect, it, vi } from 'vitest';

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
