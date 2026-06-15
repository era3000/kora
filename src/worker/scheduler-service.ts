/**
 * Standalone scheduler + heartbeat service.
 *
 * Runs cron jobs and heartbeats, enqueuing events to the Redis job queue.
 */

import { createHash } from 'node:crypto';
import { getConfig } from '../core/config.js';
import { logger } from '../core/logger.js';
import { DatabaseManager } from '../core/database.js';
import { WorkspaceManager } from '../core/workspace.js';
import { IdentityManager } from '../core/identity.js';
import { UserManager } from '../core/user.js';
import { TaskStore } from '../tasks/store.js';
import { TaskScheduler } from '../tasks/scheduler.js';
import { Heartbeat } from '../core/heartbeat.js';
import { createMessageBus, createQueuedEvent } from '../core/message-bus.js';
import type { ScheduledTask, Workspace } from '../core/types.js';

const SCOPE = 'scheduler-service';
const JOB_QUEUE = 'kora:agent:jobs';
const TASK_RELOAD_CHANNEL = 'kora:scheduler:reload';

function stableSessionId(key: string): string {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export async function startSchedulerService(): Promise<void> {
  const config = getConfig();
  if (!config.isConfigured()) {
    logger.error(SCOPE, 'Kora is not configured.');
    process.exit(1);
  }

  const settings = config.loadSettings();
  logger.setLevel(settings.logLevel);

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) { logger.error(SCOPE, 'DATABASE_URL required'); process.exit(1); }

  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) { logger.error(SCOPE, 'REDIS_URL required'); process.exit(1); }

  const database = new DatabaseManager(databaseUrl);
  await database.enablePostgres();

  const bus = await createMessageBus(redisUrl);

  const workspaceManager = new WorkspaceManager(database.async, config);
  const identityManager = new IdentityManager(database.async);
  const userManager = new UserManager(database.async);
  const billingEnabled = !!settings.billing?.enabled;

  const taskStore = new TaskStore(database.async);
  await taskStore.initialize();
  const scheduler = new TaskScheduler(taskStore);

  const taskHandler = async (task: ScheduledTask) => {
    const taskSessionKey = `task:${task.id}`;
    const event = createQueuedEvent(task.workspaceId, {
      type: 'command',
      content: task.prompt || '',
      channel: 'scheduler',
      identityId: `scheduler:${task.id}`,
      metadata: {
        taskId: task.id,
        taskName: task.name,
        historyKey: taskSessionKey,
        sessionId: stableSessionId(taskSessionKey),
        workspaceId: task.workspaceId,
      },
    });
    await bus.enqueue(JOB_QUEUE, event);
  };

  await scheduler.start(taskHandler);
  logger.info(SCOPE, 'Task scheduler started');

  const heartbeatSettings = settings.heartbeat || { enabled: true, intervalMinutes: 5 };
  const heartbeat = new Heartbeat(config, {
    enabled: heartbeatSettings.enabled !== false,
    intervalMs: (heartbeatSettings.intervalMinutes || 5) * 60 * 1000,
  });

  if (heartbeatSettings.enabled !== false) {
    heartbeat.setHandler(async (_prompt: string) => {
      const workspaces = await workspaceManager.list();
      const eligible = await filterEligibleWorkspaces(
        workspaces, workspaceManager, identityManager, userManager, billingEnabled,
      );
      if (eligible.length === 0) {
        logger.info(SCOPE, 'Heartbeat: no eligible workspaces, skipping');
        return null;
      }
      let enqueued = 0;
      for (const ws of eligible) {
        const hbKey = `heartbeat:${ws.id}`;
        if (await bus.isSessionLocked(ws.id, hbKey)) {
          logger.debug(SCOPE, `Heartbeat skip: ws=${ws.id} (heartbeat session busy)`);
          continue;
        }
        const event = createQueuedEvent(ws.id, {
          type: 'command',
          content: _prompt || 'heartbeat',
          channel: 'internal',
          identityId: `system:heartbeat:${ws.id}`,
          metadata: { historyKey: hbKey, sessionId: stableSessionId(hbKey), workspaceId: ws.id },
        });
        await bus.enqueue(JOB_QUEUE, event);
        enqueued++;
      }
      logger.info(SCOPE, `Heartbeat: enqueued ${enqueued}/${eligible.length} eligible workspace(s)`);
      return null;
    });
    heartbeat.start();
    logger.info(SCOPE, `Heartbeat started (every ${heartbeatSettings.intervalMinutes || 5}min)`);
  }

  await bus.subscribe(TASK_RELOAD_CHANNEL, async () => {
    logger.info(SCOPE, 'Received task reload signal — reloading tasks from DB');
    await scheduler.start(taskHandler);
  });

  await bus.subscribe('kora:scheduler:run', async (data: unknown) => {
    const { taskId } = data as { taskId?: string };
    if (taskId) {
      logger.info(SCOPE, `Manual run request for task ${taskId}`);
      scheduler.runNow(taskId, taskHandler).catch(err =>
        logger.error(SCOPE, `Manual run failed: ${(err as Error).message}`));
    }
  });

  logger.info(SCOPE, 'Scheduler service started');

  const shutdown = async () => {
    logger.info(SCOPE, 'Shutting down scheduler service...');
    heartbeat.stop();
    scheduler.stop();
    await bus.close();
    await database.closeAsync();
  };

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());

  await new Promise(() => {});
}

async function filterEligibleWorkspaces(
  workspaces: Workspace[],
  workspaceManager: WorkspaceManager,
  identityManager: IdentityManager,
  userManager: UserManager,
  billingEnabled: boolean,
): Promise<Workspace[]> {
  const eligible: Workspace[] = [];
  for (const ws of workspaces) {
    if (ws.isDefault) continue;

    const identities = await identityManager.getByWorkspace(ws.id);
    if (!ws.ownerUserId && identities.length === 0) {
      logger.debug(SCOPE, `Heartbeat skip: ws=${ws.id} (orphan — no owner, no identities)`);
      continue;
    }

    if (ws.ownerUserId) {
      const owner = await userManager.getById(ws.ownerUserId);
      if (!owner) {
        logger.debug(SCOPE, `Heartbeat skip: ws=${ws.id} (owner ${ws.ownerUserId} not found)`);
        continue;
      }
      if (owner.status === 'suspended') {
        logger.debug(SCOPE, `Heartbeat skip: ws=${ws.id} (owner suspended)`);
        continue;
      }
      if (billingEnabled && owner.subscriptionStatus !== 'active') {
        logger.debug(SCOPE, `Heartbeat skip: ws=${ws.id} (no active subscription)`);
        continue;
      }
    }

    eligible.push(ws);
  }
  return eligible;
}
