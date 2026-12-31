import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';

import { withPgClient } from '../infrastructure/db.js';
import { logger } from '../infrastructure/logger.js';
import { ArtifactWorkingConflictError } from './artifact-working-conflict.js';
import type { DraftRecord } from './draft-model.js';

interface DraftRow {
  id: string;
  prompt_package_id: string;
  student_id: string | null;
  lesson_id: string | null;
  format?: 'markdown' | 'assignment_v1';
  storage_uri: string;
  working_version: number | null;
  content_hash: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface InsertDraftParams {
  id?: string;
  promptPackageId: string;
  studentId?: string | null;
  lessonId?: string | null;
  format?: 'markdown' | 'assignment_v1';
  storageUri: string;
  workingVersion: number;
  contentHash: string;
  createdBy?: string | null;
}

export async function insertDraft(params: InsertDraftParams): Promise<DraftRecord> {
  const draft = await withPgClient(async (client: PoolClient) => {
    await client.query('BEGIN');
    try {
      const saved = await insertOrReuseDraft(client, params);
      await client.query('COMMIT');
      return saved;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  logger.info('Draft inserted', { draftId: draft.id });
  return draft;
}

/** Runs inside the caller's transaction. */
export async function insertOrReuseDraft(
  client: PoolClient,
  params: InsertDraftParams,
): Promise<DraftRecord> {
  // Two tabs, or a tab and its reload, can save the same answer. They must share one draft, or
  // edits in the tab that attached second would go to a draft nobody opens again.
  await client.query('SELECT 1 FROM prompt_packages WHERE id = $1 FOR NO KEY UPDATE', [
    params.promptPackageId,
  ]);
  const existing = await client.query(
    `SELECT id, prompt_package_id, student_id, lesson_id, format, storage_uri,
            working_version, content_hash, created_by, created_at, updated_at
     FROM drafts WHERE prompt_package_id = $1 AND content_hash = $2 AND working_version = 1
       AND format = $3 AND created_by IS NOT DISTINCT FROM $4
     ORDER BY created_at LIMIT 1`,
    [
      params.promptPackageId,
      params.contentHash,
      params.format ?? 'markdown',
      params.createdBy ?? null,
    ],
  );
  if (existing.rows[0]) return mapRowToDraft(existing.rows[0]);
  return insertNewDraft(client, params);
}

/** Runs inside the caller's transaction. */
export async function insertNewDraft(
  client: PoolClient,
  params: InsertDraftParams,
): Promise<DraftRecord> {
  const now = new Date();
  const result = await client.query(
    `
    INSERT INTO drafts (
      id,
      prompt_package_id,
      student_id,
      lesson_id,
      format,
      storage_uri,
      working_version,
      content_hash,
      created_by,
      created_at,
      updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING
      id,
      prompt_package_id,
      student_id,
      lesson_id,
      format,
      storage_uri,
      working_version,
      content_hash,
      created_by,
      created_at,
      updated_at
    `,
    [
      params.id ?? randomUUID(),
      params.promptPackageId,
      params.studentId ?? null,
      params.lessonId ?? null,
      params.format ?? 'markdown',
      params.storageUri,
      params.workingVersion,
      params.contentHash,
      params.createdBy ?? null,
      now,
      now,
    ],
  );
  return mapRowToDraft(result.rows[0]);
}

export async function getDraftById(id: string): Promise<DraftRecord | null> {
  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT id, prompt_package_id, student_id, lesson_id, format, storage_uri,
             working_version, content_hash, created_by, created_at, updated_at
      FROM drafts
      WHERE id = $1
      `,
      [id],
    );
    return result.rows[0];
  });

  return row ? mapRowToDraft(row) : null;
}

function mapRowToDraft(row: DraftRow): DraftRecord {
  return {
    id: row.id,
    promptPackageId: row.prompt_package_id,
    studentId: row.student_id ?? null,
    lessonId: row.lesson_id ?? null,
    format: row.format ?? 'markdown',
    storageUri: row.storage_uri,
    workingVersion: row.working_version,
    contentHash: row.content_hash,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface UpdateDraftParams {
  id: string;
  expectedWorkingVersion: number;
  storageUri: string;
  contentHash: string;
  /** The prompt that produced this version, when it is not the one of the previous version. */
  promptPackageId?: string;
}

/** Writes the next version only over the expected one. Runs on the caller's client. */
export async function advanceDraft(
  client: PoolClient,
  params: UpdateDraftParams,
): Promise<DraftRecord | null> {
  const result = await client.query(
    `
    UPDATE drafts
    SET
      storage_uri = $3,
      content_hash = $4,
      working_version = working_version + 1,
      updated_at = $5,
      prompt_package_id = COALESCE($6, prompt_package_id)
    WHERE id = $1 AND working_version = $2
    RETURNING
      id,
      prompt_package_id,
      student_id,
      lesson_id,
      format,
      storage_uri,
      working_version,
      content_hash,
      created_by,
      created_at,
      updated_at
    `,
    [
      params.id,
      params.expectedWorkingVersion,
      params.storageUri,
      params.contentHash,
      new Date(),
      params.promptPackageId ?? null,
    ],
  );
  return result.rows[0] ? mapRowToDraft(result.rows[0]) : null;
}

export async function updateDraftWorkingContent(params: UpdateDraftParams): Promise<DraftRecord> {
  const updated = await withPgClient((client) => advanceDraft(client, params));

  if (!updated) {
    const latest = await getDraftById(params.id);
    if (!latest) throw new Error(`Draft not found: ${params.id}`);
    // A transient failure can lose the acknowledgement after the CAS commits.
    // Only acknowledge its exact successor, without writing or advancing the version again.
    if (
      latest.format === 'assignment_v1' &&
      latest.workingVersion === params.expectedWorkingVersion + 1 &&
      latest.contentHash === params.contentHash &&
      latest.storageUri === params.storageUri
    ) {
      return latest;
    }
    throw new ArtifactWorkingConflictError(latest);
  }
  logger.info('Draft updated', { draftId: params.id });
  return updated;
}

export async function getDraftByIdForUpdate(
  client: PoolClient,
  id: string,
): Promise<DraftRecord | null> {
  const result = await client.query(
    `
    SELECT id, prompt_package_id, student_id, lesson_id, format, storage_uri,
           working_version, content_hash, created_by, created_at, updated_at
    FROM drafts
    WHERE id = $1
    FOR UPDATE
    `,
    [id],
  );
  return result.rows[0] ? mapRowToDraft(result.rows[0]) : null;
}
