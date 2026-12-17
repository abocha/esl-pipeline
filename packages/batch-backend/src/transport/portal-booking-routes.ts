import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { bookingSchema, bookingView, submitBooking } from '../application/portal-booking.js';
import { CalendarError } from '../domain/calendar-repository.js';
import { sessionToken } from './student-account-routes.js';

export function registerPortalBooking(portal: FastifyInstance) {
  if (process.env.STUDENT_BOOKING_ENABLED !== 'true') return;
  portal.route({
    method: ['GET', 'POST'],
    url: '/booking',
    handler: async (req, reply) => {
      const token = sessionToken(req);
      if (!token) return reply.code(401).send();
      try {
        if (req.method === 'GET') {
          const query = z.object({ move: z.uuid().optional() }).strict().parse(req.query);
          return reply.send(await bookingView(token, query.move));
        }
        return reply.code(202).send(await submitBooking(token, bookingSchema.parse(req.body)));
      } catch (error) {
        if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid_request' });
        if (error instanceof CalendarError)
          return reply.code(error.status).send({ error: error.code });
        return reply.code(503).send({ error: 'calendar_unavailable' });
      }
    },
  });
}
