import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
function openPortal(
  path: string,
  handler: (path: string, init?: RequestInit) => Promise<Response> = async (path) =>
    Response.json(path === '/api/student/home' ? home : { text: 'Confirmed transcript' }),
) {
  const request = vi.fn(handler);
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
  fireEvent.change(screen.getByRole('combobox', { name: 'Portal time zone' }), {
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
  fireEvent.change(await screen.findByRole('combobox', { name: 'Portal time zone' }), {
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
  await waitFor(() =>
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/student/home',
      '/api/student/home',
      '/api/student/lessons/own/transcript',
    ]),
  );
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

const calendar = {
  slots: ['2030-03-20T13:00:00Z'],
  lessons: [{ id: 'own', startsAt: '2030-03-20T12:00:00Z', duration: 50 }],
  duration: 50,
  notice: 12,
  move: 12,
  cancel: 12,
  lateCharge: false,
  noShowCharge: false,
  pending: [],
};
const schedule = {
  ...home,
  lessons: [
    {
      ...home.lessons[0],
      startsAt: calendar.lessons[0]!.startsAt,
      status: 'scheduled',
      homework: [],
    },
  ],
};
function returnToTab() {
  fireEvent(document, new Event('visibilitychange'));
}

it('finishes queued notification changes before leaving Settings and preserves a revoked choice on return', async () => {
  let account = {
    verified: true,
    homeworkAvailable: true,
    paymentsAvailable: true,
    homework: true,
    payments: false,
  };
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writes: unknown[] = [];
  openPortal('/portal?tab=settings', async (path, init) => {
    if (path.endsWith('/home')) return Response.json(home);
    if (init?.method === 'PUT') {
      const change = JSON.parse(String(init.body));
      writes.push(change);
      if (writes.length === 1) await first;
      account = { ...account, ...change };
    }
    return Response.json(account);
  });
  fireEvent.click(await screen.findByLabelText('Преподаватель записал оплату'));
  fireEvent.click(screen.getByLabelText('Новая домашняя работа'));
  const leave = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(true);
  fireEvent.click(screen.getByRole('link', { name: 'Уроки' }));
  expect(writes).toEqual([{ payments: true }]);
  release();
  await screen.findByRole('heading', { name: 'Уроки и домашние задания' });
  expect(writes).toEqual([{ payments: true }, { homework: false }]);
  fireEvent.click(screen.getByRole('link', { name: 'Настройки' }));
  await screen.findByRole('checkbox', { name: 'Новая домашняя работа', checked: false });
  expect(
    screen.getByRole('checkbox', { name: 'Преподаватель записал оплату', checked: true }),
  ).toBeTruthy();
});

it('prevents edits on the outgoing Settings screen while the next screen loads', async () => {
  let release!: () => void;
  const leaving = new Promise<void>((resolve) => {
    release = resolve;
  });
  let opened = false;
  const request = openPortal('/portal?tab=settings', async (path) => {
    if (path.endsWith('/home')) {
      if (opened) await leaving;
      return Response.json(home);
    }
    opened = true;
    return Response.json({ verified: true, homeworkAvailable: true, homework: true });
  });
  const homework = await screen.findByLabelText('Новая домашняя работа');
  fireEvent.click(screen.getByRole('link', { name: 'Уроки' }));
  await waitFor(() => expect((homework as HTMLInputElement).disabled).toBe(true));
  homework.click();
  release();
  await screen.findByRole('heading', { name: 'Уроки и домашние задания' });
  expect(request.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  expect((screen.getByRole('button', { name: 'Выйти' }) as HTMLButtonElement).disabled).toBe(false);
});

it.each(['queued', 'failed'])(
  'reports a %s change on tab return without replaying consent after the session check',
  async (outcome) => {
    localStorage.setItem('portal-language', 'en');
    const account = { verified: true, homeworkAvailable: true, homework: false };
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = openPortal('/portal?tab=settings', async (path, init) => {
      if (path.endsWith('/home')) return Response.json(home);
      if (init?.method === 'PUT') {
        await first;
        if (outcome === 'failed') throw new Error('offline');
        return Response.json({ ...account, homework: true });
      }
      return Response.json(account);
    });
    const homework = await screen.findByLabelText('New homework');
    fireEvent.click(homework);
    if (outcome === 'queued') fireEvent.click(homework);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      await act(async () => release());
    } finally {
      hidden.mockRestore();
    }
    returnToTab();
    await screen.findByRole('checkbox', { name: 'New homework', checked: false });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  },
);

it('saves a detailed-notice withdrawal at once and says when it may not have been saved', async () => {
  let content = { language: 'en', timeZone: null, detailed: true, detailsAvailable: true };
  let offline = true;
  const writes: unknown[] = [];
  localStorage.setItem('portal-language', 'en');
  openPortal('/portal?tab=settings', async (path, init) => {
    if (path.endsWith('/home')) return Response.json(home);
    if (!path.endsWith('/notice-content')) return Response.json({ verified: true });
    if (init?.method === 'PUT') {
      const change = JSON.parse(String(init.body));
      writes.push(change);
      if (offline) throw new Error('offline');
      content = { ...content, ...change };
    }
    return Response.json(content);
  });
  const detailed = await screen.findByRole('checkbox', { name: 'Detailed notifications' });
  fireEvent.click(detailed);
  expect((await screen.findByRole('alert')).textContent).toContain('They may still be on.');
  expect((detailed as HTMLInputElement).checked).toBe(true);
  expect(writes).toEqual([{ detailed: false }]);
  offline = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('Settings saved.');
  expect((detailed as HTMLInputElement).checked).toBe(false);
  expect(content.detailed).toBe(false);
});

it('keeps the submitted request across a slow POST, tab return and navigation, then shows its receipt after revalidation', async () => {
  localStorage.setItem('portal-language', 'en');
  const writes: string[] = [];
  let loseResponse!: () => void;
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path === '/api/student/home') return Response.json(schedule);
    if (init?.method !== 'POST') return Response.json(calendar);
    writes.push(String(init.body));
    if (writes.length === 1)
      return new Promise<Response>((_, reject) => {
        loseResponse = () => reject(Error('offline'));
      });
    return Response.json({ state: 'review' }, { status: 202 });
  });
  fireEvent.click(await screen.findByText('Cancel'));
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getByText('Confirm cancellation'));
  await screen.findByText('Sending request…');
  returnToTab();
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Move' }).disabled).toBe(true),
  );
  loseResponse();
  await screen.findByText('Check the same request');
  fireEvent.click(screen.getByText('Lessons'));
  await screen.findByText('Lessons and homework');
  fireEvent.click(screen.getByText('Schedule'));
  const retry = await screen.findByText('Check the same request');
  expect(writes).toHaveLength(1);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
  fireEvent.click(retry);
  await screen.findByText(/Request sent for review/);
  await screen.findByText('Move');
  expect(screen.getByText(/original lesson stays scheduled/)).toBeTruthy();
  expect(writes).toEqual([writes[0], writes[0]]);
  expect(JSON.parse(writes[0]!)).toEqual({
    key: expect.any(String),
    action: 'cancel',
    lessonId: 'own',
    expectedStartsAt: calendar.lessons[0]!.startsAt,
  });
});

it('drops a lost request when access changes and never replays against another learner', async () => {
  localStorage.setItem('portal-language', 'en');
  let switched = false;
  const request = openPortal('/portal?tab=schedule', async (path, init) => {
    if (path === '/api/student/home')
      return Response.json(switched ? { ...home, lessons: [], materials: [] } : schedule);
    if (init?.method === 'POST') throw Error('lost');
    return Response.json(switched ? { ...calendar, lessons: [], slots: [] } : calendar);
  });
  fireEvent.click(await screen.findByText('Cancel'));
  fireEvent.click(screen.getByText('Confirm cancellation'));
  await screen.findByText('Check the same request');
  switched = true;
  returnToTab();
  await screen.findByText('No slots available right now.');
  expect(screen.queryByText('Check the same request')).toBeNull();
  expect(screen.queryByText(/Cancelling/)).toBeNull();
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('restores server pairing progress without retaining a previous secret link or consenting automatically', async () => {
  localStorage.setItem('portal-language', 'en');
  let paired = false;
  const request = openPortal('/portal?tab=settings', async (path, init) => {
    if (path.endsWith('/home')) return Response.json(home);
    if (path.endsWith('/account'))
      return Response.json({
        verified: true,
        linked: true,
        telegram: true,
        canMessage: true,
        messages: false,
      });
    if (init?.method === 'POST') {
      paired = true;
      return Response.json({ url: '/bot' });
    }
    return Response.json({ state: paired ? 'pending' : 'idle' });
  });
  fireEvent.click(await screen.findByText('Connect Telegram notifications'));
  await screen.findByText('Open bot');
  returnToTab();
  await screen.findByText(/Waiting for the bot/);
  expect(screen.queryByText('Open bot')).toBeNull();
  expect(screen.getByText('Create a new link')).toBeTruthy();
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('requires fresh review when there is no owned lesson and reuses the lost key for the same slot', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  const writes: string[] = [];
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path.endsWith('/home')) return Response.json({ ...home, lessons: [], materials: [] });
    if (init?.method !== 'POST') return Response.json({ ...calendar, lessons: [] });
    writes.push(String(init.body));
    if (writes.length === 1) throw Error('offline');
    return Response.json({ state: 'pending' }, { status: 202 });
  });
  fireEvent.click(await screen.findByText('22:00'));
  fireEvent.click(screen.getByText('Book this time'));
  await screen.findByText('Check the same request');
  fireEvent.click(screen.getByText('Lessons'));
  await screen.findByText('Lessons and homework');
  fireEvent.click(screen.getByText('Schedule'));
  fireEvent.click(await screen.findByText('22:00'));
  expect(screen.queryByText('Check the same request')).toBeNull();
  expect(writes).toHaveLength(1);
  fireEvent.click(screen.getByText('Book this time'));
  await screen.findByText(/Request received/);
  expect(writes).toEqual([writes[0], writes[0]]);
  expect(JSON.parse(writes[0]!)).toEqual({
    key: expect.any(String),
    action: 'book',
    startsAt: calendar.slots[0],
  });
});

it('uses the learner time zone for material dates in the library and on the lesson', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  const reading = { ...home.materials[0], createdAt: '2025-05-04T21:00:00Z' };
  openPortal('/portal?tab=materials', async (path) =>
    Response.json(path.endsWith('/home') ? { ...home, materials: [reading] } : { text: null }),
  );
  await screen.findByText('5 May 2025');
  fireEvent.click(screen.getByText('Extra practice'));
  fireEvent.click(await screen.findByRole('link', { name: /Lesson · 5 May 2025/ }));
  await screen.findByRole('heading', { name: /5 May 2025/ });
  expect(screen.getByText('5 May 2025')).toBeTruthy();
});

it('reports an unknown result when the check of a lost request is rejected and unlocks only on Refresh', async () => {
  localStorage.setItem('portal-language', 'en');
  const writes: string[] = [];
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path === '/api/student/home') return Response.json(schedule);
    if (init?.method !== 'POST') return Response.json(calendar);
    writes.push(String(init.body));
    if (writes.length === 1) throw Error('offline');
    return Response.json({ error: 'slot_unavailable' }, { status: 409 });
  });
  fireEvent.click(await screen.findByText('Cancel'));
  fireEvent.click(screen.getByText('Confirm cancellation'));
  fireEvent.click(await screen.findByText('Check the same request'));
  await screen.findByText(/result is unknown/);
  expect(screen.queryByText('Check the same request')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Move' }).disabled).toBe(true);
  fireEvent.click(screen.getByText('Lessons'));
  await screen.findByText('Lessons and homework');
  fireEvent.click(screen.getByText('Schedule'));
  await screen.findByText(/result is unknown/);
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Move' })).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Move' }).disabled).toBe(false),
  );
  expect(screen.queryByText(/result is unknown/)).toBeNull();
  expect(screen.queryByText('Check the same request')).toBeNull();
  expect(writes).toEqual([writes[0], writes[0]]);
});

it('keeps the key of a rejected first booking for a reviewed booking of the same slot after Refresh', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  const writes: string[] = [];
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path.endsWith('/home')) return Response.json({ ...home, lessons: [], materials: [] });
    if (init?.method !== 'POST') return Response.json({ ...calendar, lessons: [] });
    writes.push(String(init.body));
    if (writes.length === 1) throw Error('offline');
    if (writes.length === 2) return Response.json({}, { status: 409 });
    return Response.json({ state: 'pending' }, { status: 202 });
  });
  fireEvent.click(await screen.findByText('22:00'));
  fireEvent.click(screen.getByText('Book this time'));
  fireEvent.click(await screen.findByText('Check the same request'));
  await screen.findByText(/result is unknown/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '22:00' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  fireEvent.click(await screen.findByText('22:00'));
  expect(screen.queryByText(/result is unknown/)).toBeNull();
  fireEvent.click(screen.getByText('Book this time'));
  await screen.findByText(/Request received/);
  expect(writes).toEqual([writes[0], writes[0], writes[0]]);
});

it('shows a booking as confirmed once the lesson exists, without a refresh', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const startsAt = calendar.slots[0]!;
  let accepted = false;
  let applied = false;
  openPortal('/portal?tab=schedule', async (path, init) => {
    const lesson = { id: 'new', startsAt, durationMinutes: 50, status: 'scheduled', homework: [] };
    if (path.endsWith('/home'))
      return Response.json({ ...home, materials: [], lessons: applied ? [lesson] : [] });
    if (init?.method !== 'POST') return Response.json({ ...calendar, lessons: [] });
    accepted = true;
    return Response.json({ state: 'pending' }, { status: 202 });
  });
  try {
    fireEvent.click(await screen.findByText('22:00'));
    fireEvent.click(screen.getByText('Book this time'));
    await screen.findByText(/Request received/);
    await vi.advanceTimersByTimeAsync(3500);
    expect(accepted).toBe(true);
    expect(screen.queryByText('You are booked')).toBeNull();
    applied = true;
    await vi.advanceTimersByTimeAsync(3500);
    expect(await screen.findByText('You are booked')).toBeTruthy();
    expect(screen.queryByText(/Request received/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('says a refused booking is not confirmed and lets the learner pick another time', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const startsAt = calendar.slots[0]!;
  let refused = false;
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path.endsWith('/home')) return Response.json({ ...home, materials: [], lessons: [] });
    if (init?.method === 'POST') {
      refused = true;
      return Response.json({ state: 'pending' }, { status: 202 });
    }
    const past = { action: 'book', state: 'needs_review', originalStart: null };
    return Response.json({
      ...calendar,
      lessons: [],
      pending: [
        { ...past, id: 'old', startsAt: '2025-01-01T10:00:00Z' },
        ...(refused ? [{ ...past, id: 'refused', startsAt }] : []),
      ],
    });
  });
  try {
    fireEvent.click(await screen.findByText('22:00'));
    fireEvent.click(screen.getByText('Book this time'));
    await screen.findByText(/Request received/);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(await screen.findByText(/Booking for .* not confirmed/)).toBeTruthy();
    expect(screen.queryByText(/2025/)).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '22:00' }).disabled).toBe(false),
    );
  } finally {
    vi.useRealTimers();
  }
});

it('confirms a move the calendar applied late, without a refresh or a second request', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const startsAt = calendar.slots[0]!;
  let posts = 0;
  let applied = false;
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path.endsWith('/home'))
      return Response.json(
        applied ? { ...schedule, lessons: [{ ...schedule.lessons[0], startsAt }] } : schedule,
      );
    if (init?.method === 'POST') {
      posts += 1;
      return Response.json({ state: 'pending' }, { status: 202 });
    }
    return Response.json(
      posts && !applied
        ? {
            ...calendar,
            lessons: [],
            pending: [
              {
                id: 'move',
                action: 'move',
                state: 'retry_wait',
                originalStart: calendar.lessons[0]!.startsAt,
                startsAt,
              },
            ],
          }
        : calendar,
    );
  });
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Move' }));
    fireEvent.click(await screen.findByRole('button', { name: '22:00' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm move' }));
    await screen.findByText('Moving the lesson');
    await vi.advanceTimersByTimeAsync(16_000);
    await screen.findByText(/calendar is slower than usual/);
    applied = true;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await screen.findByText('Lesson moved')).toBeTruthy();
    expect(posts).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('books the same moment after the learner switches the time zone', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  const startsAt = '2030-03-20T16:00:00Z';
  let sent = '';
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path.endsWith('/home')) return Response.json(schedule);
    if (init?.method !== 'POST') return Response.json({ ...calendar, slots: [startsAt] });
    sent = String(init.body);
    return Response.json({ state: 'pending' }, { status: 202 });
  });
  fireEvent.click(await screen.findByRole('button', { name: '01:00' }));
  expect(screen.getByText('Thursday 21 March at 01:00')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'Time zone' }), {
    target: { value: 'America/New_York' },
  });
  expect(screen.getByText('Wednesday 20 March at 12:00')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Book this time' }));
  await screen.findByText('Request received');
  expect(JSON.parse(sent)).toEqual({ key: expect.any(String), action: 'book', startsAt });
});

it('reads the times again when the chosen one is taken and sends the next choice as a new request', async () => {
  localStorage.setItem('portal-language', 'en');
  localStorage.setItem('portal-zone', 'Asia/Tokyo');
  const writes: { key: string; startsAt: string }[] = [];
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path.endsWith('/home')) return Response.json({ ...home, lessons: [], materials: [] });
    if (init?.method !== 'POST')
      return Response.json({
        ...calendar,
        lessons: [],
        slots: writes.length ? ['2030-03-20T14:00:00Z'] : calendar.slots,
      });
    writes.push(JSON.parse(String(init.body)));
    return writes.length === 1
      ? Response.json({ error: 'slot_unavailable' }, { status: 409 })
      : Response.json({ state: 'pending' }, { status: 202 });
  });
  fireEvent.click(await screen.findByRole('button', { name: '22:00' }));
  fireEvent.click(screen.getByRole('button', { name: 'Book this time' }));
  await screen.findByText(/no longer available/);
  fireEvent.click(await screen.findByRole('button', { name: '23:00' }));
  expect(screen.queryByRole('button', { name: '22:00' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Book this time' }));
  await screen.findByText('Request received');
  expect(writes.map((write) => write.startsAt)).toEqual([
    calendar.slots[0],
    '2030-03-20T14:00:00Z',
  ]);
  expect(writes[1]!.key).not.toBe(writes[0]!.key);
});

it('keeps a way to recover a lost request when the calendar fails after a tab return', async () => {
  localStorage.setItem('portal-language', 'en');
  const writes: string[] = [];
  let down = false;
  openPortal('/portal?tab=schedule', async (path, init) => {
    if (path.endsWith('/home')) return Response.json(schedule);
    if (init?.method === 'POST') {
      writes.push(String(init.body));
      if (writes.length === 1) throw Error('offline');
      return Response.json({ state: 'pending' }, { status: 202 });
    }
    return down ? new Response(null, { status: 503 }) : Response.json(calendar);
  });
  fireEvent.click(await screen.findByRole('button', { name: /^\d\d:00$/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Book this time' }));
  await screen.findByText('Check the same request');
  down = true;
  returnToTab();
  const refresh = await screen.findByRole('button', { name: 'Refresh' });
  down = false;
  fireEvent.click(refresh);
  fireEvent.click(await screen.findByRole('button', { name: 'Check the same request' }));
  await screen.findByText('Request received');
  expect(writes).toEqual([writes[0], writes[0]]);
});

it('shows an offline notice, recovers on reconnect, and stores no private learner data', async () => {
  localStorage.setItem('portal-language', 'en');
  let online = false;
  const originalOnLine = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
  try {
    openPortal('/portal', async () => {
      if (!online) throw new TypeError('Failed to fetch');
      return Response.json(home);
    });
    expect((await screen.findByRole('alert')).textContent).toContain('No internet connection.');
    expect(localStorage.getItem('portal-language')).toBe('en');
    expect(Object.keys(localStorage)).toEqual(['portal-language']);
    expect(sessionStorage.length).toBe(0);

    online = true;
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await screen.findByRole('button', { name: 'Sign out' });
    expect(screen.queryByText(/No internet connection/)).toBeNull();
    expect(Object.keys(localStorage)).toEqual(['portal-language']);

    online = false;
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
    });
    expect((await screen.findByRole('status')).textContent).toBe('No internet connection.');
  } finally {
    if (originalOnLine) Object.defineProperty(window.navigator, 'onLine', originalOnLine);
    else delete (window.navigator as { onLine?: boolean }).onLine;
  }
});
