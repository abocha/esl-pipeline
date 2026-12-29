import { isIP } from 'node:net';
import type { preHandlerHookHandler } from 'fastify';

import { portalTokenHash } from '../domain/student-portal-store.js';
import { createRedisClient } from '../infrastructure/redis.js';
import { RedisRateLimiter } from './rate-limit-middleware.js';

export function portalBucket(path: string, method = 'GET') {
  // The portal repeats this read every three seconds while a learner opens the bot. It needs a
  // valid session and changes nothing; issuing and confirming a link remain sign-in actions.
  if (method === 'GET' && path.endsWith('/auth/telegram/pairing')) return 'pairing';
  if (path.includes('/auth/email/')) return 'code';
  if (path.includes('/auth/')) return 'login';
  if (path.includes('/booking')) return 'booking';
  return 'read';
}
// Caddy overwrites X-ESL-Peer. Do not use client-supplied forwarding chains.
export function portalLimits(): preHandlerHookHandler {
  const redis = createRedisClient();
  const limit = (scope: string, maxRequests: number, burstLimit: number) =>
    new RedisRateLimiter(redis, {
      keyPrefix: 'rate_limit:learner:' + scope,
      windowSize: 60000,
      burstWindow: 5000,
      maxRequests,
      burstLimit,
    });
  const buckets = {
    code: limit('code', 12, 5),
    login: limit('login', 30, 10),
    read: limit('read', 240, 80),
    pairing: limit('pairing', 240, 80),
    booking: limit('booking', 24, 8),
  };
  return async (request, reply) => {
    const header = request.headers['x-esl-peer'];
    const peer = typeof header === 'string' && isIP(header) ? header : request.ip;
    if (redis.status !== 'ready') return reply.code(503).send({ error: 'temporarily_unavailable' });
    const bucket = portalBucket(request.routeOptions.url ?? '', request.method);
    const result = await buckets[bucket].checkRateLimit(portalTokenHash(peer));
    // The limiter reports milliseconds; the header is in whole seconds.
    if (!result.allowed)
      return reply
        .header('Retry-After', Math.ceil((result.retryAfter ?? 60000) / 1000))
        .code(429)
        .send({ error: 'rate_limited' });
  };
}
