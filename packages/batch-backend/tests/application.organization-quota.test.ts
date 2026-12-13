import { afterEach, expect, it, vi } from 'vitest';

import { readOrganizationQuota } from '../src/application/organization-quota.js';

const day = new Date('2026-12-13T03:00:00Z');
const start = Date.parse('2026-12-13T00:00:00Z') / 1000;
const row = {
  model: 'gpt-6.3-astra',
  service_tier: 'incentivized-tier',
  input_tokens: 100,
  input_cached_tokens: 40,
  output_tokens: 25,
};
function page(rows: unknown[], next?: string) {
  return Response.json({
    data: [{ start_time: start, results: rows }],
    has_more: !!next,
    next_page: next ?? null,
  });
}
afterEach(() => vi.unstubAllGlobals());
it('sums only incentive inputs and outputs for the whole UTC day across projects and pages', async () => {
  const urls: URL[] = [];
  const fetch = vi.fn(async (url: URL) => {
    urls.push(new URL(url));
    return urls.length === 1
      ? page([row, { ...row, service_tier: 'default' }], 'next')
      : page([
          { ...row, model: 'gpt-6.1-sol' },
          { ...row, model: 'gpt-5.6-luna-2026-07-15' },
        ]);
  });
  vi.stubGlobal('fetch', fetch);
  expect(await readOrganizationQuota('test', day)).toMatchObject({
    larger: 250,
    efficient: 125,
    status: 'reported',
  });
  expect(urls[0]?.searchParams.getAll('group_by')).toEqual(['model', 'service_tier']);
  expect(urls[0]?.searchParams.get('start_time')).toBe(String(start));
  expect(urls[0]?.searchParams.has('project_ids')).toBe(false);
  expect(urls[1]?.searchParams.get('page')).toBe('next');
});
it('never reports guessed amounts for absent credentials, missing tier, unknown models or provider failures', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(page([{ ...row, service_tier: null }]))
    .mockResolvedValueOnce(page([{ ...row, model: 'future-model' }]))
    .mockResolvedValueOnce(new Response('secret details', { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  expect((await readOrganizationQuota(undefined)).status).toBe('unconfigured');
  expect(fetch).not.toHaveBeenCalled();
  for (const status of ['incomplete', 'incomplete', 'unavailable']) {
    expect(await readOrganizationQuota('secret', day)).toEqual({
      status,
      larger: null,
      efficient: null,
      asOf: day.toISOString(),
    });
  }
});
