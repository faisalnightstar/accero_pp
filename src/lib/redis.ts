/**
 * Upstash Redis & Rate Limit Client
 *
 * Serverless HTTP/REST Redis client backed by @upstash/redis and @upstash/ratelimit.
 * Follows Upstash `upstash-redis-js`, `upstash-ratelimit-js`, and `redis-best-practices`
 * guidelines:
 * - Lazy module-level singleton reuse across warm serverless invocations (no TCP pooling needed).
 * - Build-safe: avoids warnings or UrlError during `next build` when env vars are unset.
 * - Per-request AbortSignal timeout (5s) and built-in exponential-backoff retries.
 */

import { Redis, errors } from '@upstash/redis';
import { Ratelimit } from '@upstash/ratelimit';

type ClientSlot = 'readwrite' | 'readonly';

const clientCache: Record<ClientSlot, { client: Redis; key: string } | null> = {
  readwrite: null,
  readonly: null,
};

// Shared module-level ephemeral cache for @upstash/ratelimit across warm invocations
const ratelimitEphemeralCache = new Map<string, number>();
const ratelimitInstances = new Map<string, Ratelimit>();

function resolveRestUrl(): string {
  return (
    process.env.VERCEL_UPTASH_KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ''
  ).trim();
}

function resolveWriteToken(): string {
  return (
    process.env.VERCEL_UPTASH_KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    ''
  ).trim();
}

function resolveReadOnlyToken(): string {
  return (
    process.env.VERCEL_UPTASH_KV_REST_API_READ_ONLY_TOKEN ||
    process.env.KV_REST_API_READ_ONLY_TOKEN ||
    resolveWriteToken()
  ).trim();
}

function readRedisEnv(readOnly = false): { url: string; token: string } | null {
  const url = resolveRestUrl();
  const token = readOnly ? resolveReadOnlyToken() : resolveWriteToken();

  if (!url || !token) {
    return null;
  }

  return { url, token };
}

function getOrCreateRedisClient(slot: ClientSlot): Redis | null {
  const creds = readRedisEnv(slot === 'readonly');
  if (!creds) {
    return null;
  }

  const credentialKey = `${creds.url}|${creds.token}`;
  const cached = clientCache[slot];
  if (cached && cached.key === credentialKey) {
    return cached.client;
  }

  if (slot === 'readwrite') {
    // Clear cached rate limiters if read-write Redis credentials changed
    ratelimitInstances.clear();
    ratelimitEphemeralCache.clear();
  }

  const client = new Redis({
    url: creds.url,
    token: creds.token,
    signal: () => AbortSignal.timeout(5000),
  });
  clientCache[slot] = { client, key: credentialKey };

  return client;
}

/**
 * Checks whether Upstash Redis REST credentials are configured in the server environment.
 */
export function isRedisConfigured(): boolean {
  return readRedisEnv(false) !== null;
}

/**
 * Returns the direct Redis/KV connection URL (`rediss://...` or `redis://...`) when configured
 * via Vercel Upstash integration keys (`VERCEL_UPTASH_REDIS_URL` / `VERCEL_UPTASH_KV_URL`).
 */
export function getRedisConnectionUrl(): string | null {
  const url = (
    process.env.VERCEL_UPTASH_REDIS_URL ||
    process.env.VERCEL_UPTASH_KV_URL ||
    process.env.REDIS_URL ||
    process.env.KV_URL ||
    ''
  ).trim();
  return url || null;
}

/**
 * Returns the shared singleton Upstash Redis client (read-write), or `null` if env vars are not set.
 * Prioritizes `VERCEL_UPTASH_KV_REST_API_URL` and `VERCEL_UPTASH_KV_REST_API_TOKEN`.
 * Throws `UrlError` synchronously if the configured REST URL is non-empty but malformed.
 */
export function getRedis(): Redis | null {
  return getOrCreateRedisClient('readwrite');
}

/**
 * Returns the shared singleton read-only Upstash Redis client using
 * `VERCEL_UPTASH_KV_REST_API_READ_ONLY_TOKEN` (falling back to the read-write token).
 */
export function getReadOnlyRedis(): Redis | null {
  return getOrCreateRedisClient('readonly');
}

/**
 * Returns the active Upstash Redis client or throws an explicit configuration error.
 */
export function requireRedis(): Redis {
  const client = getRedis();
  if (!client) {
    throw new Error(
      'Upstash Redis is not configured. Set VERCEL_UPTASH_KV_REST_API_URL and VERCEL_UPTASH_KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN) in .env.'
    );
  }
  return client;
}

/**
 * Returns a cached @upstash/ratelimit sliding-window limiter for the given profile,
 * or `null` if Upstash Redis is not configured.
 */
export function getRateLimiter(
  profileKey: string,
  maxRequests: number,
  windowSeconds: number
): Ratelimit | null {
  const client = getRedis();
  if (!client) {
    return null;
  }

  const cacheKey = `${profileKey}:${maxRequests}:${windowSeconds}`;
  const existing = ratelimitInstances.get(cacheKey);
  if (existing) {
    return existing;
  }

  const limiter = new Ratelimit({
    redis: client,
    limiter: Ratelimit.slidingWindow(maxRequests, `${windowSeconds} s`),
    prefix: `printportal:ratelimit:${profileKey}`,
    ephemeralCache: ratelimitEphemeralCache,
    timeout: 2500,
  });

  ratelimitInstances.set(cacheKey, limiter);
  return limiter;
}

/**
 * Resets cached Redis and Ratelimit instances (for unit tests).
 */
export function resetRedisClientForTesting(): void {
  clientCache.readwrite = null;
  clientCache.readonly = null;
  ratelimitInstances.clear();
  ratelimitEphemeralCache.clear();
}

/**
 * Eager export when credentials exist at startup; `null` when unconfigured (build-safe).
 * Prefer `getRedis()` in server code that may run after dynamic env injection.
 */
export const redis: Redis | null = getRedis();

export { Redis, Ratelimit, errors };
