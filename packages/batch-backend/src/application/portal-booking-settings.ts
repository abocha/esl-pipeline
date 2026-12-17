import type { PoolClient } from 'pg';
import { z } from 'zod';

import { CalendarError, calendarTransaction } from '../domain/calendar-repository.js';
import { assertWorkspaceCalendarRole } from '../domain/google-connection-repository.js';
import { readWorkspaceTimezone } from '../domain/workspace-timezone.js';
import { listGoogleBusyCalendars } from './google-calendar-connection.js';
import { defaultRules, type Rules, ruleSchema } from './portal-availability.js';

const ids = z
  .array(z.string().min(1).max(1024))
  .max(8)
  .refine((values) => new Set(values).size === values.length);
export const portalPolicyChange = z
  .object({
    version: z.uuid().nullable(),
    rules: ruleSchema,
    conflictIds: ids,
    connectionId: z.uuid().nullable(),
  })
  .strict();

type PolicyRow = {
  rules: Rules;
  version: string;
  conflict_calendar_ids: string[];
  conflict_connection_id: string | null;
};
type Connection = { id: string; generation: number; calendar_id: string };

async function readState(db: PoolClient, workspace: string, user: string, locking = false) {
  await assertWorkspaceCalendarRole(db, workspace, user, true);
  const policy = (
    await db.query<PolicyRow>(
      `SELECT rules, version, conflict_calendar_ids, conflict_connection_id FROM portal_booking_rules
      WHERE workspace_id=$1 ${locking ? 'FOR UPDATE' : ''}`,
      [workspace],
    )
  ).rows[0];
  const connection = (
    await db.query<Connection>(
      `SELECT id,generation,calendar_id FROM workspace_calendar_connections
      WHERE workspace_id=$1 AND status='connected' ${locking ? 'FOR SHARE' : ''}`,
      [workspace],
    )
  ).rows[0];
  return { policy, connection };
}

function enabled() {
  if (
    process.env.STUDENT_BOOKING_ENABLED !== 'true' ||
    process.env.STUDENT_PORTAL_ENABLED !== 'true'
  )
    throw new CalendarError('not_available', 404);
}

function sameConnection(a?: Connection, b?: Connection) {
  return a?.id === b?.id && a?.generation === b?.generation;
}

export async function readPortalPolicy(workspace: string, user: string) {
  enabled();
  return calendarTransaction(async (db) => {
    const { policy, connection } = await readState(db, workspace, user);
    return {
      rules: policy?.rules ?? defaultRules,
      version: policy?.version ?? null,
      conflictIds: policy?.conflict_calendar_ids ?? [],
      conflictSelectionNeedsReview: Boolean(
        policy?.conflict_connection_id && policy.conflict_connection_id !== connection?.id,
      ),
      connectionId: connection?.id ?? null,
      timezone: await readWorkspaceTimezone(db, workspace),
    };
  });
}

export async function portalConflictChoices(
  workspace: string,
  user: string,
  list = listGoogleBusyCalendars,
) {
  enabled();
  const { connection } = await calendarTransaction((db) => readState(db, workspace, user));
  if (!connection) throw new CalendarError('calendar_unavailable', 409);
  const calendars = await list(connection.id, connection.generation);
  const current = await calendarTransaction((db) => readState(db, workspace, user));
  if (!sameConnection(connection, current.connection)) throw new CalendarError('settings_changed');
  return { calendars: calendars.filter((c) => c.id !== connection.calendar_id) };
}

export async function savePortalPolicy(
  workspace: string,
  user: string,
  change: z.infer<typeof portalPolicyChange>,
  list = listGoogleBusyCalendars,
) {
  enabled();
  const initial = await calendarTransaction((db) => readState(db, workspace, user));
  const { policy, connection } = initial;
  const version = policy?.version ?? null;
  if (change.version !== version || change.connectionId !== (connection?.id ?? null))
    throw new CalendarError('settings_changed');
  const next = [...change.conflictIds].sort();
  const prior = policy?.conflict_calendar_ids ?? [];
  const kept = sameIds(prior, next) && policy?.conflict_connection_id === connection?.id;
  if (next.length && !kept) {
    if (!connection) throw new CalendarError('calendar_unavailable', 409);
    const options = await list(connection.id, connection.generation);
    const readable = new Set(
      options.filter((c) => c.id !== connection.calendar_id).map((c) => c.id),
    );
    if (next.some((id) => !readable.has(id)))
      throw new CalendarError('conflict_calendar_unavailable', 409);
  }
  await calendarTransaction(async (db) => {
    const current = await readState(db, workspace, user, true);
    if (
      (current.policy?.version ?? null) !== version ||
      !sameConnection(current.connection, connection)
    )
      throw new CalendarError('settings_changed');
    const result = await db.query(
      `INSERT INTO portal_booking_rules(workspace_id,rules,approved_by,conflict_calendar_ids,conflict_connection_id)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(workspace_id) DO UPDATE SET rules=excluded.rules,approved_by=excluded.approved_by,
        conflict_calendar_ids=excluded.conflict_calendar_ids,conflict_connection_id=excluded.conflict_connection_id,
        version=gen_random_uuid() WHERE portal_booking_rules.version=$6`,
      [workspace, change.rules, user, next, next.length ? connection!.id : null, version],
    );
    if (!result.rowCount) throw new CalendarError('settings_changed');
  });
  return readPortalPolicy(workspace, user);
}
function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((id) => b.includes(id));
}
