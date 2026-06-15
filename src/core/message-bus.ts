/**
 * Message bus abstraction.
 *
 * - In mono-user mode: uses in-process EventEmitter (zero dependencies).
 * - In multi-user mode: uses Redis pub/sub + list-based job queue.
 *
 * The bus supports two patterns:
 *   1. Pub/Sub — for real-time event broadcasting (e.g. WebSocket updates)
 *   2. Job Queue — for durable, exactly-once processing (e.g. agent events)
 */

import { EventEmitter } from 'node:events';
import { v4 as uuidv4 } from 'uuid';
import { logger } from './logger.js';

const SCOPE = 'message-bus';

function scopedSessionKey(workspaceId: string, sessionKey: string): string {
  return `${workspaceId}:${sessionKey}`;
}

function redisSessionLockKey(workspaceId: string, sessionKey: string): string {
  return `kora:session:lock:${workspaceId}:${encodeURIComponent(sessionKey)}`;
}

function redisSessionPendingKey(workspaceId: string, sessionKey: string): string {
  return `kora:session:pending:${workspaceId}:${encodeURIComponent(sessionKey)}`;
}

export interface QueuedEvent {
  id: string;
  workspaceId: string;
  payload: unknown;
  replyChannel: string;
  createdAt: string;
}

export interface MessageBus {
  publish(channel: string, data: unknown): Promise<void>;
  subscribe(channel: string, handler: (data: unknown) => void): Promise<void>;
  unsubscribe(channel: string): Promise<void>;

  enqueue(queue: string, event: QueuedEvent): Promise<void>;
  dequeue(queue: string, timeoutSec?: number): Promise<QueuedEvent | null>;

  acquireSessionLock(workspaceId: string, sessionKey: string, ttlSec?: number): Promise<boolean>;
  releaseSessionLock(workspaceId: string, sessionKey: string): Promise<void>;
  isSessionLocked(workspaceId: string, sessionKey: string): Promise<boolean>;
  extendSessionLock(workspaceId: string, sessionKey: string, ttlSec?: number): Promise<void>;
  pushPendingMessage(workspaceId: string, sessionKey: string, content: string): Promise<void>;
  drainPendingMessages(workspaceId: string, sessionKey: string): Promise<string[]>;
  getSessionVersion(chatKey: string): Promise<number>;
  incrementSessionVersion(chatKey: string): Promise<number>;
  getOrCreateSessionId(chatKey: string, version: number): Promise<string>;
  setMainSessionKey(workspaceId: string, historyKey: string): Promise<void>;
  getMainSessionKey(workspaceId: string): Promise<string | null>;

  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// In-process implementation (mono-user)
// ---------------------------------------------------------------------------

export class LocalMessageBus implements MessageBus {
  private emitter = new EventEmitter();
  private queues = new Map<string, QueuedEvent[]>();
  private waiters = new Map<string, Array<(event: QueuedEvent) => void>>();
  private sessionLocks = new Set<string>();
  private sessionPending = new Map<string, string[]>();

  constructor() {
    this.emitter.setMaxListeners(100);
    logger.info(SCOPE, 'Local (in-process) message bus initialized');
  }

  async publish(channel: string, data: unknown): Promise<void> {
    this.emitter.emit(channel, data);
  }

  async subscribe(channel: string, handler: (data: unknown) => void): Promise<void> {
    this.emitter.on(channel, handler);
  }

  async unsubscribe(channel: string): Promise<void> {
    this.emitter.removeAllListeners(channel);
  }

  async enqueue(queue: string, event: QueuedEvent): Promise<void> {
    const waiters = this.waiters.get(queue);
    if (waiters && waiters.length > 0) {
      const waiter = waiters.shift()!;
      waiter(event);
      return;
    }
    let q = this.queues.get(queue);
    if (!q) { q = []; this.queues.set(queue, q); }
    q.push(event);
  }

  async dequeue(queue: string, timeoutSec = 5): Promise<QueuedEvent | null> {
    const q = this.queues.get(queue);
    if (q && q.length > 0) return q.shift()!;
    return new Promise<QueuedEvent | null>((resolve) => {
      let waiters = this.waiters.get(queue);
      if (!waiters) { waiters = []; this.waiters.set(queue, waiters); }
      const timer = setTimeout(() => {
        const idx = waiters!.indexOf(waiterFn);
        if (idx >= 0) waiters!.splice(idx, 1);
        resolve(null);
      }, timeoutSec * 1000);
      const waiterFn = (event: QueuedEvent) => {
        clearTimeout(timer);
        resolve(event);
      };
      waiters.push(waiterFn);
    });
  }

  async acquireSessionLock(workspaceId: string, sessionKey: string): Promise<boolean> {
    const key = scopedSessionKey(workspaceId, sessionKey);
    if (this.sessionLocks.has(key)) return false;
    this.sessionLocks.add(key);
    return true;
  }

  async releaseSessionLock(workspaceId: string, sessionKey: string): Promise<void> {
    this.sessionLocks.delete(scopedSessionKey(workspaceId, sessionKey));
  }

  async isSessionLocked(workspaceId: string, sessionKey: string): Promise<boolean> {
    return this.sessionLocks.has(scopedSessionKey(workspaceId, sessionKey));
  }

  async extendSessionLock(_workspaceId: string, _sessionKey: string): Promise<void> {
    // In-process locks have no TTL.
  }

  private sessionVersions = new Map<string, number>();
  private sessionIdMap = new Map<string, string>();
  async getSessionVersion(chatKey: string): Promise<number> {
    return this.sessionVersions.get(chatKey) ?? 0;
  }
  async incrementSessionVersion(chatKey: string): Promise<number> {
    const v = (this.sessionVersions.get(chatKey) ?? 0) + 1;
    this.sessionVersions.set(chatKey, v);
    return v;
  }
  async getOrCreateSessionId(chatKey: string, version: number): Promise<string> {
    const cacheKey = `${chatKey}:v${version}`;
    const existing = this.sessionIdMap.get(cacheKey);
    if (existing) return existing;
    const id = uuidv4();
    this.sessionIdMap.set(cacheKey, id);
    return id;
  }

  async pushPendingMessage(workspaceId: string, sessionKey: string, content: string): Promise<void> {
    const key = scopedSessionKey(workspaceId, sessionKey);
    let list = this.sessionPending.get(key);
    if (!list) { list = []; this.sessionPending.set(key, list); }
    list.push(content);
  }

  async drainPendingMessages(workspaceId: string, sessionKey: string): Promise<string[]> {
    const key = scopedSessionKey(workspaceId, sessionKey);
    const list = this.sessionPending.get(key) || [];
    this.sessionPending.delete(key);
    return list;
  }

  private mainSessionKeys = new Map<string, string>();

  async setMainSessionKey(workspaceId: string, historyKey: string): Promise<void> {
    this.mainSessionKeys.set(workspaceId, historyKey);
  }

  async getMainSessionKey(workspaceId: string): Promise<string | null> {
    return this.mainSessionKeys.get(workspaceId) ?? null;
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
    this.queues.clear();
    for (const [, waiters] of this.waiters) {
      for (const w of waiters) w({ id: '', workspaceId: '', payload: null, replyChannel: '', createdAt: '' });
    }
    this.waiters.clear();
  }
}

// ---------------------------------------------------------------------------
// Redis implementation (multi-user)
// ---------------------------------------------------------------------------

export class RedisMessageBus implements MessageBus {
  private pub: import('ioredis').default;
  private sub: import('ioredis').default;
  private client: import('ioredis').default;
  private handlers = new Map<string, (data: unknown) => void>();
  private closed = false;

  constructor(redisUrl: string) {
    const Redis = (globalThis as any).__ioredis_default;
    if (!Redis) throw new Error('ioredis not loaded — call RedisMessageBus.create()');
    this.pub = new Redis(redisUrl);
    this.sub = new Redis(redisUrl);
    this.client = new Redis(redisUrl);

    this.sub.on('message', (channel: string, message: string) => {
      const handler = this.handlers.get(channel);
      if (handler) {
        try { handler(JSON.parse(message)); } catch { /* ignore parse errors */ }
      }
    });

    logger.info(SCOPE, 'Redis message bus initialized');
  }

  static async create(redisUrl: string): Promise<RedisMessageBus> {
    const Redis = (await import('ioredis')).default;
    (globalThis as any).__ioredis_default = Redis;
    return new RedisMessageBus(redisUrl);
  }

  async publish(channel: string, data: unknown): Promise<void> {
    await this.pub.publish(channel, JSON.stringify(data));
  }

  async subscribe(channel: string, handler: (data: unknown) => void): Promise<void> {
    this.handlers.set(channel, handler);
    await this.sub.subscribe(channel);
  }

  async unsubscribe(channel: string): Promise<void> {
    this.handlers.delete(channel);
    await this.sub.unsubscribe(channel);
  }

  async enqueue(queue: string, event: QueuedEvent): Promise<void> {
    await this.client.lpush(queue, JSON.stringify(event));
  }

  async dequeue(queue: string, timeoutSec = 5): Promise<QueuedEvent | null> {
    const result = await this.client.brpop(queue, timeoutSec);
    if (!result) return null;
    try {
      return JSON.parse(result[1]) as QueuedEvent;
    } catch {
      return null;
    }
  }

  async acquireSessionLock(workspaceId: string, sessionKey: string, ttlSec = 120): Promise<boolean> {
    const key = redisSessionLockKey(workspaceId, sessionKey);
    const result = await this.client.set(key, '1', 'EX', ttlSec, 'NX');
    return result === 'OK';
  }

  async releaseSessionLock(workspaceId: string, sessionKey: string): Promise<void> {
    const key = redisSessionLockKey(workspaceId, sessionKey);
    await this.client.del(key);
  }

  async isSessionLocked(workspaceId: string, sessionKey: string): Promise<boolean> {
    const key = redisSessionLockKey(workspaceId, sessionKey);
    const result = await this.client.get(key);
    return result !== null;
  }

  async extendSessionLock(workspaceId: string, sessionKey: string, ttlSec = 120): Promise<void> {
    const key = redisSessionLockKey(workspaceId, sessionKey);
    await this.client.expire(key, ttlSec);
  }

  async getSessionVersion(chatKey: string): Promise<number> {
    const key = `kora:session:ver:${chatKey}`;
    const val = await this.client.get(key);
    return val ? parseInt(val, 10) : 0;
  }

  async incrementSessionVersion(chatKey: string): Promise<number> {
    const key = `kora:session:ver:${chatKey}`;
    return await this.client.incr(key);
  }

  async getOrCreateSessionId(chatKey: string, version: number): Promise<string> {
    const redisKey = `kora:session:id:${chatKey}:v${version}`;
    const existing = await this.client.get(redisKey);
    if (existing) return existing;
    const id = uuidv4();
    await this.client.set(redisKey, id, 'EX', 30 * 24 * 3600);
    return id;
  }

  async pushPendingMessage(workspaceId: string, sessionKey: string, content: string): Promise<void> {
    const key = redisSessionPendingKey(workspaceId, sessionKey);
    await this.client.rpush(key, content);
    await this.client.expire(key, 600);
  }

  async drainPendingMessages(workspaceId: string, sessionKey: string): Promise<string[]> {
    const key = redisSessionPendingKey(workspaceId, sessionKey);
    const len = await this.client.llen(key);
    if (len === 0) return [];
    const messages: string[] = [];
    for (let i = 0; i < len; i++) {
      const msg = await this.client.lpop(key);
      if (msg) messages.push(msg);
    }
    return messages;
  }

  async setMainSessionKey(workspaceId: string, historyKey: string): Promise<void> {
    const key = `kora:main-session:${workspaceId}`;
    await this.client.set(key, historyKey, 'EX', 90 * 24 * 3600);
  }

  async getMainSessionKey(workspaceId: string): Promise<string | null> {
    const key = `kora:main-session:${workspaceId}`;
    return await this.client.get(key);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sub.disconnect();
    this.pub.disconnect();
    this.client.disconnect();
    logger.info(SCOPE, 'Redis message bus closed');
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createQueuedEvent(workspaceId: string, payload: unknown, replyChannel?: string): QueuedEvent {
  return {
    id: uuidv4(),
    workspaceId,
    payload,
    replyChannel: replyChannel || `reply:${uuidv4()}`,
    createdAt: new Date().toISOString(),
  };
}

export async function createMessageBus(redisUrl?: string): Promise<MessageBus> {
  if (redisUrl) {
    return RedisMessageBus.create(redisUrl);
  }
  return new LocalMessageBus();
}
