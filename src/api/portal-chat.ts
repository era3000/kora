import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { logger } from '../core/logger.js';
import type { Dispatcher } from '../core/dispatcher.js';
import type { ConfigManager } from '../core/config.js';
import type { IAsyncDatabase } from '../core/async-database.js';
import type { IdentityManager } from '../core/identity.js';
import type { AuditLog } from '../core/audit.js';
import type { MessageBus } from '../core/message-bus.js';
import type { IncomingEvent, EventAttachment, OutgoingEvent } from '../core/types.js';
import type { AuditEntry } from '../core/event-bus.js';
import { createQueuedEvent } from '../core/message-bus.js';
import { eventBus } from '../core/event-bus.js';
import { resolveWorkFilePath } from './portal-workdrive.js';

const SCOPE = 'portal-chat';
const JOB_QUEUE = 'kora:agent:jobs';
const MAIN_SESSION_ID = 'main';
const MAIN_DB_PREFIX = 'main:';
const TG_ARCHIVE_PREFIX = 'tg-archive:';

function mainDbSessionId(workspaceId: string): string {
  return `${MAIN_DB_PREFIX}${workspaceId}`;
}

function titleFromFirstMessage(content: string, maxLen = 50): string {
  const clean = content.replace(/\s+/g, ' ').trim();
  if (!clean) return 'Chat';
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}
const THINK_PATTERN = /<think(?:ing)?>\s*[\s\S]*?<\/think(?:ing)?>/gi;
const ORPHAN_THINK_CLOSE = /<\/think(?:ing)?>/gi;
const ORPHAN_THINK_OPEN = /<think(?:ing)?>\s*$/gim;

function stripThinkBlocks(text: string): string {
  let result = text.replace(THINK_PATTERN, '');
  result = result.replace(/^[\s\S]*?<\/think(?:ing)?>/i, '');
  result = result.replace(ORPHAN_THINK_CLOSE, '');
  result = result.replace(ORPHAN_THINK_OPEN, '');
  return result.trim();
}

function stripAttachmentBlocks(text: string): string {
  let result = text;
  result = result.replace(/\[Attachment:[^\]]*\]\s*/gi, '');
  result = result.replace(/\n?--- Content of [^\n]+ ---\n[\s\S]*?--- End of content ---\s*/gi, '');
  result = result.replace(/^\(attachment\)$/i, '').trim();
  return result;
}

function sanitizeUserContent(text: string): string {
  return stripAttachmentBlocks(stripThinkBlocks(text));
}

function parseTelegramChatIdFromMainKey(mainKey: string): string | null {
  const match = mainKey.match(/^tg-chat:(\d+)/);
  return match ? match[1] : null;
}

function auditEntryMatchesMainKey(entry: AuditEntry, mainKey: string): boolean {
  if (entry.channel !== 'telegram' || !entry.workspaceId) return false;
  const chatId = parseTelegramChatIdFromMainKey(mainKey);
  if (!chatId) return false;
  const entryChatId = entry.identityId.replace(/^telegram:/, '').split(':')[0];
  return entryChatId === chatId;
}

export interface PortalChatContext {
  config: ConfigManager;
  db: IAsyncDatabase;
  identityManager: IdentityManager;
  auditLog: AuditLog;
  dispatcher?: Dispatcher;
  messageBus?: MessageBus;
  getMainSessionKey?: (workspaceId: string) => string | undefined;
}

export interface ChatSessionRow {
  id: string;
  workspace_id: string;
  title: string;
  created_at: string;
  last_message_at: string;
}

export interface ChatMessageRow {
  id: string;
  role: string;
  content: string;
  created_at: string;
  attachments?: string | null;
}

interface WsClientMeta {
  workspaceId: string;
  userId: string;
  sessionId: string;
  historyKey: string;
  isMain: boolean;
}

interface PendingReply {
  resolver: (reply: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PortalChatService {
  private ctx: PortalChatContext;
  private streamClients = new Map<string, Set<WebSocket>>();
  private wsMeta = new Map<WebSocket, WsClientMeta>();
  private pendingReplies = new Map<WebSocket, PendingReply>();
  private activeJobs = new Map<string, { interimChannel: string; replyChannel: string }>();
  private auditBridgeInstalled = false;
  private approvalBridgeInstalled = false;
  private activeSessions = new Set<string>();

  constructor(ctx: PortalChatContext) {
    this.ctx = ctx;
  }

  async initialize(): Promise<void> {
    await this.ctx.db.exec(`
      CREATE TABLE IF NOT EXISTS api_chat_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT DEFAULT 'New Chat',
        created_at TEXT NOT NULL,
        last_message_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_chat_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES api_chat_sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_api_msg_session ON api_chat_messages(session_id, created_at);
    `);
    try {
      await this.ctx.db.run('ALTER TABLE api_chat_messages ADD COLUMN attachments TEXT');
    } catch { /* column already exists */ }
    this.installApprovalBridge();
  }

  private clientKey(workspaceId: string, sessionId: string): string {
    return `${workspaceId}:${sessionId}`;
  }

  private installAuditBridge(): void {
    if (this.auditBridgeInstalled) return;
    this.auditBridgeInstalled = true;
    eventBus.on('audit_entry', (entry) => {
      this.onAuditEntry(entry).catch(err => {
        logger.warn(SCOPE, `Audit bridge error: ${(err as Error).message}`);
      });
    });
  }

  private installApprovalBridge(): void {
    if (this.approvalBridgeInstalled || !this.ctx.messageBus) return;
    this.approvalBridgeInstalled = true;
    this.ctx.messageBus.subscribe('kora:approval:request', async (data: unknown) => {
      const req = data as {
        id: string;
        toolName: string;
        args: Record<string, unknown>;
        workspaceId: string;
        identityId?: string;
        channel?: string;
      };
      if (!req?.id || !req.workspaceId) return;
      this.broadcastToWorkspace(req.workspaceId, MAIN_SESSION_ID, {
        type: 'approval_request',
        approvalId: req.id,
        toolName: req.toolName,
        args: req.args,
        identityId: req.identityId,
        channel: req.channel,
      });
      for (const [ws, meta] of this.wsMeta) {
        if (meta.workspaceId === req.workspaceId && !meta.isMain) {
          this.sendJson(ws, {
            type: 'approval_request',
            approvalId: req.id,
            toolName: req.toolName,
            args: req.args,
            identityId: req.identityId,
            channel: req.channel,
          });
        }
      }
    }).catch(() => { });
  }

  private async getCurrentTelegramAuditSessionId(workspaceId: string): Promise<string | null> {
    const mainKey = await this.resolveMainHistoryKey(workspaceId);
    if (!mainKey) return null;
    if (this.ctx.messageBus) {
      const version = await this.ctx.messageBus.getSessionVersion(mainKey);
      return this.ctx.messageBus.getOrCreateSessionId(mainKey, version);
    }
    const chatId = parseTelegramChatIdFromMainKey(mainKey);
    if (!chatId) return null;
    const sessions = await this.ctx.auditLog.getTelegramChatAuditSessions(workspaceId, chatId, 1);
    return sessions[0]?.sessionId ?? null;
  }

  private async onAuditEntry(_entry: AuditEntry): Promise<void> {
    // Telegram sessions are read-only archives in the portal; no live sync.
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private broadcastToWorkspace(workspaceId: string, sessionId: string, payload: Record<string, unknown>): void {
    const key = this.clientKey(workspaceId, sessionId);
    const clients = this.streamClients.get(key);
    if (!clients) return;
    const msg = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(msg);
    }
  }

  async resolveMainHistoryKey(workspaceId: string): Promise<string | null> {
    if (this.ctx.messageBus) {
      const fromRedis = await this.ctx.messageBus.getMainSessionKey(workspaceId);
      if (fromRedis) return fromRedis;
    }
    const fromMap = this.ctx.getMainSessionKey?.(workspaceId);
    if (fromMap) return fromMap;

    const identities = await this.ctx.identityManager.getByWorkspace(workspaceId);
    const tgIdentities = identities.filter(i => i.channel === 'telegram');
    if (this.ctx.dispatcher) {
      const historyKeys = this.ctx.dispatcher.getHistoryKeys();
      for (const identity of tgIdentities) {
        const rawId = identity.channelUserId.replace(/^telegram:/, '');
        const candidate = `tg-chat:${rawId}`;
        if (historyKeys.includes(candidate)) return candidate;
      }
    }
    return null;
  }

  async resolveSession(workspaceId: string, requested: string): Promise<{ sessionId: string; historyKey: string; isMain: boolean } | null> {
    if (requested === MAIN_SESSION_ID) {
      const currentAuditId = await this.getCurrentTelegramAuditSessionId(workspaceId);
      if (!currentAuditId) return null;
      requested = `${TG_ARCHIVE_PREFIX}${currentAuditId}`;
    }
    if (requested.startsWith(TG_ARCHIVE_PREFIX)) {
      const auditSessionId = requested.slice(TG_ARCHIVE_PREFIX.length);
      const entries = await this.ctx.auditLog.getSession(auditSessionId, 1, 0, 'asc');
      const first = entries[0];
      if (!first || first.workspaceId !== workspaceId || first.channel !== 'telegram') return null;
      const mainKey = await this.resolveMainHistoryKey(workspaceId);
      if (!mainKey || !auditEntryMatchesMainKey(first, mainKey)) return null;
      return { sessionId: requested, historyKey: mainKey, isMain: false };
    }
    const row = await this.ctx.db.get(
      'SELECT id FROM api_chat_sessions WHERE id = ? AND workspace_id = ?',
      requested, workspaceId,
    );
    if (!row) return null;
    return { sessionId: requested, historyKey: `api:${requested}`, isMain: false };
  }

  async listSessions(workspaceId: string): Promise<Array<Record<string, unknown>>> {
    const sessions: Array<Record<string, unknown>> = [];
    const mainKey = await this.resolveMainHistoryKey(workspaceId);

    const rows = await this.ctx.db.all<ChatSessionRow>(
      'SELECT id, title, created_at, last_message_at FROM api_chat_sessions WHERE workspace_id = ? AND id NOT LIKE ? ORDER BY last_message_at DESC',
      workspaceId, `${MAIN_DB_PREFIX}%`,
    );
    for (const r of rows) {
      sessions.push({
        id: r.id,
        title: r.title,
        subtitle: r.last_message_at || r.created_at,
        createdAt: r.created_at,
        lastMessageAt: r.last_message_at,
        isMain: false,
      });
    }

    if (mainKey) {
      const chatId = parseTelegramChatIdFromMainKey(mainKey);
      const currentAuditId = await this.getCurrentTelegramAuditSessionId(workspaceId);
      if (chatId) {
        const auditSessions = await this.ctx.auditLog.getTelegramChatAuditSessions(workspaceId, chatId, 50);
        const telegramSessions: Array<Record<string, unknown>> = [];
        for (const as of auditSessions) {
          const firstMsg = await this.ctx.auditLog.getSessionFirstUserMessage(as.sessionId);
          const isCurrent = as.sessionId === currentAuditId;
          telegramSessions.push({
            id: `${TG_ARCHIVE_PREFIX}${as.sessionId}`,
            title: firstMsg ? titleFromFirstMessage(firstMsg) : 'Telegram session',
            subtitle: as.startedAt,
            createdAt: as.startedAt,
            lastMessageAt: as.lastActivityAt,
            isMain: false,
            isTelegramArchive: true,
            isTelegramCurrent: isCurrent,
            readOnly: true,
          });
        }
        telegramSessions.sort((a, b) => {
          if (a.isTelegramCurrent) return -1;
          if (b.isTelegramCurrent) return 1;
          return String(b.lastMessageAt).localeCompare(String(a.lastMessageAt));
        });
        sessions.push(...telegramSessions);
      }
    }

    return sessions;
  }

  async createSession(workspaceId: string, title?: string): Promise<{ id: string; title: string; createdAt: string }> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const sessionTitle = title?.trim() || 'New Chat';
    await this.ctx.db.run(
      'INSERT INTO api_chat_sessions (id, workspace_id, title, created_at, last_message_at) VALUES (?, ?, ?, ?, ?)',
      id, workspaceId, sessionTitle, now, now,
    );
    return { id, title: sessionTitle, createdAt: now };
  }

  async updateSession(workspaceId: string, sessionId: string, title: string): Promise<boolean> {
    if (sessionId === MAIN_SESSION_ID) return false;
    const result = await this.ctx.db.run(
      'UPDATE api_chat_sessions SET title = ? WHERE id = ? AND workspace_id = ?',
      title, sessionId, workspaceId,
    );
    return result.changes > 0;
  }

  async deleteSession(workspaceId: string, sessionId: string): Promise<boolean> {
    if (sessionId === MAIN_SESSION_ID || sessionId.startsWith(TG_ARCHIVE_PREFIX)) return false;
    await this.ctx.db.run('DELETE FROM api_chat_messages WHERE session_id = ?', sessionId);
    const result = await this.ctx.db.run(
      'DELETE FROM api_chat_sessions WHERE id = ? AND workspace_id = ?',
      sessionId, workspaceId,
    );
    return result.changes > 0;
  }

  private historyFromDispatcher(historyKey: string): ChatMessageRow[] {
    if (!this.ctx.dispatcher) return [];
    const messages: ChatMessageRow[] = [];
    for (const m of this.ctx.dispatcher.getHistory(historyKey)) {
      const ts = m.timestamp?.toISOString?.() ?? new Date().toISOString();
      if (m.role === 'user' && m.content) {
        messages.push({
          id: crypto.randomUUID(),
          role: 'user',
          content: sanitizeUserContent(String(m.content)),
          created_at: ts,
        });
      } else if (m.role === 'assistant' && m.injected && m.content) {
        messages.push({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: sanitizeUserContent(String(m.content)),
          created_at: ts,
        });
      } else if (m.role === 'assistant' && m.toolCalls?.length) {
        for (const tc of m.toolCalls) {
          if (tc.name === 'notify' && tc.arguments?.message) {
            messages.push({
              id: crypto.randomUUID(),
              role: 'assistant',
              content: sanitizeUserContent(String(tc.arguments.message)),
              created_at: ts,
            });
          }
        }
      }
    }
    return messages;
  }

  private normalizeMessageRow(row: ChatMessageRow): ChatMessageRow {
    const role = row.role === 'notification' ? 'assistant' : row.role;
    return {
      ...row,
      role,
      content: sanitizeUserContent(row.content),
    };
  }

  private mergeMessages(...groups: ChatMessageRow[][]): ChatMessageRow[] {
    const byId = new Map<string, ChatMessageRow>();
    for (const group of groups) {
      for (const row of group) {
        const normalized = this.normalizeMessageRow(row);
        if (!normalized.content.trim()) continue;
        byId.set(normalized.id, normalized);
      }
    }
    return [...byId.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  private auditEntriesToMessages(entries: AuditEntry[]): ChatMessageRow[] {
    const messages: ChatMessageRow[] = [];
    for (const e of entries) {
      if (e.type === 'user_msg' && e.data.content) {
        messages.push({
          id: e.id,
          role: 'user',
          content: sanitizeUserContent(String(e.data.content)),
          created_at: e.timestamp,
        });
      } else if (e.type === 'notify' && e.data.message && !e.data.suppressed) {
        if (e.data.delivered === false) continue;
        messages.push({
          id: e.id,
          role: 'assistant',
          content: sanitizeUserContent(String(e.data.message)),
          created_at: e.timestamp,
        });
      } else if (e.type === 'assistant_msg' && e.data.content && !e.data.notifyUsed) {
        messages.push({
          id: e.id,
          role: 'assistant',
          content: sanitizeUserContent(String(e.data.content)),
          created_at: e.timestamp,
        });
      }
    }
    return messages;
  }

  private async getMainSessionMessages(workspaceId: string, historyKey: string): Promise<ChatMessageRow[]> {
    const groups: ChatMessageRow[][] = [];

    if (this.ctx.dispatcher) {
      groups.push(this.historyFromDispatcher(historyKey));
    }

    const auditSessionId = await this.getCurrentTelegramAuditSessionId(workspaceId);
    if (auditSessionId) {
      const entries = await this.ctx.auditLog.getSession(auditSessionId, 0, 0, 'asc');
      groups.push(this.auditEntriesToMessages(entries));
    }

    const webAuditEntries = await this.ctx.auditLog.getSession(historyKey, 0, 0, 'asc');
    groups.push(this.auditEntriesToMessages(webAuditEntries.filter(e => e.channel === 'web')));

    const dbRows = await this.ctx.db.all<ChatMessageRow>(
      'SELECT id, role, content, created_at FROM api_chat_messages WHERE session_id = ? ORDER BY created_at ASC',
      mainDbSessionId(workspaceId),
    );
    groups.push(dbRows);

    return this.mergeMessages(...groups);
  }

  async getMessages(workspaceId: string, sessionId: string): Promise<ChatMessageRow[]> {
    const resolved = await this.resolveSession(workspaceId, sessionId);
    if (!resolved) return [];
    if (resolved.isMain) {
      return this.getMainSessionMessages(workspaceId, resolved.historyKey);
    }
    if (sessionId.startsWith(TG_ARCHIVE_PREFIX)) {
      const auditSessionId = sessionId.slice(TG_ARCHIVE_PREFIX.length);
      const entries = await this.ctx.auditLog.getSession(auditSessionId, 0, 0, 'asc');
      return this.mergeMessages(this.auditEntriesToMessages(entries));
    }
    const rows = await this.ctx.db.all<ChatMessageRow>(
      'SELECT id, role, content, created_at, attachments FROM api_chat_messages WHERE session_id = ? ORDER BY created_at ASC',
      sessionId,
    );
    return this.mergeMessages(rows);
  }

  private sessionBusyKey(workspaceId: string, sessionId: string): string {
    return `${workspaceId}:${sessionId}`;
  }

  async isSessionAgentBusy(workspaceId: string, sessionId: string, historyKey: string): Promise<boolean> {
    if (this.activeSessions.has(this.sessionBusyKey(workspaceId, sessionId))) return true;
    if (this.ctx.messageBus) {
      return this.ctx.messageBus.isSessionLocked(workspaceId, historyKey);
    }
    return false;
  }

  private async ensureMainDbSession(workspaceId: string): Promise<string> {
    const id = mainDbSessionId(workspaceId);
    const existing = await this.ctx.db.get('SELECT id FROM api_chat_sessions WHERE id = ?', id);
    if (!existing) {
      const now = new Date().toISOString();
      await this.ctx.db.run(
        'INSERT INTO api_chat_sessions (id, workspace_id, title, created_at, last_message_at) VALUES (?, ?, ?, ?, ?)',
        id, workspaceId, 'Main (Telegram)', now, now,
      );
    }
    return id;
  }

  private async persistChatMessage(sessionId: string, role: string, content: string): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const storedRole = role === 'notification' ? 'assistant' : role;
    await this.ctx.db.run(
      'INSERT INTO api_chat_messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
      id, sessionId, storedRole, content, now,
    );
    await this.ctx.db.run(
      'UPDATE api_chat_sessions SET last_message_at = ? WHERE id = ?',
      now, sessionId,
    );
    return id;
  }

  private async persistAgentMessage(
    workspaceId: string,
    sessionId: string,
    isMain: boolean,
    content: string,
  ): Promise<string> {
    const dbSessionId = isMain ? await this.ensureMainDbSession(workspaceId) : sessionId;
    return this.persistChatMessage(dbSessionId, 'assistant', content);
  }

  private async maybeAutoTitleSession(workspaceId: string, sessionId: string, content: string): Promise<string | null> {
    const row = await this.ctx.db.get<{ title: string }>(
      'SELECT title FROM api_chat_sessions WHERE id = ? AND workspace_id = ?',
      sessionId, workspaceId,
    );
    if (!row || (row.title !== 'New Chat' && row.title !== 'Chat')) return null;
    const title = titleFromFirstMessage(content);
    await this.ctx.db.run(
      'UPDATE api_chat_sessions SET title = ? WHERE id = ? AND workspace_id = ?',
      title, sessionId, workspaceId,
    );
    return title;
  }

  async respondApproval(approvalId: string, decision: string): Promise<void> {
    if (!this.ctx.messageBus) return;
    await this.ctx.messageBus.publish(`kora:approval:response:${approvalId}`, { decision });
  }

  handleWebSocket(
    ws: WebSocket,
    workspaceId: string,
    userId: string,
    sessionId: string,
    historyKey: string,
    isMain: boolean,
  ): void {
    const key = this.clientKey(workspaceId, sessionId);
    if (!this.streamClients.has(key)) this.streamClients.set(key, new Set());
    this.streamClients.get(key)!.add(ws);
    this.wsMeta.set(ws, { workspaceId, userId, sessionId, historyKey, isMain });

    const boundSessionId = sessionId;
    const isArchive = boundSessionId.startsWith(TG_ARCHIVE_PREFIX);
    Promise.all([
      this.getMessages(workspaceId, boundSessionId),
      this.isSessionAgentBusy(workspaceId, boundSessionId, historyKey),
    ]).then(([messages, agentBusy]) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const meta = this.wsMeta.get(ws);
      if (!meta || meta.sessionId !== boundSessionId) return;
      this.sendJson(ws, {
        type: 'connected',
        sessionId: boundSessionId,
        messages,
        agentBusy: !isArchive && agentBusy,
        readOnly: isArchive,
      });
    }).catch(err => {
      this.sendJson(ws, { type: 'error', error: (err as Error).message });
    });

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'reply') {
          const pending = this.pendingReplies.get(ws);
          if (pending) {
            clearTimeout(pending.timer);
            pending.resolver(msg.content || null);
            this.pendingReplies.delete(ws);
          }
          return;
        }
        if (msg.type === 'approval' && msg.approvalId && msg.decision) {
          await this.respondApproval(String(msg.approvalId), String(msg.decision));
          return;
        }
        if (msg.type === 'message' && msg.content) {
          if (sessionId.startsWith(TG_ARCHIVE_PREFIX)) {
            this.sendJson(ws, { type: 'error', error: 'This Telegram session is read-only' });
            return;
          }
          const attachments = this.resolveAttachments(workspaceId, msg.attachments);
          await this.processMessage(ws, workspaceId, userId, sessionId, historyKey, isMain, String(msg.content), attachments);
        }
      } catch (err) {
        this.sendJson(ws, { type: 'error', error: (err as Error).message });
      }
    });

    ws.on('close', () => {
      this.streamClients.get(key)?.delete(ws);
      this.wsMeta.delete(ws);
      const pending = this.pendingReplies.get(ws);
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolver(null);
        this.pendingReplies.delete(ws);
      }
    });
  }

  private resolveAttachments(workspaceId: string, raw?: unknown): EventAttachment[] | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const attachments: EventAttachment[] = [];
    for (const item of raw) {
      const rel = typeof item === 'string' ? item : String((item as { path?: string }).path || '');
      if (!rel) continue;
      const abs = resolveWorkFilePath(this.ctx.config, workspaceId, rel);
      if (!abs || !fs.existsSync(abs)) continue;
      const mimeType = typeof item === 'object' && item && 'mimeType' in item
        ? String((item as { mimeType?: string }).mimeType || '')
        : undefined;
      const isImage = mimeType?.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(abs);
      attachments.push({
        type: isImage ? 'photo' : 'document',
        fileId: rel,
        fileName: path.basename(abs),
        mimeType,
        localPath: abs,
      });
    }
    return attachments.length > 0 ? attachments : undefined;
  }

  private async processMessage(
    ws: WebSocket,
    workspaceId: string,
    userId: string,
    sessionId: string,
    historyKey: string,
    isMain: boolean,
    content: string,
    attachments?: EventAttachment[],
  ): Promise<void> {
    if (await this.isSessionAgentBusy(workspaceId, sessionId, historyKey)) {
      this.sendJson(ws, { type: 'agent_busy', active: true });
      return;
    }

    const userMsgId = crypto.randomUUID();
    const now = new Date().toISOString();

    const attachmentsJson = attachments?.length
      ? JSON.stringify(attachments.map(a => ({
        name: a.fileName || path.basename(a.fileId || a.localPath || 'file'),
        path: a.fileId || a.localPath,
      })))
      : null;
    const displayContent = content.trim() || (attachments?.length ? '' : content);

    if (!isMain) {
      await this.ctx.db.run(
        'INSERT INTO api_chat_messages (id, session_id, role, content, created_at, attachments) VALUES (?, ?, ?, ?, ?, ?)',
        userMsgId, sessionId, 'user', displayContent, now, attachmentsJson,
      );
      await this.ctx.db.run(
        'UPDATE api_chat_sessions SET last_message_at = ? WHERE id = ?',
        now, sessionId,
      );
      const newTitle = await this.maybeAutoTitleSession(workspaceId, sessionId, content);
      if (newTitle) {
        this.sendJson(ws, { type: 'session_title', sessionId, title: newTitle, subtitle: now });
      }
    }

    this.sendJson(ws, {
      type: 'user_message',
      id: userMsgId,
      content: displayContent,
      created_at: now,
      attachments: attachmentsJson ? JSON.parse(attachmentsJson) : undefined,
    });
    this.activeSessions.add(this.sessionBusyKey(workspaceId, sessionId));
    this.sendJson(ws, { type: 'agent_busy', active: true });
    this.sendJson(ws, { type: 'set_typing', active: true });

    if (this.ctx.messageBus && !this.ctx.dispatcher) {
      await this.processMessageMultiUser(ws, workspaceId, userId, sessionId, historyKey, isMain, content, attachments);
      return;
    }

    if (!this.ctx.dispatcher) {
      this.finishAgentTurn(ws, workspaceId, sessionId);
      this.sendJson(ws, { type: 'error', error: 'Agent not available' });
      return;
    }

    await this.processMessageMono(ws, workspaceId, userId, sessionId, historyKey, isMain, content, attachments);
  }

  private finishAgentTurn(ws: WebSocket, workspaceId: string, sessionId: string): void {
    this.activeSessions.delete(this.sessionBusyKey(workspaceId, sessionId));
    this.sendJson(ws, { type: 'agent_busy', active: false });
    this.sendJson(ws, { type: 'set_typing', active: false });
    this.sendJson(ws, { type: 'tool_status', tool: '', phase: 'end' });
  }

  private async processMessageMono(
    ws: WebSocket,
    workspaceId: string,
    userId: string,
    sessionId: string,
    historyKey: string,
    isMain: boolean,
    content: string,
    attachments?: EventAttachment[],
  ): Promise<void> {
    const collectedNotifications: string[] = [];
    const identityId = `portal:${userId}`;

    const event: IncomingEvent = {
      channel: 'web',
      identityId,
      type: 'message',
      content,
      attachments,
      metadata: {
        sessionId: isMain ? historyKey : `api:${sessionId}`,
        historyKey,
        workspaceId,
      },
      sendInterimMessage: async (text: string) => {
        const clean = sanitizeUserContent(text);
        if (!clean) return;
        collectedNotifications.push(clean);
        const now = new Date().toISOString();
        const msgId = await this.persistAgentMessage(workspaceId, sessionId, isMain, clean);
        this.sendJson(ws, { type: 'assistant_message', id: msgId, content: clean, created_at: now });
      },
      sendFile: async (filePath: string, options?: { caption?: string; type?: 'photo' | 'document' }) => {
        try {
          const data = fs.readFileSync(filePath).toString('base64');
          this.sendJson(ws, {
            type: 'file',
            fileName: path.basename(filePath),
            data,
            caption: options?.caption,
            fileType: options?.type || 'document',
          });
        } catch { /* best effort */ }
      },
      sendToolStatus: (tool: string, phase: 'start' | 'end') => {
        this.sendJson(ws, { type: 'tool_status', tool, phase });
      },
      setTyping: (active: boolean) => {
        this.sendJson(ws, { type: 'set_typing', active });
      },
      waitForReply: (timeoutMs: number) => {
        return new Promise<IncomingEvent | null>((resolve) => {
          if (ws.readyState !== WebSocket.OPEN) { resolve(null); return; }
          this.sendJson(ws, { type: 'reply_requested', timeoutMs });
          const timer = setTimeout(() => {
            this.pendingReplies.delete(ws);
            resolve(null);
          }, timeoutMs);
          this.pendingReplies.set(ws, {
            resolver: (reply: string | null) => {
              if (!reply) { resolve(null); return; }
              resolve({ channel: 'web', identityId, type: 'message', content: reply });
            },
            timer,
          });
        });
      },
    };

    try {
      const response = await this.ctx.dispatcher!.handleIncomingEvent(event);
      const fromNotify = collectedNotifications.join('\n\n');
      const responseContent = sanitizeUserContent((response.content || '').trim());
      const onlyNotify = !responseContent && collectedNotifications.length > 0;
      const assistantContent = responseContent || (onlyNotify ? '' : fromNotify);

      if (assistantContent && !onlyNotify) {
        const assistantNow = new Date().toISOString();
        const assistantMsgId = await this.persistAgentMessage(workspaceId, sessionId, isMain, assistantContent);
        this.sendJson(ws, {
          type: 'assistant_message',
          id: assistantMsgId,
          content: assistantContent,
          created_at: assistantNow,
        });
      }
      this.finishAgentTurn(ws, workspaceId, sessionId);
      this.sendJson(ws, { type: 'done' });
    } catch (err) {
      this.finishAgentTurn(ws, workspaceId, sessionId);
      this.sendJson(ws, { type: 'error', error: (err as Error).message });
    }
  }

  private async processMessageMultiUser(
    ws: WebSocket,
    workspaceId: string,
    userId: string,
    sessionId: string,
    historyKey: string,
    isMain: boolean,
    content: string,
    attachments?: EventAttachment[],
  ): Promise<void> {
    const bus = this.ctx.messageBus!;
    const identityId = `portal:${userId}`;

    const serializable: IncomingEvent = {
      channel: 'web',
      identityId,
      type: 'message',
      content,
      attachments,
      metadata: {
        sessionId: isMain ? historyKey : `api:${sessionId}`,
        historyKey,
        workspaceId,
      },
    };

    const queuedEvent = createQueuedEvent(workspaceId, serializable);
    const interimChannel = queuedEvent.replyChannel.replace(/^reply:/, 'interim:');
    const jobKey = queuedEvent.id;
    this.activeJobs.set(jobKey, { interimChannel, replyChannel: queuedEvent.replyChannel });

    const onInterim = async (data: unknown) => {
      const msg = data as {
        type: string;
        text?: string;
        active?: boolean;
        path?: string;
        caption?: string;
        fileType?: string;
        tool?: string;
        phase?: 'start' | 'end';
      };
      if (msg.type === 'interim' && msg.text) {
        const clean = sanitizeUserContent(msg.text);
        if (!clean) return;
        const now = new Date().toISOString();
        const msgId = await this.persistAgentMessage(workspaceId, sessionId, isMain, clean);
        this.sendJson(ws, { type: 'assistant_message', id: msgId, content: clean, created_at: now });
      } else if (msg.type === 'tool_status' && msg.tool) {
        this.sendJson(ws, { type: 'tool_status', tool: msg.tool, phase: msg.phase });
      } else if (msg.type === 'typing') {
        this.sendJson(ws, { type: 'set_typing', active: msg.active !== false });
      } else if (msg.type === 'file' && msg.path) {
        try {
          const data = fs.readFileSync(msg.path).toString('base64');
          this.sendJson(ws, {
            type: 'file',
            fileName: path.basename(msg.path),
            data,
            caption: msg.caption,
            fileType: msg.fileType || 'document',
          });
        } catch { /* ignore */ }
      }
    };

    const cleanup = async () => {
      await bus.unsubscribe(interimChannel).catch(() => { });
      await bus.unsubscribe(queuedEvent.replyChannel).catch(() => { });
      this.activeJobs.delete(jobKey);
    };

    await bus.subscribe(interimChannel, onInterim);
    await bus.subscribe(queuedEvent.replyChannel, async (data: unknown) => {
      await cleanup();
      const reply = data as OutgoingEvent;
      const assistantContent = sanitizeUserContent((reply?.content || '').trim());

      if (assistantContent) {
        const assistantNow = new Date().toISOString();
        const assistantMsgId = await this.persistAgentMessage(workspaceId, sessionId, isMain, assistantContent);
        this.sendJson(ws, {
          type: 'assistant_message',
          id: assistantMsgId,
          content: assistantContent,
          created_at: assistantNow,
        });
        if (isMain) {
          await bus.publish(`kora:ws:notify:${workspaceId}`, { text: assistantContent });
        }
      }

      this.finishAgentTurn(ws, workspaceId, sessionId);
      this.sendJson(ws, { type: 'done' });
    });

    try {
      await bus.enqueue(JOB_QUEUE, queuedEvent);
    } catch (err) {
      await cleanup();
      this.finishAgentTurn(ws, workspaceId, sessionId);
      this.sendJson(ws, { type: 'error', error: (err as Error).message });
    }
  }
}
