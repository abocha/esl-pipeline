import { z } from 'zod';

import type { OrganizationQuota } from '@esl-pipeline/contracts';

import { OPENAI_MODEL_GROUPS } from '../domain/openai-model-groups.js';

const usagePage = z.object({
  has_more: z.boolean(),
  next_page: z.string().nullish(),
  data: z.array(
    z.object({
      start_time: z.number(),
      results: z.array(
        z.object({
          model: z.string().nullable(),
          service_tier: z.string().nullish(),
          input_tokens: z.number().int().nonnegative(),
          output_tokens: z.number().int().nonnegative(),
        }),
      ),
    }),
  ),
});

function usageGroup(model: string | null) {
  // Usage may contain the dated snapshot instead of the requested alias.
  const alias = model?.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return (['larger', 'efficient'] as const).find((group) =>
    OPENAI_MODEL_GROUPS[group].some((id) => id === model || id === alias),
  );
}

export async function readOrganizationQuota(
  key: string | undefined,
  now = new Date(),
): Promise<OrganizationQuota> {
  const empty = { asOf: now.toISOString(), larger: null, efficient: null };
  if (!key) return { ...empty, status: 'unconfigured' };
  const start = Math.floor(now.getTime() / 86400000) * 86400;
  const url = new URL('https://api.openai.com/v1/organization/usage/completions');
  url.searchParams.set('start_time', String(start));
  url.searchParams.set('bucket_width', '1d');
  url.searchParams.append('group_by', 'model');
  url.searchParams.append('group_by', 'service_tier');
  const totals = { larger: 0, efficient: 0 };
  const signal = AbortSignal.timeout(8000);
  let tierSeen = false;
  try {
    for (let page = 0; page < 10; page++) {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${key}` },
        signal,
        redirect: 'error',
      });
      if (!response.ok) return { ...empty, status: 'unavailable' };
      const usage = usagePage.parse(await response.json());
      for (const bucket of usage.data) {
        if (bucket.start_time !== start) return { ...empty, status: 'incomplete' };
        for (const row of bucket.results) {
          if (!row.service_tier) return { ...empty, status: 'incomplete' };
          if (row.service_tier !== 'incentivized-tier') continue;
          tierSeen = true;
          const group = usageGroup(row.model);
          if (!group) return { ...empty, status: 'incomplete' };
          totals[group] += row.input_tokens + row.output_tokens;
        }
      }
      if (!usage.has_more) {
        return tierSeen
          ? { ...empty, ...totals, status: 'reported' }
          : { ...empty, status: 'incomplete' };
      }
      if (!usage.next_page) break;
      url.searchParams.set('page', usage.next_page);
    }
    return { ...empty, status: 'incomplete' };
  } catch {
    // Never forward upstream errors or credential-bearing request details.
    return { ...empty, status: 'unavailable' };
  }
}
