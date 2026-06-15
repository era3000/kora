import type { IAsyncDatabase } from '../core/async-database.js';
import { logger } from '../core/logger.js';

type Decision = 'allow' | 'deny' | 'ask';

export class PermissionManager {
  private db: IAsyncDatabase;

  constructor(db: IAsyncDatabase) {
    this.db = db;
  }

  async check(workspaceId: string, skillName: string, permission: string): Promise<Decision> {
    const row = await this.db.get<{ decision: string }>(
      `SELECT decision FROM permission_decisions
         WHERE workspace_id = ? AND skill_name = ? AND permission = ?
         ORDER BY created_at DESC LIMIT 1`,
      workspaceId,
      skillName,
      permission,
    );

    if (!row) {
      logger.debug('permissions', `No decision found for ${skillName}:${permission} in workspace ${workspaceId}`);
      return 'ask';
    }

    return row.decision as Decision;
  }

  async grant(workspaceId: string, skillName: string, permission: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO permission_decisions (workspace_id, skill_name, permission, decision, created_at)
         VALUES (?, ?, ?, 'allow', ?)`,
      workspaceId, skillName, permission, now,
    );
    logger.info('permissions', `Granted "${permission}" to skill "${skillName}" in workspace ${workspaceId}`);
  }

  async deny(workspaceId: string, skillName: string, permission: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO permission_decisions (workspace_id, skill_name, permission, decision, created_at)
         VALUES (?, ?, ?, 'deny', ?)`,
      workspaceId, skillName, permission, now,
    );
    logger.info('permissions', `Denied "${permission}" to skill "${skillName}" in workspace ${workspaceId}`);
  }

  async getPendingRequests(workspaceId: string): Promise<Array<{ skillName: string; permission: string }>> {
    const rows = await this.db.all<{ skill_name: string; permission: string }>(
      `SELECT DISTINCT skill_name, permission FROM permission_decisions
         WHERE workspace_id = ?
         GROUP BY skill_name, permission
         HAVING MAX(created_at) = (
           SELECT MAX(created_at) FROM permission_decisions pd2
           WHERE pd2.workspace_id = permission_decisions.workspace_id
             AND pd2.skill_name = permission_decisions.skill_name
             AND pd2.permission = permission_decisions.permission
         ) AND decision = 'ask'`,
      workspaceId,
    );

    return rows.map((r) => ({
      skillName: r.skill_name,
      permission: r.permission,
    }));
  }
}
