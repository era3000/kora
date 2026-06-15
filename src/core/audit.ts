import type { IAsyncDatabase } from './async-database.js';
import { v4 as uuidv4 } from 'uuid';
import { eventBus } from './event-bus.js';
import type { AuditEntry } from './event-bus.js';
import type { MessageBus } from './message-bus.js';
import { logger } from './logger.js';

const SCOPE = 'audit';
const AUDIT_REDIS_CHANNEL = 'kora:audit:live';

export class AuditLog {
  private db: IAsyncDatabase;
  private messageBus?: MessageBus;

  constructor(db: IAsyncDatabase) {
    this.db = db;
    this.subscribeToEvents();
  }

  setMessageBus(bus: MessageBus): void {
    this.messageBus = bus;
  }

  async initialize(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        channel TEXT DEFAULT '',
        identity_id TEXT DEFAULT '',
        workspace_id TEXT DEFAULT '',
        data TEXT DEFAULT '{}',
        duration_ms INTEGER DEFAULT 0
      )
    `);
    await this.db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_log(session_id)`);
    await this.db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp DESC)`);
    await this.db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_log(type)`);
    logger.debug(SCOPE, 'Audit log initialized');
  }

  private subscribeToEvents(): void {
    eventBus.on('audit_entry', (entry) => {
      this.persistEntry(entry);
    });
  }

  private async persistEntry(entry: AuditEntry): Promise<void> {
    try {
      await this.db.run(
        `INSERT INTO audit_log (id, session_id, timestamp, type, channel, identity_id, workspace_id, data, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        entry.id,
        entry.sessionId,
        entry.timestamp,
        entry.type,
        entry.channel,
        entry.identityId,
        entry.workspaceId,
        JSON.stringify(entry.data),
        entry.durationMs ?? 0,
      );
    } catch (err) {
      logger.error(SCOPE, `Failed to persist audit entry: ${(err as Error).message}`);
    }
  }

  emit(
    sessionId: string,
    type: AuditEntry['type'],
    data: Record<string, unknown>,
    opts?: { channel?: string; identityId?: string; workspaceId?: string; durationMs?: number },
  ): void {
    const entry: AuditEntry = {
      id: uuidv4(),
      sessionId,
      timestamp: new Date().toISOString(),
      type,
      channel: opts?.channel ?? '',
      identityId: opts?.identityId ?? '',
      workspaceId: opts?.workspaceId ?? '',
      data,
      durationMs: opts?.durationMs,
    };
    eventBus.emit('audit_entry', entry);
    if (this.messageBus) {
      this.messageBus.publish(AUDIT_REDIS_CHANNEL, entry).catch(() => {});
    }
  }

  async getSessions(limit = 50, offset = 0): Promise<Array<{
    sessionId: string;
    startedAt: string;
    lastActivityAt: string;
    channel: string;
    identityId: string;
    workspaceId: string;
    entryCount: number;
    chatContext?: { type: string; chatId?: number; threadId?: number; chatTitle?: string };
  }>> {
    const rows = (await this.db.all(
      `SELECT
        session_id as "sessionId",
        MIN(timestamp) as "startedAt",
        MAX(timestamp) as "lastActivityAt",
        MAX(channel) as channel,
        MAX(identity_id) as "identityId",
        MAX(workspace_id) as "workspaceId",
        COUNT(*) as "entryCount",
        (SELECT data FROM audit_log s WHERE s.session_id = audit_log.session_id AND s.type = 'session_start' LIMIT 1) as "sessionStartData"
      FROM audit_log
      GROUP BY session_id
      ORDER BY MAX(timestamp) DESC
      LIMIT ? OFFSET ?`,
      limit, offset
    )) as Array<{
      sessionId: string; startedAt: string; lastActivityAt: string; channel: string;
      identityId: string; workspaceId: string; entryCount: number; sessionStartData?: string;
    }>;
    return rows.map(row => {
      const { sessionStartData, ...rest } = row;
      let chatContext: { type: string; chatId?: number; threadId?: number; chatTitle?: string } | undefined;
      if (sessionStartData) {
        try {
          const parsed = JSON.parse(sessionStartData);
          if (parsed.chatContext) chatContext = parsed.chatContext;
        } catch { /* ignore */ }
      }
      return { ...rest, entryCount: Number(rest.entryCount), chatContext };
    });
  }

  async getSession(sessionId: string, limit = 0, offset = 0, sort: 'asc' | 'desc' = 'desc'): Promise<AuditEntry[]> {
    const order = sort === 'asc' ? 'ASC' : 'DESC';
    const sql = limit > 0
      ? `SELECT * FROM audit_log WHERE session_id = ? ORDER BY timestamp ${order} LIMIT ? OFFSET ?`
      : `SELECT * FROM audit_log WHERE session_id = ? ORDER BY timestamp ${order}`;
    const params = limit > 0 ? [sessionId, limit, offset] : [sessionId];
    const rows = (await this.db.all(sql, ...params)) as Array<{
      id: string; session_id: string; timestamp: string; type: string;
      channel: string; identity_id: string; workspace_id: string;
      data: string; duration_ms: number;
    }>;
    return rows.map(r => ({
      id: r.id,
      sessionId: r.session_id,
      timestamp: r.timestamp,
      type: r.type as AuditEntry['type'],
      channel: r.channel,
      identityId: r.identity_id,
      workspaceId: r.workspace_id,
      data: JSON.parse(r.data || '{}'),
      durationMs: r.duration_ms,
    }));
  }

  async getSessionEntryCount(sessionId: string): Promise<number> {
    const row = (await this.db.get(
      `SELECT COUNT(*) as count FROM audit_log WHERE session_id = ?`,
      sessionId
    )) as { count: number };
    return row.count;
  }

  async getRecentEntries(limit = 100): Promise<AuditEntry[]> {
    const rows = (await this.db.all(
      `SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT ?`,
      limit
    )) as Array<{
      id: string; session_id: string; timestamp: string; type: string;
      channel: string; identity_id: string; workspace_id: string;
      data: string; duration_ms: number;
    }>;
    return rows.map(r => ({
      id: r.id,
      sessionId: r.session_id,
      timestamp: r.timestamp,
      type: r.type as AuditEntry['type'],
      channel: r.channel,
      identityId: r.identity_id,
      workspaceId: r.workspace_id,
      data: JSON.parse(r.data || '{}'),
      durationMs: r.duration_ms,
    }));
  }

  async getEntriesSince(since: string, limit = 200): Promise<AuditEntry[]> {
    const rows = (await this.db.all(
      `SELECT * FROM audit_log WHERE timestamp > ? ORDER BY timestamp ASC LIMIT ?`,
      since, limit
    )) as Array<{
      id: string; session_id: string; timestamp: string; type: string;
      channel: string; identity_id: string; workspace_id: string;
      data: string; duration_ms: number;
    }>;
    return rows.map(r => ({
      id: r.id,
      sessionId: r.session_id,
      timestamp: r.timestamp,
      type: r.type as AuditEntry['type'],
      channel: r.channel,
      identityId: r.identity_id,
      workspaceId: r.workspace_id,
      data: JSON.parse(r.data || '{}'),
      durationMs: r.duration_ms,
    }));
  }

  async search(query: string, limit = 50, workspaceId?: string): Promise<AuditEntry[]> {
    const conditions = ['data LIKE ?'];
    const params: unknown[] = [`%${query}%`];
    if (workspaceId) {
      conditions.push('workspace_id = ?');
      params.push(workspaceId);
    }
    params.push(limit);
    const rows = (await this.db.all(
      `SELECT * FROM audit_log WHERE ${conditions.join(' AND ')} ORDER BY timestamp DESC LIMIT ?`,
      ...params,
    )) as Array<{
      id: string; session_id: string; timestamp: string; type: string;
      channel: string; identity_id: string; workspace_id: string;
      data: string; duration_ms: number;
    }>;
    return rows.map(r => ({
      id: r.id,
      sessionId: r.session_id,
      timestamp: r.timestamp,
      type: r.type as AuditEntry['type'],
      channel: r.channel,
      identityId: r.identity_id,
      workspaceId: r.workspace_id,
      data: JSON.parse(r.data || '{}'),
      durationMs: r.duration_ms,
    }));
  }

  async getSessionCount(): Promise<number> {
    const row = (await this.db.get(`SELECT COUNT(DISTINCT session_id) as count FROM audit_log`)) as { count: number };
    return row.count;
  }

  async deleteSession(sessionId: string): Promise<number> {
    const result = await this.db.run(`DELETE FROM audit_log WHERE session_id = ?`, sessionId);
    logger.debug(SCOPE, `Deleted ${result.changes} entries for session ${sessionId}`);
    return result.changes;
  }

  async deleteSessionsByIdentity(pattern: string): Promise<number> {
    const result = await this.db.run(`DELETE FROM audit_log WHERE identity_id LIKE ?`, pattern);
    logger.info(SCOPE, `Deleted ${result.changes} entries matching identity pattern "${pattern}"`);
    return result.changes;
  }

  async deleteAllSessions(): Promise<number> {
    const result = await this.db.run(`DELETE FROM audit_log`);
    logger.info(SCOPE, `Deleted all ${result.changes} audit entries`);
    return result.changes;
  }

  async backfillChatContext(sessionId: string, chatContext: Record<string, unknown>): Promise<void> {
    try {
      const row = (await this.db.get(
        `SELECT id, data FROM audit_log WHERE session_id = ? AND type = 'session_start' LIMIT 1`,
        sessionId
      )) as { id: string; data: string } | undefined;
      if (!row) return;
      const parsed = JSON.parse(row.data || '{}');
      if (parsed.chatContext) return;
      parsed.chatContext = chatContext;
      await this.db.run(`UPDATE audit_log SET data = ? WHERE id = ?`, JSON.stringify(parsed), row.id);
    } catch { /* best effort */ }
  }

  async getSessionFirstUserMessage(sessionId: string): Promise<string | null> {
    const row = (await this.db.get(
      `SELECT data FROM audit_log WHERE session_id = ? AND type = 'user_msg' ORDER BY timestamp ASC LIMIT 1`,
      sessionId,
    )) as { data: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.data || '{}');
      return parsed.content ? String(parsed.content) : null;
    } catch {
      return null;
    }
  }

  async getTelegramChatAuditSessions(
    workspaceId: string,
    telegramChatId: string,
    limit = 50,
  ): Promise<Array<{
    sessionId: string;
    startedAt: string;
    lastActivityAt: string;
  }>> {
    const identityPattern = `telegram:${telegramChatId}%`;
    const rows = (await this.db.all(
      `SELECT
        session_id as "sessionId",
        MIN(timestamp) as "startedAt",
        MAX(timestamp) as "lastActivityAt"
      FROM audit_log
      WHERE workspace_id = ?
        AND channel = 'telegram'
        AND identity_id LIKE ?
      GROUP BY session_id
      ORDER BY MAX(timestamp) DESC
      LIMIT ?`,
      workspaceId, identityPattern, limit,
    )) as Array<{ sessionId: string; startedAt: string; lastActivityAt: string }>;
    return rows;
  }

  async cleanup(olderThanDays = 30): Promise<number> {
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
    const result = await this.db.run(`DELETE FROM audit_log WHERE timestamp < ?`, cutoff);
    return result.changes;
  }
}
