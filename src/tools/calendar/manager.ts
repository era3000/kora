import { v4 as uuidv4 } from 'uuid';
import type { IAsyncDatabase } from '../../core/async-database.js';
import { logger } from '../../core/logger.js';
import type {
  CalendarConnectionConfig,
  CalendarProvider,
  CalendarConnectionCredentials,
  CalendarConnectionPermissions,
} from './types.js';

const SCOPE = 'CalendarManager';

interface Row {
  id: string;
  workspace_id: string;
  provider: CalendarProvider;
  display_name: string;
  credentials: string;
  permissions: string;
  created_at: string;
}

function rowToConfig(r: Row): CalendarConnectionConfig {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    provider: r.provider,
    displayName: r.display_name,
    credentials: JSON.parse(r.credentials) as CalendarConnectionCredentials,
    permissions: JSON.parse(r.permissions) as CalendarConnectionPermissions,
    createdAt: r.created_at,
  };
}

export class CalendarManager {
  constructor(
    private db: IAsyncDatabase,
    private globalGoogleOAuth?: { clientId?: string; clientSecret?: string },
  ) {}

  setGlobalGoogleOAuth(cfg: { clientId?: string; clientSecret?: string }): void {
    this.globalGoogleOAuth = cfg;
  }

  getGoogleOAuth(): { clientId: string; clientSecret: string } {
    const clientId = this.globalGoogleOAuth?.clientId;
    const clientSecret = this.globalGoogleOAuth?.clientSecret;
    if (!clientId || !clientSecret) {
      throw new Error('Google OAuth2 credentials not configured for Calendar. Set calendar.google_client_id and calendar.google_client_secret in settings.');
    }
    return { clientId, clientSecret };
  }

  async initTables(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_connections (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        display_name TEXT NOT NULL,
        credentials TEXT NOT NULL,
        permissions TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    logger.debug(SCOPE, 'calendar_connections table ready');
  }

  async listForWorkspace(workspaceId: string): Promise<CalendarConnectionConfig[]> {
    const rows = await this.db.all<Row>(
      'SELECT * FROM calendar_connections WHERE workspace_id = ? ORDER BY created_at',
      workspaceId,
    );
    return rows.map(rowToConfig);
  }

  async listAll(): Promise<CalendarConnectionConfig[]> {
    const rows = await this.db.all<Row>(
      'SELECT * FROM calendar_connections ORDER BY created_at',
    );
    return rows.map(rowToConfig);
  }

  async get(id: string): Promise<CalendarConnectionConfig | null> {
    const row = await this.db.get<Row>('SELECT * FROM calendar_connections WHERE id = ?', id);
    return row ? rowToConfig(row) : null;
  }

  async add(
    workspaceId: string,
    provider: CalendarProvider,
    displayName: string,
    credentials: CalendarConnectionCredentials,
    permissions: CalendarConnectionPermissions = { read: true, write: false },
  ): Promise<CalendarConnectionConfig> {
    const id = uuidv4();
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO calendar_connections (id, workspace_id, provider, display_name, credentials, permissions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      workspaceId,
      provider,
      displayName,
      JSON.stringify(credentials),
      JSON.stringify(permissions),
      now,
    );
    return { id, workspaceId, provider, displayName, credentials, permissions, createdAt: now };
  }

  async update(
    id: string,
    updates: Partial<Pick<CalendarConnectionConfig, 'displayName' | 'credentials' | 'permissions'>>,
  ): Promise<boolean> {
    const existing = await this.get(id);
    if (!existing) return false;
    if (updates.displayName !== undefined) {
      await this.db.run('UPDATE calendar_connections SET display_name = ? WHERE id = ?', updates.displayName, id);
    }
    if (updates.credentials !== undefined) {
      await this.db.run('UPDATE calendar_connections SET credentials = ? WHERE id = ?', JSON.stringify(updates.credentials), id);
    }
    if (updates.permissions !== undefined) {
      await this.db.run('UPDATE calendar_connections SET permissions = ? WHERE id = ?', JSON.stringify(updates.permissions), id);
    }
    return true;
  }

  async remove(id: string): Promise<boolean> {
    const { changes } = await this.db.run('DELETE FROM calendar_connections WHERE id = ?', id);
    return changes > 0;
  }
}

