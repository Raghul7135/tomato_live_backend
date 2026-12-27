import type { FastifyReply, FastifyRequest } from 'fastify';
import { verifyToken } from '../auth.js';
import { formatErrorResponse } from '../errors.js';

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number = 200,
    private readonly refillPerSecond: number = 100
  ) {}

  consume(key: string): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: now };
      this.buckets.set(key, bucket);
    }

    const elapsedSec = (now - bucket.lastRefillMs) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSecond);
    bucket.lastRefillMs = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterSec: 0 };
    }

    const retryAfterSec = Math.ceil((1 - bucket.tokens) / this.refillPerSecond);
    return { allowed: false, remaining: 0, retryAfterSec };
  }
}

export function createRateLimitHook(limiter: RateLimiter) {
  return async function rateLimitHook(request: FastifyRequest, reply: FastifyReply) {
    // Skip rate limit for health/docs/eval
    if (
      request.url.startsWith('/health') ||
      request.url.startsWith('/docs') ||
      request.url.startsWith('/api/eval')
    ) {
      return;
    }

    let key = request.user?.sub;
    if (!key) {
      const auth = request.headers.authorization;
      if (auth && auth.startsWith('Bearer ')) {
        try {
          key = verifyToken(auth.slice(7).trim()).sub;
        } catch {
          // Fall back to IP for invalid/missing tokens
        }
      }
    }
    key = key || request.ip || 'anonymous';
    const result = limiter.consume(key);
    reply.header('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      reply.header('Retry-After', String(result.retryAfterSec));
      return reply
        .status(429)
        .send(
          formatErrorResponse(
            'RATE_LIMIT_EXCEEDED',
            'Too many requests; please retry shortly',
            { retry_after_seconds: result.retryAfterSec },
            request.id
          )
        );
    }
  };
}
