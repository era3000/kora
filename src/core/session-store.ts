/**
 * Session and rate-limit store abstraction.
 *
 * - Local mode: in-memory Maps (current behavior, for mono-user)
 * - Redis mode: Redis SETEX/INCR/EXPIRE (for multi-user, shared across processes)
 */

import { logger } from './logger.js';

const SCOPE = 'session-store';

export interface SessionData {
  [key: string]: unknown;
}

export interface SessionStore {
  get(key: string): Promise<SessionData | null>;
  set(key: string, data: SessionData, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
  close(): Promise<void>;
}

export interface RateLimitStore {
  /** Increment counter and return current count. Sets TTL on first call. */
  increment(key: string, windowMs: number): Promise<number>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// In-memory implementations (mono-user)
// ---------------------------------------------------------------------------

export class LocalSessionStore implements SessionStore {
  private store = new Map<string, { data: SessionData; expiresAt: number }>();
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.cleanupTimer = setInterval(() => this.cleanup(), 60_000);
    logger.debug(SCOPE, 'Local session store initialized');
  }

  async get(key: string): Promise<SessionData | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.data;
  }

  async set(key: string, data: SessionData, ttlMs: number): Promise<void> {
    this.store.set(key, { data, expiresAt: Date.now() + ttlMs });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupTimer);
    this.store.clear();
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now > entry.expiresAt) this.store.delete(key);
    }
  }
}

export class LocalRateLimitStore implements RateLimitStore {
  private counters = new Map<string, { count: number; expiresAt: number }>();
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.cleanupTimer = setInterval(() => this.cleanup(), 30_000);
  }

  async increment(key: string, windowMs: number): Promise<number> {
    const now = Date.now();
    const entry = this.counters.get(key);
    if (entry && now < entry.expiresAt) {
      entry.count++;
      return entry.count;
    }
    this.counters.set(key, { count: 1, expiresAt: now + windowMs });
    return 1;
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupTimer);
    this.counters.clear();
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.counters) {
      if (now > entry.expiresAt) this.counters.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Redis implementations (multi-user)
// ---------------------------------------------------------------------------

export class RedisSessionStore implements SessionStore {
  private redis: import('ioredis').default;
  private prefix: string;

  constructor(redis: import('ioredis').default, prefix = 'sess:') {
    this.redis = redis;
    this.prefix = prefix;
    logger.info(SCOPE, `Redis session store initialized (prefix=${prefix})`);
  }

  async get(key: string): Promise<SessionData | null> {
    const raw = await this.redis.get(this.prefix + key);
    if (!raw) return null;
    try { return JSON.parse(raw) as SessionData; } catch { return null; }
  }

  async set(key: string, data: SessionData, ttlMs: number): Promise<void> {
    const ttlSec = Math.ceil(ttlMs / 1000);
    await this.redis.setex(this.prefix + key, ttlSec, JSON.stringify(data));
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(this.prefix + key);
  }

  async close(): Promise<void> {
    /* redis client is shared, closed externally */
  }
}

export class RedisRateLimitStore implements RateLimitStore {
  private redis: import('ioredis').default;
  private prefix: string;

  constructor(redis: import('ioredis').default, prefix = 'rl:') {
    this.redis = redis;
    this.prefix = prefix;
  }

  async increment(key: string, windowMs: number): Promise<number> {
    const rKey = this.prefix + key;
    const count = await this.redis.incr(rKey);
    if (count === 1) {
      await this.redis.pexpire(rKey, windowMs);
    }
    return count;
  }

  async close(): Promise<void> {
    /* redis client is shared, closed externally */
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface StoreOptions {
  redisUrl?: string;
}

export async function createStores(opts: StoreOptions = {}): Promise<{
  sessions: SessionStore;
  rateLimits: RateLimitStore;
  close: () => Promise<void>;
}> {
  if (opts.redisUrl) {
    const ioredis = await import('ioredis');
    const Redis = ioredis.default ?? ioredis;
    const redis = new (Redis as any)(opts.redisUrl);
    const sessions = new RedisSessionStore(redis);
    const rateLimits = new RedisRateLimitStore(redis);
    return {
      sessions,
      rateLimits,
      close: async () => { redis.disconnect(); },
    };
  }

  const sessions = new LocalSessionStore();
  const rateLimits = new LocalRateLimitStore();
  return {
    sessions,
    rateLimits,
    close: async () => { await sessions.close(); await rateLimits.close(); },
  };
}
