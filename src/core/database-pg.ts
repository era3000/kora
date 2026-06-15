/**
 * PostgreSQL adapter implementing IAsyncDatabase.
 * Uses `pg` with connection pooling for multi-user deployments.
 *
 * SQLite uses `?` for positional params; PostgreSQL uses `$1, $2, ...`.
 * The adapter rewrites queries automatically so callers don't change.
 */

import pg from 'pg';
import { logger } from './logger.js';
import type { IAsyncDatabase, RunResult } from './async-database.js';

const SCOPE = 'database-pg';

function sqliteToPostgres(sql: string): string {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

export class PostgresDatabaseAdapter implements IAsyncDatabase {
  readonly dialect = 'postgres' as const;
  private pool: pg.Pool;

  constructor(connectionString: string, poolSize = 20) {
    this.pool = new pg.Pool({
      connectionString,
      max: poolSize,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
    this.pool.on('error', (err) => {
      logger.error(SCOPE, `Idle client error: ${err.message}`);
    });
    logger.info(SCOPE, `PostgreSQL pool created (max=${poolSize})`);
  }

  async run(sql: string, ...params: unknown[]): Promise<RunResult> {
    const pgSql = sqliteToPostgres(sql);
    const result = await this.pool.query(pgSql, params);
    return {
      changes: result.rowCount ?? 0,
      lastInsertRowid: 0,
    };
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const pgSql = sqliteToPostgres(sql);
    const result = await this.pool.query(pgSql, params);
    return result.rows[0] as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const pgSql = sqliteToPostgres(sql);
    const result = await this.pool.query(pgSql, params);
    return result.rows as T[];
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async close(): Promise<void> {
    await this.pool.end();
    logger.info(SCOPE, 'PostgreSQL pool closed');
  }

  /** Execute within a transaction. */
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Health check for readiness probes. */
  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }
}
