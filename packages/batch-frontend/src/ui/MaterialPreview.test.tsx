import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { MaterialPreview } from './MaterialPreview';

const base = {
  category: 'reference',
  createdAt: '2026-12-20',
  id: 'example',
  lessonIds: [],
  title: 'Notes',
  url: null,
} as const;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('renders a text attachment literally using the authorized download', async () => {
  const request = vi.fn().mockResolvedValue(
    new Response('<b>Not HTML</b>', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    }),
  );
  vi.stubGlobal('fetch', request);
  const { container } = render(
    <MaterialPreview en material={{ ...base, lessonIds: [], format: 'txt' }} />,
  );
  expect(await screen.findByText('<b>Not HTML</b>')).toBeTruthy();
  expect(container.querySelector('b')).toBeNull();
  expect(request).toHaveBeenCalledWith(
    '/api/student/materials/example/file',
    expect.objectContaining({ cache: 'no-store' }),
  );
});

it('falls back if access ends before the preview request', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
  render(<MaterialPreview en material={{ ...base, lessonIds: [], format: 'pdf' }} />);
  expect(await screen.findByText(/Preview unavailable/)).toBeTruthy();
});

it('uses the private MP3 playback route and offers a fallback on media errors', () => {
  render(<MaterialPreview en material={{ ...base, lessonIds: [], format: 'mp3' }} />);
  const audio = screen.getByLabelText('Notes');
  expect(audio.getAttribute('src')).toBe('/api/student/materials/example/file?play=1');
  fireEvent.error(audio);
  expect(screen.getByText(/Playback unavailable/)).toBeTruthy();
});

it('shows an image from the authorized download, in a form the content policy allows', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(new Response('png', { headers: { 'Content-Type': 'image/png' } }));
  vi.stubGlobal('fetch', request);
  render(<MaterialPreview en material={{ ...base, lessonIds: [], format: 'png' }} />);
  // The page's policy refuses blob: images.
  expect((await screen.findByRole('img')).getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  expect(request).toHaveBeenCalledWith(
    '/api/student/materials/example/file',
    expect.objectContaining({ cache: 'no-store' }),
  );
});
