import { v4 as uuidv4 } from 'uuid';
import { logger } from './logger.js';
import type { IAsyncDatabase } from './async-database.js';
import type { ConfigManager } from './config.js';
import type { Workspace } from './types.js';

interface WorkspaceRow {
  id: string;
  name: string;
  owner_user_id: string | null;
  created_at: string;
  is_default: number;
}

function rowToWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    ownerUserId: row.owner_user_id,
    createdAt: new Date(row.created_at),
    isDefault: row.is_default === 1,
  };
}

export class WorkspaceManager {
  private db: IAsyncDatabase;
  private configManager: ConfigManager;

  constructor(db: IAsyncDatabase, configManager: ConfigManager) {
    this.db = db;
    this.configManager = configManager;
  }

  async create(name: string, isDefault = false, ownerUserId?: string): Promise<Workspace> {
    const id = uuidv4();
    const createdAt = new Date().toISOString();

    await this.db.run(
      'INSERT INTO workspaces (id, name, owner_user_id, created_at, is_default) VALUES (?, ?, ?, ?, ?)',
      id, name, ownerUserId ?? null, createdAt, isDefault ? 1 : 0,
    );

    this.configManager.ensureWorkspaceDir(id);
    logger.info('workspace', `Created workspace "${name}" (${id}) owner=${ownerUserId ?? 'system'}`);

    return { id, name, ownerUserId: ownerUserId ?? null, createdAt: new Date(createdAt), isDefault };
  }

  async get(id: string): Promise<Workspace | null> {
    const row = await this.db.get<WorkspaceRow>('SELECT * FROM workspaces WHERE id = ?', id);

    return row ? rowToWorkspace(row) : null;
  }

  async getDefault(): Promise<Workspace | null> {
    const row = await this.db.get<WorkspaceRow>('SELECT * FROM workspaces WHERE is_default = 1');

    return row ? rowToWorkspace(row) : null;
  }

  async getByOwner(userId: string): Promise<Workspace | null> {
    const row = await this.db.get<WorkspaceRow>(
      'SELECT * FROM workspaces WHERE owner_user_id = ? ORDER BY created_at ASC LIMIT 1',
      userId,
    );

    return row ? rowToWorkspace(row) : null;
  }

  async listByOwner(userId: string): Promise<Workspace[]> {
    const rows = await this.db.all<WorkspaceRow>(
      'SELECT * FROM workspaces WHERE owner_user_id = ? ORDER BY created_at ASC',
      userId,
    );

    return rows.map(rowToWorkspace);
  }

  async isOwnedBy(workspaceId: string, userId: string): Promise<boolean> {
    const row = await this.db.get(
      'SELECT 1 FROM workspaces WHERE id = ? AND owner_user_id = ?',
      workspaceId, userId,
    );
    return !!row;
  }

  async list(): Promise<Workspace[]> {
    const rows = await this.db.all<WorkspaceRow>('SELECT * FROM workspaces ORDER BY created_at ASC');

    return rows.map(rowToWorkspace);
  }

  async setOwner(workspaceId: string, ownerUserId: string): Promise<void> {
    await this.db.run('UPDATE workspaces SET owner_user_id = ? WHERE id = ?', ownerUserId, workspaceId);
    logger.info('workspace', `Set owner of workspace ${workspaceId} to ${ownerUserId}`);
  }

  async ensureDefault(): Promise<Workspace> {
    const existing = await this.getDefault();
    if (existing) return existing;

    logger.info('workspace', 'No default workspace found, creating one');
    return this.create('default', true);
  }
}
