import { v4 as uuidv4 } from 'uuid';
import type { IAsyncDatabase } from '../../core/async-database.js';
import { logger } from '../../core/logger.js';
import { DelegatedMailAccount, GmailDelegatedAccount, ImapDelegatedAccount } from './account.js';
import type {
  DelegationConfig,
  DelegationCredentials,
  DelegationPermissions,
  DelegationGlobalConfig,
} from './types.js';

const SCOPE = 'DelegationManager';

interface DelegationRow {
  id: string;
  workspace_id: string;
  provider: 'gmail' | 'imap';
  email: string;
  credentials: string;
  permissions: string;
  auto_check_minutes: number;
  last_checked_at: string | null;
  created_at: string;
}

function rowToConfig(row: DelegationRow): DelegationConfig {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    provider: row.provider,
    email: row.email,
    credentials: JSON.parse(row.credentials) as DelegationCredentials,
    permissions: JSON.parse(row.permissions) as DelegationPermissions,
    autoCheckMinutes: row.auto_check_minutes,
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
  };
}

export class DelegationManager {
  private db: IAsyncDatabase;
  private globalConfig: DelegationGlobalConfig;
  private accountCache = new Map<string, DelegatedMailAccount>();

  constructor(db: IAsyncDatabase, globalConfig: DelegationGlobalConfig = {}) {
    this.db = db;
    this.globalConfig = globalConfig;
  }

  async initTable(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS mail_delegations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        email TEXT NOT NULL,
        credentials TEXT NOT NULL,
        permissions TEXT NOT NULL,
        auto_check_minutes INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT,
        created_at TEXT NOT NULL
      )
    `);
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS mail_delegation_unread_cursor (
        delegation_id TEXT PRIMARY KEY,
        cursor TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    logger.debug(SCOPE, 'mail_delegations table ready');
  }

  async getUnreadCursor(delegationId: string): Promise<string | null> {
    const row = await this.db.get<{ cursor: string }>(
      'SELECT cursor FROM mail_delegation_unread_cursor WHERE delegation_id = ? LIMIT 1',
      delegationId,
    );
    return row?.cursor ?? null;
  }

  async setUnreadCursor(delegationId: string, cursor: string): Promise<void> {
    const now = this.db.dialect === 'postgres' ? 'NOW()' : "datetime('now')";
    const sql = this.db.dialect === 'postgres'
      ? `INSERT INTO mail_delegation_unread_cursor (delegation_id, cursor, updated_at)
         VALUES (?, ?, ${now})
         ON CONFLICT (delegation_id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at`
      : `INSERT OR REPLACE INTO mail_delegation_unread_cursor (delegation_id, cursor, updated_at)
         VALUES (?, ?, ${now})`;
    await this.db.run(sql, delegationId, cursor);
  }

  setGlobalConfig(config: DelegationGlobalConfig): void {
    this.globalConfig = config;
    this.accountCache.clear();
  }

  clearAccountCache(delegationId?: string): void {
    if (delegationId) {
      this.accountCache.delete(delegationId);
    } else {
      this.accountCache.clear();
    }
  }

  async add(
    workspaceId: string,
    provider: 'gmail' | 'imap',
    email: string,
    credentials: DelegationCredentials,
    permissions: DelegationPermissions = { read: true, send: false },
    autoCheckMinutes = 0,
  ): Promise<DelegationConfig> {
    const id = uuidv4();
    const now = new Date().toISOString();

    await this.db.run(`
      INSERT INTO mail_delegations (id, workspace_id, provider, email, credentials, permissions, auto_check_minutes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, id, workspaceId, provider, email, JSON.stringify(credentials), JSON.stringify(permissions), autoCheckMinutes, now);

    logger.info(SCOPE, `Added ${provider} delegation for ${email} in workspace ${workspaceId}`);

    return {
      id, workspaceId, provider, email, credentials, permissions,
      autoCheckMinutes, lastCheckedAt: null, createdAt: now,
    };
  }

  async remove(id: string): Promise<boolean> {
    const { changes } = await this.db.run('DELETE FROM mail_delegations WHERE id = ?', id);
    if (changes > 0) {
      this.accountCache.delete(id);
      logger.info(SCOPE, `Removed delegation ${id}`);
    }
    return changes > 0;
  }

  async update(id: string, updates: Partial<Pick<DelegationConfig, 'permissions' | 'autoCheckMinutes' | 'credentials'>>): Promise<boolean> {
    const existing = await this.get(id);
    if (!existing) return false;

    if (updates.permissions) {
      await this.db.run('UPDATE mail_delegations SET permissions = ? WHERE id = ?',
        JSON.stringify(updates.permissions), id);
      this.accountCache.delete(id);
    }
    if (updates.autoCheckMinutes !== undefined) {
      await this.db.run('UPDATE mail_delegations SET auto_check_minutes = ? WHERE id = ?',
        updates.autoCheckMinutes, id);
    }
    if (updates.credentials) {
      await this.db.run('UPDATE mail_delegations SET credentials = ? WHERE id = ?',
        JSON.stringify(updates.credentials), id);
      this.accountCache.delete(id);
    }

    return true;
  }

  async updateLastChecked(id: string): Promise<void> {
    await this.db.run('UPDATE mail_delegations SET last_checked_at = ? WHERE id = ?',
      new Date().toISOString(), id);
  }

  async get(id: string): Promise<DelegationConfig | null> {
    const row = await this.db.get<DelegationRow>('SELECT * FROM mail_delegations WHERE id = ?', id);
    return row ? rowToConfig(row) : null;
  }

  async listForWorkspace(workspaceId: string): Promise<DelegationConfig[]> {
    const rows = await this.db.all<DelegationRow>('SELECT * FROM mail_delegations WHERE workspace_id = ? ORDER BY created_at', workspaceId);
    return rows.map(rowToConfig);
  }

  async listAll(): Promise<DelegationConfig[]> {
    const rows = await this.db.all<DelegationRow>('SELECT * FROM mail_delegations ORDER BY workspace_id, created_at');
    return rows.map(rowToConfig);
  }

  async findByEmail(workspaceId: string, email: string): Promise<DelegationConfig | null> {
    const row = await this.db.get<DelegationRow>('SELECT * FROM mail_delegations WHERE workspace_id = ? AND email = ?',
      workspaceId, email.toLowerCase());
    return row ? rowToConfig(row) : null;
  }

  async getDueForAutoCheck(): Promise<DelegationConfig[]> {
    const rows = await this.db.all<DelegationRow>(`
      SELECT * FROM mail_delegations
      WHERE auto_check_minutes > 0
      AND (last_checked_at IS NULL
           OR (julianday('now') - julianday(last_checked_at)) * 1440 >= auto_check_minutes)
    `);
    return rows.map(rowToConfig);
  }

  getAccount(config: DelegationConfig): DelegatedMailAccount {
    const cached = this.accountCache.get(config.id);
    if (cached) return cached;

    let account: DelegatedMailAccount;
    const unreadCursor = {
      get: () => this.getUnreadCursor(config.id),
      set: (cursor: string) => this.setUnreadCursor(config.id, cursor),
    };

    if (config.provider === 'gmail') {
      if (!this.globalConfig.google_client_id || !this.globalConfig.google_client_secret) {
        throw new Error('Google OAuth2 credentials not configured globally. Set mail_delegation.google_client_id and google_client_secret in settings.');
      }
      account = new GmailDelegatedAccount(
        config.email,
        config.credentials,
        this.globalConfig.google_client_id,
        this.globalConfig.google_client_secret,
        config.permissions,
        unreadCursor,
      );
    } else {
      account = new ImapDelegatedAccount(
        config.email,
        config.credentials,
        config.permissions,
        unreadCursor,
      );
    }

    this.accountCache.set(config.id, account);
    return account;
  }

  async resolveAccount(workspaceId: string, emailHint?: string): Promise<{ config: DelegationConfig; account: DelegatedMailAccount }> {
    const configs = await this.listForWorkspace(workspaceId);
    if (configs.length === 0) {
      throw new Error('No delegated email accounts configured for this workspace. Ask the user to set one up via web admin or /link.');
    }

    let config: DelegationConfig;
    if (emailHint) {
      const match = configs.find(c => c.email.toLowerCase() === emailHint.toLowerCase());
      if (!match) throw new Error(`No delegated account found for "${emailHint}". Available: ${configs.map(c => c.email).join(', ')}`);
      config = match;
    } else {
      config = configs[0];
    }

    return { config, account: this.getAccount(config) };
  }
}
