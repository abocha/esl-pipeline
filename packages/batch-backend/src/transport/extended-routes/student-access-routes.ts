import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { defaultRules, ruleSchema } from '../../application/portal-availability.js';
import { calendarTransaction } from '../../domain/calendar-repository.js';
import {
  assertWorkspaceCalendarRole,
  CalendarConnectionError,
} from '../../domain/google-connection-repository.js';
import { enrollmentChange, manageEnrollment, rollout } from '../../domain/portal-access.js';
import { readWorkspaceTimezone } from '../../domain/workspace-timezone.js';
import { getAuthenticatedUser } from '../auth-middleware.js';
import type { AsyncPreHandler } from './context.js';

export function registerStudentAccess(
  app: FastifyInstance,
  guards: AsyncPreHandler[],
  workspaceFor: (request: FastifyRequest) => Promise<string>,
) {
  if (process.env.STUDENT_PORTAL_ENABLED !== 'true') return;
  const pilot = rollout();
  if (process.env.STUDENT_BOOKING_ENABLED === 'true') {
    const edit = z.union([
      z.object({ version: z.uuid().nullable(), rules: ruleSchema }).strict(),
      z.object({ handled: z.uuid() }).strict(),
    ]);
    app.route<{ Params: { id: string } }>({
      method: ['GET', 'POST'],
      url: '/students/:id/portal-booking',
      preHandler: guards,
      handler: async (req, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        const user = getAuthenticatedUser(req);
        if (!user || (pilot && req.params.id !== pilot.student)) return reply.code(404).send();
        const change = req.method === 'POST' ? edit.safeParse(req.body) : null;
        if (change && !change.success) return reply.code(400).send();
        const workspace = await workspaceFor(req);
        try {
          const result = await calendarTransaction(async (db) => {
            await assertWorkspaceCalendarRole(db, workspace, user.id, true);
            if (change) {
              const input = change.data;
              if ('handled' in input) {
                const updated = await db.query(
                  `UPDATE portal_booking_requests r SET resolved_at=now()
        FROM student_portal_enrollments e WHERE r.enrollment_id=e.id AND e.workspace_id=$1 AND e.student_id=$2
         AND r.id=$3 AND r.operation_id IS NULL AND r.resolved_at IS NULL`,
                  [workspace, req.params.id, input.handled],
                );
                if (!updated.rowCount) return null;
              } else {
                const saved = input.version
                  ? await db.query(
                      `UPDATE portal_booking_rules SET rules=$2,approved_by=$3,version=gen_random_uuid()
        WHERE workspace_id=$1 AND version=$4`,
                      [workspace, input.rules, user.id, input.version],
                    )
                  : await db.query(
                      `INSERT INTO portal_booking_rules(workspace_id,rules,approved_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
                      [workspace, input.rules, user.id],
                    );
                if (!saved.rowCount) return null;
              }
            }
            const policy = (
              await db.query(
                'SELECT rules,version FROM portal_booking_rules WHERE workspace_id=$1',
                [workspace],
              )
            ).rows[0];
            const reviews = (
              await db.query(
                `SELECT r.id,r.action,r.original_start AS "originalStart",r.starts_at AS "startsAt"
      FROM portal_booking_requests r JOIN student_portal_enrollments e ON r.enrollment_id=e.id
      WHERE e.workspace_id=$1 AND e.student_id=$2 AND r.operation_id IS NULL AND r.resolved_at IS NULL
      ORDER BY r.created_at`,
                [workspace, req.params.id],
              )
            ).rows;
            return {
              rules: policy?.rules ?? defaultRules,
              version: policy?.version ?? null,
              timezone: await readWorkspaceTimezone(db, workspace),
              reviews,
            };
          });
          return result ? reply.send(result) : reply.code(409).send();
        } catch (error) {
          return reply.code(error instanceof CalendarConnectionError ? 403 : 500).send();
        }
      },
    });
  }
  app.route<{ Params: { id: string } }>({
    method: ['GET', 'POST'],
    url: '/students/:id/portal-access',
    preHandler: guards,
    handler: async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const user = getAuthenticatedUser(req);
      if (!user || (pilot && req.params.id !== pilot.student)) return reply.code(404).send();
      const change = req.method === 'POST' ? enrollmentChange.safeParse(req.body) : null;
      if (change && !change.success) return reply.code(400).send();
      const workspace = await workspaceFor(req);
      try {
        const result = await calendarTransaction(async (db) => {
          await assertWorkspaceCalendarRole(db, workspace, user.id, true);
          if (change && !(await manageEnrollment(db, req.params.id, workspace, change.data)))
            return null;
          return manageEnrollment(db, req.params.id, workspace);
        });
        return result ? reply.send(result) : reply.code(409).send({ error: 'access_not_changed' });
      } catch (error) {
        return reply
          .code(error instanceof CalendarConnectionError ? 403 : 500)
          .send({ error: 'access_unavailable' });
      }
    },
  });
}
