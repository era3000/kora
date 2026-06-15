/**
 * Async database abstraction.
 *
 * In mono-user mode the sync SQLite adapter wraps better-sqlite3 directly
 * (queries still block the current tick but are near-instant for small DBs).
 *
 * In multi-user / worker mode, queries run in a dedicated Worker thread so
 * the main event loop stays free for HTTP / WebSocket traffic.
 *
 * Phase 1 adds a PostgreSQL adapter that implements the same interface.
 */

import { Worker } from 'node:worker_threads';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type BetterSqlite3 from 'better-sqlite3';
import { logger } from './logger.js';

const SCOPE = 'async-db';

// ---------------------------------------------------------------------------
// Public interface — consumed by every module that touches the database
// ---------------------------------------------------------------------------

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface IAsyncDatabase {
  readonly dialect: 'sqlite' | 'postgres';
  run(sql: string, ...params: unknown[]): Promise<RunResult>;
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Sync adapter — wraps better-sqlite3 in resolved promises (mono-user)
// ---------------------------------------------------------------------------

export class SyncDatabaseAdapter implements IAsyncDatabase {
  readonly dialect = 'sqlite' as const;
  constructor(private db: BetterSqlite3.Database) {}

  async run(sql: string, ...params: unknown[]): Promise<RunResult> {
    const r = this.db.prepare(sql).run(...params);
    return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async close(): Promise<void> {
    try { this.db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* best effort */ }
    this.db.close();
  }
}

// ---------------------------------------------------------------------------
// Worker-thread adapter — offloads SQLite to a background thread (multi-user)
// ---------------------------------------------------------------------------

let _requestId = 0;

interface WorkerRequest {
  id: number;
  method: 'run' | 'get' | 'all' | 'exec' | 'close';
  sql: string;
  params: unknown[];
}

interface WorkerResponse {
  id: number;
  result?: unknown;
  error?: string;
}

export class WorkerDatabaseAdapter implements IAsyncDatabase {
  readonly dialect = 'sqlite' as const;
  private worker: Worker;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private closed = false;

  constructor(dbPath: string) {
    const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'db-worker-thread.js');
    this.worker = new Worker(workerPath, { workerData: { dbPath } });
    this.worker.on('message', (msg: WorkerResponse) => {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    });
    this.worker.on('error', (err: Error) => {
      logger.error(SCOPE, `DB worker error: ${err.message}`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });
    logger.info(SCOPE, 'SQLite worker thread started');
  }

  private send(method: WorkerRequest['method'], sql: string, params: unknown[] = []): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Database closed'));
    const id = ++_requestId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, sql, params } satisfies WorkerRequest);
    });
  }

  async run(sql: string, ...params: unknown[]): Promise<RunResult> {
    return this.send('run', sql, params) as Promise<RunResult>;
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return this.send('get', sql, params) as Promise<T | undefined>;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.send('all', sql, params) as Promise<T[]>;
  }

  async exec(sql: string): Promise<void> {
    await this.send('exec', sql);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.send('close', '');
    await this.worker.terminate();
    logger.info(SCOPE, 'SQLite worker thread stopped');
  }
}
