import type { FastifyInstance } from 'fastify';

import {
  type LearnerNoticePreferences,
  learnerNoticePreferencesPatch,
} from '@esl-pipeline/contracts';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { detailedNoticesAvailable } from '../domain/learner-notice-content.js';
import { getEnrollment } from '../domain/portal-access.js';
import { sessionToken } from './student-account-routes.js';

export function registerStudentNoticePreferences(portal: FastifyInstance) {
  portal.route({
    method: ['GET', 'PUT'],
    url: '/account/notice-content',
    handler: async (req, reply) => {
      const patch = req.method === 'PUT' ? learnerNoticePreferencesPatch.safeParse(req.body) : null;
      if (patch && !patch.success) return reply.code(400).send();
      const detailsAvailable = detailedNoticesAvailable();
      const changes = patch?.data;
      const preferences = await calendarTransaction(async (db) => {
        const enrollment = await getEnrollment(db, sessionToken(req));
        if (!enrollment) return null;
        if (
          changes?.detailed &&
          (!detailsAvailable || !(enrollment.verified || enrollment.telegram_messages))
        )
          return false;
        const result = changes
          ? await db.query<Omit<LearnerNoticePreferences, 'detailsAvailable'>>(
              `UPDATE student_portal_enrollments
               SET notice_language=coalesce($2,notice_language),
                 notice_time_zone=CASE WHEN $3 THEN $4 ELSE notice_time_zone END,
                 detailed_notice_grant=CASE $5::boolean
                   WHEN true THEN coalesce(detailed_notice_grant,gen_random_uuid())
                   WHEN false THEN NULL ELSE detailed_notice_grant END
               WHERE id=$1
               RETURNING notice_language AS language,notice_time_zone AS "timeZone",
                 detailed_notice_grant IS NOT NULL AS detailed`,
              [
                enrollment.id,
                changes.language,
                changes.timeZone !== undefined,
                changes.timeZone,
                changes.detailed,
              ],
            )
          : await db.query<Omit<LearnerNoticePreferences, 'detailsAvailable'>>(
              `SELECT notice_language AS language,notice_time_zone AS "timeZone",
                 detailed_notice_grant IS NOT NULL AS detailed
               FROM student_portal_enrollments WHERE id=$1`,
              [enrollment.id],
            );
        return { ...result.rows[0]!, detailsAvailable };
      });
      return preferences
        ? reply.send(preferences)
        : reply.code(preferences === false ? 409 : 401).send();
    },
  });
}
