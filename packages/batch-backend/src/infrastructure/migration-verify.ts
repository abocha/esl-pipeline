import { PoolClient } from 'pg';

import { createPgPool } from './db.js';

export interface VerificationResult {
  ok: boolean;
  errors: string[];
}

const REQUIRED_TABLES = [
  'schema_migrations',
  'users',
  'jobs',
  'homework_generation_settings',
  'homework_generations',
  'assignment_draft_versions',
  'homework_memory_handoffs',
  'recordings',
  'transcripts',
  'prompt_packages',
  'drafts',
  'student_profile_revisions',
  'student_profile_maintenance_changes',
  'student_profile_fact_suppressions',
  'legacy_profile_revisions',
  'template_revisions',
  'students',
  'legacy_profiles',
  'templates',
  'legacy_student_profile_bindings',
  'job_action_history',
  'generation_budget_counters',
  'user_settings',
  'uploaded_files',
  'workspaces',
  'workspace_memberships',
  'mcp_profile_identities',
  'mcp_payment_previews',
  'student_lesson_plans',
  'google_oauth_attempts',
  'google_oauth_grants',
  'workspace_calendar_connections',
  'calendar_operations',
  'calendar_schedule_bindings',
  'calendar_lesson_bindings',
  'student_lessons',
  'student_activity',
  'student_credit_events',
  'student_payment_records',
  'student_reminder_preferences',
  'workspace_business_settings',
];

const REQUIRED_CONSTRAINTS = [
  'users_role_check',
  'users_email_check',
  'jobs_state_check',
  'homework_generation_settings_pkey',
  'homework_generations_pkey',
  'homework_generations_user_id_fkey',
  'homework_generations_prompt_package_id_fkey',
  'homework_generations_base_draft_id_fkey',
  'homework_generations_draft_id_fkey',
  'assignment_draft_versions_pkey',
  'assignment_draft_versions_homework_generation_id_key',
  'assignment_draft_versions_assignment_session_id_fkey',
  'assignment_draft_versions_homework_generation_id_fkey',
  'assignment_draft_versions_prompt_package_id_fkey',
  'assignment_draft_versions_content_check',
  'homework_memory_handoffs_pkey',
  'homework_memory_handoffs_job_id_fkey',
  'homework_memory_handoffs_assignment_lineage_key_fkey',
  'jobs_mode_check',
  'jobs_user_id_fkey',
  'jobs_source_job_id_fkey',
  'recordings_source_check',
  'recordings_status_check',
  'transcripts_mode_check',
  'transcripts_recording_id_fkey',
  'prompt_packages_recording_id_fkey',
  'prompt_packages_transcript_id_fkey',
  'drafts_prompt_package_id_fkey',
  'drafts_created_by_fkey',
  'student_profile_revisions_student_id_fkey',
  'student_profile_revisions_source_check',
  'student_profile_revisions_status_check',
  'student_profile_revisions_version_number_check',
  'student_profile_revision_restore_owner_fkey',
  'student_profile_revision_base_owner_fkey',
  'profile_revisions_source_check',
  'profile_revisions_status_check',
  'profile_revisions_version_number_check',
  'template_revisions_source_check',
  'template_revisions_status_check',
  'template_revisions_version_number_check',
  'student_profile_bindings_student_id_fkey',
  'student_profile_bindings_profile_id_fkey',
  'student_profile_bindings_changed_by_fkey',
  'student_profile_bindings_effective_window_check',
  'job_action_history_job_id_fkey',
  'job_action_history_created_job_id_fkey',
  'job_action_history_requested_by_fkey',
  'job_action_history_action_type_check',
  'job_action_history_outcome_check',
  'uploaded_files_storage_provider_check',
  'uploaded_files_file_size_check',
  'user_settings_tts_strategy_check',
  'user_settings_tts_provider_check',
  'workspace_memberships_role_check',
  'mcp_profile_identities_pkey',
  'mcp_profile_identities_user_id_workspace_id_key',
  'mcp_profile_identities_user_id_fkey',
  'mcp_profile_identities_workspace_id_fkey',
  'mcp_payment_previews_pkey',
  'mcp_payment_previews_grant_id_request_id_key',
  'students_workspace_id_fkey',
  'student_activity_student_id_fkey',
  'student_activity_workspace_id_fkey',
  'student_activity_actor_user_id_fkey',
  'student_credit_events_activity_id_fkey',
  'student_credit_events_reversal_activity_id_fkey',
  'student_lesson_plans_student_id_fkey',
  'student_lesson_plans_workspace_id_fkey',
  'student_lessons_student_id_fkey',
  'google_oauth_attempts_connection_fkey',
  'google_oauth_grants_id_workspace_id_key',
  'calendar_operations_workspace_id_kind_idempotency_key_key',
  'calendar_schedule_bindings_connection_id_provider_event_id_key',
  'calendar_lesson_bindings_connection_id_provider_event_id_key',
  'calendar_lesson_bindings_schedule_binding_id_original_start_key',
  'student_lessons_status_check',
  'student_credit_events_type_check',
  'student_credit_events_nonzero_check',
  'student_payment_records_currency_check',
  'student_payment_records_receipt_reference_check',
  'student_reminder_preferences_channel_check',
  'workspace_business_settings_currency_check',
  'workspace_business_settings_rate_check',
  'workspace_business_settings_horizon_check',
];

const REQUIRED_INDEXES = [
  'idx_homework_generation_running',
  'idx_homework_generation_recent',
  'idx_homework_generations_prompt_package',
  'idx_assignment_draft_versions_session',
  'idx_assignment_draft_versions_prompt_package',
  'idx_prompt_packages_assignment_session',
  'idx_homework_memory_handoffs_retry',
  'idx_jobs_state_created_at',
  'idx_jobs_source_job_id',
  'idx_jobs_user_id',
  'idx_jobs_student_created_at_id',
  'idx_jobs_created_at_id',
  'idx_jobs_user_created_at_id',
  'idx_jobs_publish_target_state_created_at',
  'idx_recordings_student_id',
  'idx_prompt_packages_student_id',
  'idx_drafts_student_id',
  'student_profile_revisions_student_id_version_number_key',
  'student_profile_revisions_single_active',
  'student_profile_maintenance_changes_page',
  'idx_template_revisions_template_version',
  'idx_template_revisions_single_active',
  'idx_job_action_history_job_id_requested_at',
  'idx_generation_budget_counters_provider_model',
  'idx_user_settings_user_id',
  'idx_uploaded_files_user_id',
  'idx_students_workspace_id',
  'idx_student_activity_page',
  'idx_student_activity_entity_transaction',
  'idx_workspace_memberships_user_id',
  'idx_student_lessons_student_starts_at',
  'workspace_calendar_connections_workspace_active',
  'workspace_calendar_connections_remote_active',
  'google_oauth_attempts_browser_pending',
  'calendar_operations_dispatch',
  'idx_student_credit_events_student_active',
  'idx_student_payment_records_student_received_at',
  'student_payment_records_workspace_receipt_reference_idx',
  'idx_student_lessons_workspace_starts_at',
  'idx_student_payment_records_workspace_received_at',
  'idx_student_credit_events_workspace_active',
];

const REQUIRED_EXTENSIONS = ['uuid-ossp'];
const OPTIONAL_PG_TRGM_INDEXES = [
  'idx_recordings_source_path_trgm',
  'idx_recordings_storage_uri_trgm',
  'idx_recordings_id_trgm',
];
const REQUIRED_COLUMNS: { table: string; column: string }[] = [
  { table: 'homework_memory_handoffs', column: 'student_id' },
  { table: 'homework_memory_handoffs', column: 'retry_at' },
  { table: 'jobs', column: 'student_id' },
  { table: 'student_profile_revisions', column: 'structured_content' },
  { table: 'student_profile_revisions', column: 'student_id' },
  { table: 'students', column: 'workspace_id' },
  { table: 'students', column: 'email' },
  { table: 'student_lessons', column: 'schedule_origin_history' },
  { table: 'student_lessons', column: 'schedule_hidden_at' },
  { table: 'student_lesson_plans', column: 'retired_schedule_preferences' },
  { table: 'student_activity', column: 'actor_user_id' },
  { table: 'student_credit_events', column: 'activity_id' },
  { table: 'student_credit_events', column: 'reversal_activity_id' },
];

async function verifyTables(client: PoolClient, errors: string[]): Promise<void> {
  for (const table of REQUIRED_TABLES) {
    const result = await client.query<{ present: string | null }>(
      'SELECT to_regclass($1) AS present',
      [`public.${table}`],
    );
    if (!result.rows[0]?.present) {
      errors.push(`Missing table: ${table}`);
    }
  }
}

async function verifyConstraints(client: PoolClient, errors: string[]): Promise<void> {
  const result = await client.query<{ conname: string }>(
    `
    SELECT conname
    FROM pg_constraint
    WHERE conname = ANY($1::text[])
    `,
    [REQUIRED_CONSTRAINTS],
  );
  const existing = new Set(result.rows.map((row) => row.conname));
  for (const constraint of REQUIRED_CONSTRAINTS) {
    if (!existing.has(constraint)) {
      errors.push(`Missing constraint: ${constraint}`);
    }
  }
}

async function verifyIndexes(client: PoolClient, errors: string[]): Promise<void> {
  const indexesToLookup = [...REQUIRED_INDEXES, ...OPTIONAL_PG_TRGM_INDEXES];
  const result = await client.query<{ indexname: string }>(
    `
    SELECT indexname
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = ANY($1::text[])
    `,
    [indexesToLookup],
  );
  const existing = new Set(result.rows.map((row) => row.indexname));
  for (const indexName of REQUIRED_INDEXES) {
    if (!existing.has(indexName)) {
      errors.push(`Missing index: ${indexName}`);
    }
  }

  const pgTrgmExistsResult = await client.query<{ present: boolean }>(
    `
    SELECT EXISTS (
      SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'
    ) AS present
    `,
  );
  if (pgTrgmExistsResult.rows[0]?.present) {
    for (const indexName of OPTIONAL_PG_TRGM_INDEXES) {
      if (!existing.has(indexName)) {
        errors.push(`Missing pg_trgm index: ${indexName}`);
      }
    }
  }
}

async function verifyExtensions(client: PoolClient, errors: string[]): Promise<void> {
  const result = await client.query<{ extname: string }>(
    `
    SELECT extname
    FROM pg_extension
    WHERE extname = ANY($1::text[])
    `,
    [REQUIRED_EXTENSIONS],
  );
  const existing = new Set(result.rows.map((row) => row.extname));
  for (const extension of REQUIRED_EXTENSIONS) {
    if (!existing.has(extension)) {
      errors.push(`Missing extension: ${extension}`);
    }
  }
}

async function verifyColumns(client: PoolClient, errors: string[]): Promise<void> {
  for (const requirement of REQUIRED_COLUMNS) {
    const result = await client.query<{ present: boolean }>(
      `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = $1
          AND column_name = $2
      ) AS present
      `,
      [requirement.table, requirement.column],
    );
    if (!result.rows[0]?.present) {
      errors.push(`Missing column: ${requirement.table}.${requirement.column}`);
    }
  }
}

export async function verifyMigrations(): Promise<VerificationResult> {
  const pool = createPgPool();
  const client = await pool.connect();
  const errors: string[] = [];
  try {
    await verifyTables(client, errors);
    await verifyConstraints(client, errors);
    await verifyIndexes(client, errors);
    await verifyColumns(client, errors);
    await verifyExtensions(client, errors);
  } finally {
    client.release();
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}
