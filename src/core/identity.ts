import { v4 as uuidv4 } from 'uuid';
import { logger } from './logger.js';
import type { IAsyncDatabase } from './async-database.js';
import type { Identity } from './types.js';

interface IdentityRow {
  id: string;
  channel: string;
  channel_user_id: string;
  workspace_id: string | null;
  user_id: string | null;
  linked_at: string | null;
  pairing_code: string | null;
}

function rowToIdentity(row: IdentityRow): Identity {
  return {
    id: row.id,
    channel: row.channel,
    channelUserId: row.channel_user_id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    linkedAt: row.linked_at ? new Date(row.linked_at) : null,
    pairingCode: row.pairing_code,
  };
}

export class IdentityManager {
  private db: IAsyncDatabase;

  constructor(db: IAsyncDatabase) {
    this.db = db;
  }

  async resolve(channel: string, channelUserId: string): Promise<Identity | null> {
    const rows = await this.db.all<IdentityRow>('SELECT * FROM identities WHERE channel = ? AND channel_user_id = ?', channel, channelUserId);

    if (rows.length === 0) {
      const bareId = channelUserId.replace(`${channel}:`, '');
      if (bareId !== channelUserId) {
        return this.resolve(channel, bareId);
      }
      return null;
    }
    if (rows.length === 1) return rowToIdentity(rows[0]);

    const linked = rows.find(r => r.user_id !== null);
    if (linked) {
      for (const dup of rows) {
        if (dup.id !== linked.id) {
          await this.db.run('DELETE FROM identities WHERE id = ?', dup.id);
          logger.info('identity', `Cleaned up duplicate identity ${dup.id} (kept ${linked.id})`);
        }
      }
      return rowToIdentity(linked);
    }

    return rowToIdentity(rows[0]);
  }

  async create(channel: string, channelUserId: string, workspaceId?: string, userId?: string): Promise<Identity> {
    const id = uuidv4();
    const linkedAt = workspaceId ? new Date().toISOString() : null;

    await this.db.run(
      'INSERT INTO identities (id, channel, channel_user_id, workspace_id, user_id, linked_at, pairing_code) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, channel, channelUserId, workspaceId ?? null, userId ?? null, linkedAt, null
    );

    logger.info('identity', `Created identity ${id} for ${channel}:${channelUserId}`);

    return {
      id,
      channel,
      channelUserId,
      workspaceId: workspaceId ?? null,
      userId: userId ?? null,
      linkedAt: linkedAt ? new Date(linkedAt) : null,
      pairingCode: null,
    };
  }

  async resolveOrCreate(channel: string, channelUserId: string, defaultWorkspaceId: string): Promise<Identity> {
    const existing = await this.resolve(channel, channelUserId);
    if (existing) return existing;

    const bareId = channelUserId.replace(`${channel}:`, '');
    if (bareId !== channelUserId) {
      const byBare = await this.resolve(channel, bareId);
      if (byBare) {
        await this.db.run('UPDATE identities SET channel_user_id = ? WHERE id = ?', channelUserId, byBare.id);
        logger.info('identity', `Normalized channel_user_id from "${bareId}" to "${channelUserId}" for identity ${byBare.id}`);
        byBare.channelUserId = channelUserId;
        return byBare;
      }
    }

    return this.create(channel, channelUserId, defaultWorkspaceId);
  }

  async generatePairingCode(identityId: string): Promise<string> {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    await this.db.run('UPDATE identities SET pairing_code = ? WHERE id = ?', code, identityId);

    logger.debug('identity', `Generated pairing code for identity ${identityId}`);
    return code;
  }

  async linkToUser(identityId: string, userId: string, workspaceId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run('UPDATE identities SET user_id = ?, workspace_id = ?, linked_at = ? WHERE id = ?', userId, workspaceId, now, identityId);
    logger.info('identity', `Linked identity ${identityId} to user ${userId}, workspace ${workspaceId}`);
  }

  async getByUserId(userId: string): Promise<Identity[]> {
    const rows = await this.db.all<IdentityRow>('SELECT * FROM identities WHERE user_id = ?', userId);
    return rows.map(rowToIdentity);
  }

  async linkWithCode(code: string, workspaceId: string): Promise<boolean> {
    const row = await this.db.get<IdentityRow>('SELECT * FROM identities WHERE pairing_code = ?', code);

    if (!row) return false;

    const now = new Date().toISOString();
    await this.db.run('UPDATE identities SET workspace_id = ?, linked_at = ?, pairing_code = NULL WHERE id = ?', workspaceId, now, row.id);

    logger.info('identity', `Linked identity ${row.id} to workspace ${workspaceId} via pairing code`);
    return true;
  }

  async getByWorkspace(workspaceId: string): Promise<Identity[]> {
    const rows = await this.db.all<IdentityRow>('SELECT * FROM identities WHERE workspace_id = ?', workspaceId);
    return rows.map(rowToIdentity);
  }

  async listByChannel(channel: string): Promise<Identity[]> {
    const rows = await this.db.all<IdentityRow>('SELECT * FROM identities WHERE channel = ?', channel);
    return rows.map(rowToIdentity);
  }

  async listByWorkspace(workspaceId: string): Promise<Identity[]> {
    const rows = await this.db.all<IdentityRow>('SELECT * FROM identities WHERE workspace_id = ?', workspaceId);
    return rows.map(rowToIdentity);
  }

  async listAll(): Promise<Identity[]> {
    const rows = await this.db.all<IdentityRow>('SELECT * FROM identities');
    return rows.map(rowToIdentity);
  }
}
