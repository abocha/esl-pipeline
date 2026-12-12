import type { PoolClient } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockWithPgClient = vi.fn();

vi.mock('../src/infrastructure/db.js', () => ({ withPgClient: mockWithPgClient }));
vi.mock('../src/infrastructure/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn() },
}));

const latestRow = {
  id: '44444444-4444-4444-8444-444444444444',
  prompt_package_id: '55555555-5555-4555-8555-555555555555',
  student_id: null,
  lesson_id: null,
  format: 'assignment_v1',
  storage_uri: `local://drafts/44444444-4444-4444-8444-444444444444/content/${'b'.repeat(64)}.json`,
  working_version: 2,
  content_hash: 'b'.repeat(64),
  created_by: null,
  created_at: new Date('2026-07-10T00:00:00.000Z'),
  updated_at: new Date('2026-07-10T00:10:00.000Z'),
};

describe('domain/draft-repository', () => {
  beforeEach(() => vi.clearAllMocks());

  const request = {
    id: latestRow.id,
    expectedWorkingVersion: 1,
    storageUri: latestRow.storage_uri,
    contentHash: latestRow.content_hash,
  };

  it('acknowledges an exact single-step replay after a lost draft save response', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [latestRow] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [latestRow] });
    mockWithPgClient.mockImplementation(async (callback) => callback({ query }));
    const { updateDraftWorkingContent } = await import('../src/domain/draft-repository.js');

    const committed = await updateDraftWorkingContent(request);
    expect(committed).toMatchObject({ workingVersion: 2, contentHash: latestRow.content_hash });
    await expect(updateDraftWorkingContent(request)).resolves.toEqual(committed);
    expect(query.mock.calls[1]?.[0]).toContain('WHERE id = $1 AND working_version = $2');
    expect(query.mock.calls[2]?.[0]).toContain('SELECT');
  });

  it.each([
    [
      'a competing edit',
      { content_hash: 'c'.repeat(64), storage_uri: 'local://drafts/d/content/c.json' },
    ],
    ['a mismatched hash at the same location', { content_hash: 'c'.repeat(64) }],
    ['a different storage location', { storage_uri: 'local://drafts/other/content/b.json' }],
    ['the same content after intervening edits', { working_version: 4 }],
  ] as const)('reports the winning row for %s', async (_reason, changes) => {
    const winner = { ...latestRow, ...changes };
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [winner] });
    mockWithPgClient.mockImplementation(async (callback) => callback({ query }));
    const { updateDraftWorkingContent } = await import('../src/domain/draft-repository.js');

    await expect(updateDraftWorkingContent(request)).rejects.toMatchObject({
      code: 'ARTIFACT_WORKING_CONFLICT',
      latest: { workingVersion: winner.working_version, contentHash: winner.content_hash },
    });
  });

  it('locks the draft row used by confirmation', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [latestRow] });
    const client = { query } as unknown as PoolClient;
    const { getDraftByIdForUpdate } = await import('../src/domain/draft-repository.js');

    await expect(getDraftByIdForUpdate(client, latestRow.id)).resolves.toMatchObject({
      id: latestRow.id,
      workingVersion: 2,
    });
    expect(query.mock.calls[0]?.[0]).toContain('FOR UPDATE');
  });
});
