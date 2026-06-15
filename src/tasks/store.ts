import type { IAsyncDatabase } from '../core/async-database.js';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../core/logger.js';
import type { ScheduledTask } from '../core/types.js';

export interface TaskLog {
  id: number;
  taskId: string;
  startedAt: Date;
  finishedAt: Date;
  status: string;
  output: string;
  error?: string;
}

interface TaskRow {
  id: string;
  workspace_id: string;
  name: string;
  cron_expression: string;
  agent_id: string;
  skill_name: string | null;
  prompt: string | null;
  enabled: number;
  last_run: string | null;
  next_run: string | null;
  created_at: string;
}

interface TaskLogRow {
  id: number;
  task_id: string;
  started_at: string;
  finished_at: string;
  status: string;
  output: string;
  error: string | null;
}

function rowToTask(row: TaskRow): ScheduledTask {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    cronExpression: row.cron_expression,
    agentId: row.agent_id,
    skillName: row.skill_name ?? undefined,
    prompt: row.prompt ?? undefined,
    enabled: row.enabled === 1,
    lastRun: row.last_run ? new Date(row.last_run) : null,
    nextRun: row.next_run ? new Date(row.next_run) : null,
    createdAt: new Date(row.created_at),
  };
}

function rowToTaskLog(row: TaskLogRow): TaskLog {
  return {
    id: row.id,
    taskId: row.task_id,
    startedAt: new Date(row.started_at),
    finishedAt: new Date(row.finished_at),
    status: row.status,
    output: row.output,
    error: row.error ?? undefined,
  };
}

export class TaskStore {
  private db: IAsyncDatabase;

  constructor(db: IAsyncDatabase) {
    this.db = db;
  }

  async initialize(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        cron_expression TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        skill_name TEXT,
        prompt TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run TEXT,
        next_run TEXT,
        created_at TEXT NOT NULL
      )
    `);

    const idCol = this.db.dialect === 'postgres'
      ? 'id SERIAL PRIMARY KEY'
      : 'id INTEGER PRIMARY KEY AUTOINCREMENT';
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_logs (
        ${idCol},
        task_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        status TEXT NOT NULL,
        output TEXT NOT NULL,
        error TEXT,
        FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE
      )
    `);

    logger.info('task-store', 'Task tables initialized');
  }

  async create(task: Omit<ScheduledTask, 'lastRun' | 'nextRun' | 'createdAt'>): Promise<ScheduledTask> {
    const id = task.id || uuidv4();
    const now = new Date().toISOString();

    await this.db.run(`
      INSERT INTO scheduled_tasks (id, workspace_id, name, cron_expression, agent_id, skill_name, prompt, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      id,
      task.workspaceId,
      task.name,
      task.cronExpression,
      task.agentId,
      task.skillName ?? null,
      task.prompt ?? null,
      task.enabled ? 1 : 0,
      now,
    );

    logger.info('task-store', `Created task "${task.name}" (${id})`);
    return (await this.get(id))!;
  }

  async get(id: string): Promise<ScheduledTask | null> {
    const row = await this.db.get<TaskRow>(
      'SELECT * FROM scheduled_tasks WHERE id = ?', id,
    );

    if (row) return rowToTask(row);

    if (id.length >= 8) {
      const prefixRow = await this.db.get<TaskRow>(
        'SELECT * FROM scheduled_tasks WHERE id LIKE ? LIMIT 1', `${id}%`,
      );

      if (prefixRow) return rowToTask(prefixRow);
    }

    return null;
  }

  async list(workspaceId: string): Promise<ScheduledTask[]> {
    const rows = await this.db.all<TaskRow>(
      'SELECT * FROM scheduled_tasks WHERE workspace_id = ? ORDER BY created_at DESC', workspaceId,
    );

    return rows.map(rowToTask);
  }

  async listAll(): Promise<ScheduledTask[]> {
    const rows = await this.db.all<TaskRow>(
      'SELECT * FROM scheduled_tasks ORDER BY created_at DESC',
    );

    return rows.map(rowToTask);
  }

  async update(id: string, updates: Partial<ScheduledTask>): Promise<void> {
    const fields: string[] = [];
    const values: unknown[] = [];

    if (updates.workspaceId !== undefined) { fields.push('workspace_id = ?'); values.push(updates.workspaceId); }
    if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
    if (updates.cronExpression !== undefined) { fields.push('cron_expression = ?'); values.push(updates.cronExpression); }
    if (updates.agentId !== undefined) { fields.push('agent_id = ?'); values.push(updates.agentId); }
    if (updates.skillName !== undefined) { fields.push('skill_name = ?'); values.push(updates.skillName); }
    if (updates.prompt !== undefined) { fields.push('prompt = ?'); values.push(updates.prompt); }
    if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled ? 1 : 0); }
    if (updates.lastRun !== undefined) { fields.push('last_run = ?'); values.push(updates.lastRun?.toISOString() ?? null); }
    if (updates.nextRun !== undefined) { fields.push('next_run = ?'); values.push(updates.nextRun?.toISOString() ?? null); }

    if (fields.length === 0) return;

    values.push(id);
    await this.db.run(`UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`, ...values);
    logger.debug('task-store', `Updated task ${id}: ${fields.map(f => f.split(' ')[0]).join(', ')}`);
  }

  async delete(id: string): Promise<void> {
    await this.db.run('DELETE FROM scheduled_tasks WHERE id = ?', id);
    logger.info('task-store', `Deleted task ${id}`);
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    await this.db.run('UPDATE scheduled_tasks SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id);
    logger.info('task-store', `Task ${id} ${enabled ? 'enabled' : 'disabled'}`);
  }

  async logExecution(taskId: string, status: string, output: string, error?: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(`
      INSERT INTO task_logs (task_id, started_at, finished_at, status, output, error)
      VALUES (?, ?, ?, ?, ?, ?)
    `, taskId, now, now, status, output, error ?? null);

    logger.debug('task-store', `Logged execution for task ${taskId}: ${status}`);
  }

  async getTaskLogs(taskId: string, limit: number = 50): Promise<TaskLog[]> {
    const rows = await this.db.all<TaskLogRow>(
      'SELECT * FROM task_logs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?', taskId, limit,
    );

    return rows.map(rowToTaskLog);
  }
}
