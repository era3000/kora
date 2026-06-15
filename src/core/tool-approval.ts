import type { IAsyncDatabase } from './async-database.js';
import { v4 as uuidv4 } from 'uuid';
import { logger } from './logger.js';

const SCOPE = 'tool-approval';
const APPROVAL_TIMEOUT_MS = 120_000;
const INTERNAL_APPROVAL_TIMEOUT_MS = 300_000;

export type ApprovalDecision = 'allow_once' | 'allow_always' | 'deny_once' | 'deny_always';

export type ApprovalDecisionReason =
  | 'unlimited_mode'
  | 'standing_allow'
  | 'standing_deny'
  | 'no_notifier'
  | 'notifier_error'
  | 'timeout'
  | 'user';

export interface ApprovalOutcome {
  decision: ApprovalDecision;
  reason: ApprovalDecisionReason;
}

export interface ApprovalRequest {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  channel: string;
  identityId: string;
  workspaceId: string;
  timestamp: number;
}

interface PendingApproval extends ApprovalRequest {
  resolve: (outcome: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type ApprovalNotifier = (request: ApprovalRequest) => Promise<void>;

const SENSITIVE_TOOLS = new Set([
  'shell_exec',
  'mcp_install',
  'mcp_remove',
  'settings_update',
  'agent_prompt_write',
  'mail_delegation_send',
  'mail_delegation_reply',
  'calendar_create_event',
  'calendar_delete_event',
  'calendar_respond_to_event',
  'calendar_suggest_time',
  'calendar_update_event',
]);


const DANGEROUS_SHELL_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+|.*\s+)\//, // rm -rf / variants
  /\bmkfs\b/,
  /\bdd\s+.*of=\/dev\//,
  /\b(shutdown|reboot|poweroff|halt|init\s+0)\b/,
  />\s*\/dev\/sd[a-z]/,
  /\bcurl\b.*\|\s*(ba)?sh/,
  /\bwget\b.*\|\s*(ba)?sh/,
  /\bchmod\s+777\s+\//,
  /\bchown\s+.*\s+\//,
  /:(){ :|:& };:/,  // fork bomb
  /\beval\b.*\$\(/,
];

export class ToolApprovalManager {
  private db: IAsyncDatabase;
  private pending: Map<string, PendingApproval> = new Map();
  private notifier: ApprovalNotifier | null = null;
  private _unlimitedMode = false;

  constructor(db: IAsyncDatabase) {
    this.db = db;
  }

  get unlimitedMode(): boolean {
    return this._unlimitedMode;
  }

  setUnlimitedMode(enabled: boolean): void {
    this._unlimitedMode = enabled;
    if (enabled) {
      logger.warn(SCOPE, 'UNLIMITED MODE ACTIVATED — all tool approvals bypassed. This is a security risk.');
    } else {
      logger.info(SCOPE, 'Unlimited mode deactivated — tool approvals re-enabled.');
    }
  }

  async initialize(): Promise<void> {
    const idCol = this.db.dialect === 'postgres'
      ? 'id SERIAL PRIMARY KEY'
      : 'id INTEGER PRIMARY KEY AUTOINCREMENT';
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS tool_approvals (
        ${idCol},
        workspace_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        decision TEXT NOT NULL,
        args_summary TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(workspace_id, tool_name, decision)
      )
    `);
  }

  setNotifier(notifier: ApprovalNotifier): void {
    this.notifier = notifier;
  }

  isSensitive(toolName: string): boolean {
    return SENSITIVE_TOOLS.has(toolName);
  }

  isBlockedCommand(command: string): { blocked: boolean; reason?: string } {
    for (const pattern of DANGEROUS_SHELL_PATTERNS) {
      if (pattern.test(command)) {
        return { blocked: true, reason: `Blocked dangerous pattern: ${pattern.source}` };
      }
    }
    return { blocked: false };
  }

  async hasStandingApproval(toolName: string, workspaceId: string): Promise<boolean> {
    const row = await this.db.get<{ decision: string }>(
      `SELECT decision FROM tool_approvals
         WHERE workspace_id = ? AND tool_name = ? AND decision = 'allow_always'
         LIMIT 1`,
      workspaceId,
      toolName,
    );

    return !!row;
  }

  async isAlwaysDenied(toolName: string, workspaceId: string): Promise<boolean> {
    const row = await this.db.get<{ decision: string }>(
      `SELECT decision FROM tool_approvals
         WHERE workspace_id = ? AND tool_name = ? AND decision = 'deny_always'
         LIMIT 1`,
      workspaceId,
      toolName,
    );

    return !!row;
  }

  async requestApproval(
    toolName: string,
    args: Record<string, unknown>,
    channel: string,
    identityId: string,
    workspaceId: string,
  ): Promise<ApprovalOutcome> {
    if (this._unlimitedMode) {
      logger.debug(SCOPE, `Unlimited mode: auto-approving "${toolName}"`);
      return { decision: 'allow_once', reason: 'unlimited_mode' };
    }

    if (await this.isAlwaysDenied(toolName, workspaceId)) {
      logger.info(SCOPE, `Tool "${toolName}" permanently denied for workspace ${workspaceId}`);
      return { decision: 'deny_always', reason: 'standing_deny' };
    }

    const isInternal = channel === 'internal';

    if (await this.hasStandingApproval(toolName, workspaceId)) {
      logger.debug(SCOPE, `Standing approval found for "${toolName}" in workspace ${workspaceId} (channel=${channel})`);
      return { decision: 'allow_always', reason: 'standing_allow' };
    }

    if (!this.notifier) {
      logger.warn(SCOPE, `No notifier set — cannot request approval for "${toolName}" (channel=${channel}, identity=${identityId}). Tool denied.`);
      return { decision: 'deny_once', reason: 'no_notifier' };
    }

    const timeout = isInternal ? INTERNAL_APPROVAL_TIMEOUT_MS : APPROVAL_TIMEOUT_MS;
    const timeoutLabel = isInternal ? '5min' : '2min';

    logger.info(SCOPE, `Requesting approval for "${toolName}" (channel=${channel}, identity=${identityId}, timeout=${timeoutLabel})`);

    const id = uuidv4();
    const request: ApprovalRequest = {
      id,
      toolName,
      args,
      channel,
      identityId,
      workspaceId,
      timestamp: Date.now(),
    };

    return new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        logger.warn(SCOPE, `Approval timed out for "${toolName}" after ${timeoutLabel} (${id}) — denied`);
        resolve({ decision: 'deny_once', reason: 'timeout' });
      }, timeout);

      this.pending.set(id, { ...request, resolve, timer });

      this.notifier!(request).catch((err) => {
        logger.error(SCOPE, `Failed to send approval request for "${toolName}": ${(err as Error).message}`);
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ decision: 'deny_once', reason: 'notifier_error' });
      });
    });
  }

  async resolveApproval(id: string, decision: ApprovalDecision): Promise<boolean> {
    const pending = this.pending.get(id);
    if (!pending) {
      logger.warn(SCOPE, `No pending approval with id ${id}`);
      return false;
    }

    clearTimeout(pending.timer);
    this.pending.delete(id);

    if (decision === 'allow_always' || decision === 'deny_always') {
      await this.storeDecision(pending.workspaceId, pending.toolName, decision);
    }

    logger.info(SCOPE, `Approval "${decision}" for "${pending.toolName}" (${id})`);
    pending.resolve({ decision, reason: 'user' });
    return true;
  }

  private async storeDecision(workspaceId: string, toolName: string, decision: string): Promise<void> {
    const now = this.db.dialect === 'postgres' ? 'NOW()' : "datetime('now')";
    const sql = this.db.dialect === 'postgres'
      ? `INSERT INTO tool_approvals (workspace_id, tool_name, decision, created_at)
         VALUES (?, ?, ?, ${now})
         ON CONFLICT (workspace_id, tool_name, decision) DO UPDATE SET created_at = EXCLUDED.created_at`
      : `INSERT OR REPLACE INTO tool_approvals (workspace_id, tool_name, decision, created_at)
         VALUES (?, ?, ?, ${now})`;
    await this.db.run(sql, workspaceId, toolName, decision);
  }

  async revokeApproval(toolName: string, workspaceId: string): Promise<void> {
    await this.db.run(
      `DELETE FROM tool_approvals WHERE workspace_id = ? AND tool_name = ?`,
      workspaceId,
      toolName,
    );
    logger.info(SCOPE, `Revoked all approvals for "${toolName}" in workspace ${workspaceId}`);
  }

  async listApprovals(workspaceId: string): Promise<Array<{ toolName: string; decision: string; createdAt: string }>> {
    const rows = await this.db.all<{ tool_name: string; decision: string; created_at: string }>(
      `SELECT tool_name, decision, created_at FROM tool_approvals WHERE workspace_id = ? ORDER BY created_at DESC`,
      workspaceId,
    );

    return rows.map((r) => ({
      toolName: r.tool_name,
      decision: r.decision,
      createdAt: r.created_at,
    }));
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  static getSensitiveTools(): string[] {
    return [...SENSITIVE_TOOLS];
  }
}
