#!/usr/bin/env npx tsx
/**
 * SQLite → PostgreSQL migration script.
 *
 * Usage:
 *   DATABASE_URL=postgres://... npx tsx scripts/migrate-sqlite-to-pg.ts [sqlite-path]
 *
 * If sqlite-path is not provided, defaults to $KORA_STORAGE_PATH/data/korabot.db
 */

import Database from 'better-sqlite3';
import pg from 'pg';
import path from 'node:path';

const TABLES = [
  'users',
  'workspaces',
  'identities',
  'messages',
  'permission_decisions',
  'registration_codes',
  'usage_logs',
  'user_sessions',
  'verification_codes',
  'admin_credentials',
  'user_2fa',
  'user_passkeys',
  'admin_2fa',
  'admin_passkeys',
] as const;

const PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT NOT NULL,
  display_name TEXT, role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'pending',
  stripe_customer_id TEXT, stripe_subscription_id TEXT, subscription_status TEXT NOT NULL DEFAULT 'none',
  subscription_start_date TEXT, plan_id TEXT, created_at TEXT NOT NULL, last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_user_id TEXT, created_at TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS identities (
  id TEXT PRIMARY KEY, channel TEXT NOT NULL, channel_user_id TEXT NOT NULL,
  workspace_id TEXT, user_id TEXT, linked_at TEXT, pairing_code TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, content TEXT NOT NULL,
  channel_id TEXT NOT NULL, identity_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  timestamp TEXT NOT NULL, metadata TEXT
);

CREATE TABLE IF NOT EXISTS permission_decisions (
  id SERIAL PRIMARY KEY, workspace_id TEXT NOT NULL, skill_name TEXT NOT NULL,
  permission TEXT NOT NULL, decision TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS registration_codes (
  code TEXT PRIMARY KEY, telegram_chat_id TEXT NOT NULL, telegram_username TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_by_user_id TEXT, email TEXT
);

CREATE TABLE IF NOT EXISTS usage_logs (
  id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  provider_id TEXT, model TEXT, input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_sessions (
  token TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS verification_codes (
  code TEXT PRIMARY KEY, user_id TEXT, type TEXT NOT NULL, email TEXT,
  telegram_chat_id TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS admin_credentials (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL, password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_2fa (
  user_id TEXT PRIMARY KEY, method TEXT NOT NULL, totp_secret TEXT,
  totp_verified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_passkeys (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, credential_id TEXT NOT NULL UNIQUE,
  public_key BYTEA NOT NULL, counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT, device_name TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_2fa (
  id INTEGER PRIMARY KEY, method TEXT NOT NULL, totp_secret TEXT,
  totp_verified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_passkeys (
  id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE,
  public_key BYTEA NOT NULL, counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT, device_name TEXT, created_at TEXT NOT NULL
);

-- Sub-agents and audit tables (created by their modules)
CREATE TABLE IF NOT EXISTS sub_agents (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL,
  system_prompt TEXT, provider_id TEXT, model TEXT, tools TEXT,
  webhook_token TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, timestamp TEXT NOT NULL,
  type TEXT NOT NULL, channel TEXT DEFAULT '', identity_id TEXT DEFAULT '',
  workspace_id TEXT DEFAULT '', data TEXT DEFAULT '{}', duration_ms INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_log(session_id);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_log(type);

-- Scheduled tasks
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL,
  cron_expression TEXT NOT NULL, agent_id TEXT NOT NULL,
  skill_name TEXT, prompt TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run TEXT, next_run TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_logs (
  id SERIAL PRIMARY KEY, task_id TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT NOT NULL,
  status TEXT NOT NULL, output TEXT NOT NULL, error TEXT,
  FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS tool_approvals (
  id SERIAL PRIMARY KEY, workspace_id TEXT NOT NULL, tool_name TEXT NOT NULL,
  decision TEXT NOT NULL, args_summary TEXT, created_at TEXT NOT NULL,
  UNIQUE(workspace_id, tool_name, decision)
);

-- Mail delegation
CREATE TABLE IF NOT EXISTS mail_delegations (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, provider TEXT NOT NULL,
  email TEXT NOT NULL, access_token TEXT, refresh_token TEXT, token_expiry TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_indexing_progress (
  delegation_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  account_email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  total_messages INTEGER NOT NULL DEFAULT 0,
  indexed_count INTEGER NOT NULL DEFAULT 0,
  skipped_sensitive INTEGER NOT NULL DEFAULT 0,
  last_message_date TEXT,
  error TEXT,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (delegation_id)
);
CREATE TABLE IF NOT EXISTS mail_indexed_ids (
  delegation_id TEXT NOT NULL, message_id TEXT NOT NULL,
  indexed_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (delegation_id, message_id)
);
`;

async function main() {
  const pgUrl = process.env.DATABASE_URL;
  if (!pgUrl) {
    console.error('ERROR: Set DATABASE_URL environment variable');
    process.exit(1);
  }

  const sqlitePath = process.argv[2]
    || path.join(process.env.KORA_STORAGE_PATH || '.kora', 'data', 'korabot.db');

  console.log(`SQLite: ${sqlitePath}`);
  console.log(`PostgreSQL: ${pgUrl.replace(/\/\/.*:.*@/, '//***:***@')}`);
  console.log();

  const sqlite = new Database(sqlitePath, { readonly: true });
  const pool = new pg.Pool({ connectionString: pgUrl });

  try {
    console.log('Creating PostgreSQL schema...');
    await pool.query(PG_SCHEMA);

    for (const table of TABLES) {
      const rows = sqlite.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
      if (rows.length === 0) {
        console.log(`  ${table}: 0 rows (skip)`);
        continue;
      }

      const columns = Object.keys(rows[0]);
      const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
      const insertSql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        let inserted = 0;
        for (const row of rows) {
          const values = columns.map(c => {
            const v = row[c];
            if (v instanceof Buffer) return v;
            return v;
          });
          const result = await client.query(insertSql, values);
          inserted += result.rowCount ?? 0;
        }
        await client.query('COMMIT');
        console.log(`  ${table}: ${rows.length} rows read, ${inserted} inserted`);
      } catch (err) {
        await client.query('ROLLBACK');
        console.error(`  ${table}: ERROR - ${(err as Error).message}`);
      } finally {
        client.release();
      }
    }

    const extraTables = ['audit_log', 'sub_agents', 'scheduled_tasks', 'task_logs', 'tool_approvals', 'mail_delegations', 'mail_indexing_progress', 'mail_indexed_ids'];
    for (const table of extraTables) {
      try {
        const rows = sqlite.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
        if (rows.length === 0) {
          console.log(`  ${table}: 0 rows (skip)`);
          continue;
        }
        const columns = Object.keys(rows[0]);
        const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
        const insertSql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          let inserted = 0;
          for (const row of rows) {
            const result = await client.query(insertSql, columns.map(c => row[c]));
            inserted += result.rowCount ?? 0;
          }
          await client.query('COMMIT');
          console.log(`  ${table}: ${rows.length} rows read, ${inserted} inserted`);
        } catch (err) {
          await client.query('ROLLBACK');
          console.error(`  ${table}: ERROR - ${(err as Error).message}`);
        } finally {
          client.release();
        }
      } catch {
        console.log(`  ${table}: not found in SQLite (skip)`);
      }
    }

    console.log('\nMigration complete!');
  } finally {
    sqlite.close();
    await pool.end();
  }
}

main().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
