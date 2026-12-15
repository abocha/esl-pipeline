import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { StudentPortal } from './StudentPortal';
import { portalData } from './studentPortalData';

const url = 'https://homework.eslpipeline.com/' + 'A'.repeat(22);
const home = {
  materials: [
    {
      id: 'practice',
      format: 'pdf',
      url: null,
      title: 'Extra practice',
      category: 'practice',
      createdAt: '2025-05-10',
      lessonIds: ['own'],
    },
    {
      id: 'notes',
      format: 'pdf',
      url: null,
      title: 'Meeting notes',
      category: 'reference',
      createdAt: '2025-05-08',
      lessonIds: ['own'],
    },
    {
      id: 'alone',
      format: 'txt',
      url: null,
      title: 'Independent reading',
      category: 'other',
      createdAt: '2025-05-06',
      lessonIds: [],
    },
    {
      id: 'dictionary',
      format: 'link',
      title: 'Dictionary',
      url: 'https://dictionary.cambridge.org/',
      category: 'reference',
      createdAt: '2025-05-07',
      lessonIds: ['own'],
    },
  ],
  lessons: [
    {
      id: 'own',
      startsAt: '2025-05-04T21:00:00Z',
      durationMinutes: 60,
      status: 'completed',
      homework: [url],
    },
    {
      id: 'other-date',
      startsAt: '2025-04-12T10:00:00Z',
      durationMinutes: 45,
      status: 'canceled',
      homework: [],
    },
  ],
  balance: 7,
  payments: [],
};
function openPortal(path: string) {
  const request = vi.fn(async (path: string) =>
    Response.json(path === '/api/student/home' ? home : { text: 'Confirmed transcript' }),
  );
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('scrollTo', vi.fn());
  const router = createMemoryRouter(
    ['/portal', '/portal/lessons/:lessonId'].map((path) => ({
      path,
      ...portalData,
      element: <StudentPortal />,
      hydrateFallbackElement: <div />,
    })),
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return request;
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('filters and sorts the library, follows both directions and keeps public homework separate', async () => {
  openPortal('/portal?tab=materials');
  const search = await screen.findByRole('searchbox');
  const list = () =>
    within(screen.getByRole('list'))
      .getAllByRole('link')
      .map((a) => a.textContent);
  expect(list()[0]).toContain('Extra practice');
  fireEvent.change(screen.getByLabelText('Сортировка'), { target: { value: 'old' } });
  expect(list()[0]).toContain('Independent reading');
  fireEvent.change(search, { target: { value: 'meETing' } });
  expect(list()).toHaveLength(1);
  fireEvent.change(screen.getByLabelText('Категория'), { target: { value: 'practice' } });
  expect(screen.getByRole('status').textContent).toContain('Ничего');
  fireEvent.change(search, { target: { value: '' } });
  expect(list()).toHaveLength(1);
  fireEvent.click(screen.getByText('Extra practice'));
  expect((await screen.findByText('Скачать PDF')).getAttribute('href')).toBe(
    '/api/student/materials/practice/file',
  );
  fireEvent.click(screen.getByRole('link', { name: /2025/ }));
  expect((await screen.findByRole('link', { name: /Открыть задание/ })).getAttribute('href')).toBe(
    url,
  );
  expect(screen.getByText('Extra practice')).toBeTruthy();
  expect(screen.queryByText('Independent reading')).toBeNull();
  fireEvent.click(screen.getByText('Meeting notes'));
  expect((await screen.findByText('Скачать PDF')).getAttribute('href')).toBe(
    '/api/student/materials/notes/file',
  );
});

it('opens an external resource without sending a referrer and downloads private text through the session', async () => {
  openPortal('/portal?tab=materials');
  const source = await screen.findByLabelText('Тип материала');
  fireEvent.change(source, { target: { value: 'link' } });
  expect(screen.queryByText('Extra practice')).toBeNull();
  fireEvent.click(screen.getByText('Dictionary'));
  const target = await screen.findByRole('link', { name: /Открыть dictionary.cambridge.org/ });
  expect(target.getAttribute('href')).toBe('https://dictionary.cambridge.org/');
  expect(target.getAttribute('rel')).toContain('noreferrer');
  fireEvent.click(screen.getAllByRole('link', { name: 'Материалы' }).at(-1)!);
  fireEvent.change(await screen.findByLabelText('Тип материала'), { target: { value: 'file' } });
  fireEvent.click(screen.getByText('Independent reading'));
  expect((await screen.findByRole('link', { name: 'Скачать TXT' })).getAttribute('href')).toBe(
    '/api/student/materials/alone/file',
  );
});

it('opens old homework bookmarks as a lesson filter and keeps the worksheet separate from the protected transcript', async () => {
  openPortal('/portal?tab=homework');
  const filter = await screen.findByRole('checkbox');
  expect((filter as HTMLInputElement).checked).toBe(true);
  expect(screen.getByRole('link', { name: /Открыть задание/ }).getAttribute('href')).toBe(url);
  expect(screen.queryByText(/Отменён/)).toBeNull();
  fireEvent.click(within(screen.getByRole('list')).getByRole('link', { name: /2025/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Показать расшифровку' }));
  await screen.findByText('Confirmed transcript');
  fireEvent.click(within(screen.getByRole('navigation')).getByRole('link', { name: 'Уроки' }));
  await screen.findByText(/Отменён/);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
});

it('applies the saved time zone to day filtering, preserves the filter on return and supports automatic time', async () => {
  const request = openPortal('/portal?tab=settings');
  fireEvent.change(await screen.findByRole('combobox', { name: /Язык интерфейса/ }), {
    target: { value: 'en' },
  });
  fireEvent.change(screen.getByRole('combobox', { name: /Time zone/ }), {
    target: { value: 'Asia/Tokyo' },
  });
  expect(localStorage.getItem('portal-language')).toBe('en');
  expect(localStorage.getItem('portal-zone')).toBe('Asia/Tokyo');
  fireEvent.click(screen.getByRole('link', { name: 'Lessons' }));
  const day = await screen.findByLabelText('Lesson date');
  request.mockClear();
  fireEvent.change(day, {
    target: { value: '2025-05-05' },
  });
  await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: /5 May 2025/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Show transcript' }));
  await screen.findByText('Confirmed transcript');
  fireEvent.click(screen.getByRole('link', { name: 'Lessons', current: false }));
  expect(((await screen.findByLabelText('Lesson date')) as HTMLInputElement).value).toBe(
    '2025-05-05',
  );
  fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
  fireEvent.change(await screen.findByRole('combobox', { name: /Time zone/ }), {
    target: { value: '' },
  });
  expect(localStorage.getItem('portal-zone')).toBe('');
});

it('keeps a foreign lesson inaccessible and rechecks the session when changing screens', async () => {
  const request = openPortal('/portal/lessons/foreign');
  await screen.findByText('Урок недоступен.');
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  fireEvent.click(screen.getByRole('link', { name: 'Главная' }));
  await screen.findByRole('link', { name: 'Войти через Google' });
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByRole('list')).toBeNull();
});

it('keeps the current screen usable during navigation and discards a superseded response', async () => {
  const request = openPortal('/portal?tab=lessons');
  const payments = await screen.findByRole('link', { name: 'Оплаты' });
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  fireEvent.click(payments);
  await screen.findByRole('status', { name: 'Загрузка…' });
  expect(payments.hasAttribute('data-pending')).toBe(true);
  expect(screen.getByRole('checkbox')).toBeDefined();
  fireEvent.click(screen.getByRole('link', { name: 'Настройки' }));
  await screen.findByRole('heading', { name: 'Настройки' });
  finish(Response.json({ lessons: [], payments: [], balance: 777 }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(screen.queryByText('777')).toBeNull();
  expect(screen.getByRole('combobox', { name: /Язык интерфейса/ })).toBeDefined();
});

it('lets the learner read the worksheet while a slow transcript loads and retry in place', async () => {
  const request = openPortal('/portal?tab=lessons');
  const link = await screen.findByRole('link', { name: /мая/ });
  let fail!: (response: Response) => void;
  request.mockResolvedValueOnce(Response.json(home));
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        fail = resolve;
      }),
  );
  fireEvent.click(link);
  const toggle = await screen.findByRole('button', { name: 'Показать расшифровку' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText(/Загружаем/)).toBeNull();
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/api/student/home',
    '/api/student/home',
    '/api/student/lessons/own/transcript',
  ]);
  fireEvent.click(toggle);
  expect(screen.getByRole('status').textContent).toContain('Загружаем');
  expect(screen.getByRole('link', { name: /Открыть задание/ }).getAttribute('href')).toBe(url);
  fail(new Response(null, { status: 503 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Повторить' }));
  await screen.findByText('Confirmed transcript');
  fireEvent.click(toggle);
  expect(screen.queryByText('Confirmed transcript')).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByText('Confirmed transcript')).toBeDefined();
  expect(request).toHaveBeenCalledTimes(4);
});
