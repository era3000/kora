/**
 * Web-only startup for multi-user Docker deployments.
 *
 * Initializes: database, audit log, admin auth, user/workspace/identity
 * managers, billing, web admin panel, user portal, and API.
 *
 * Does NOT start: channels (Telegram, email, MQTT), scheduler, heartbeat,
 * inline dispatcher, or tool execution. Those run as separate containers
 * via `kora channel`, `kora scheduler`, and `kora worker`.
 */

import path from 'node:path';
import fs from 'node:fs';
import chalk from 'chalk';
import { getConfig } from '../core/config.js';
import { logger } from '../core/logger.js';
import { DatabaseManager } from '../core/database.js';
import { AuditLog } from '../core/audit.js';
import { IdentityManager } from '../core/identity.js';
import { WorkspaceManager } from '../core/workspace.js';
import { MemoryManager } from '../core/memory.js';
import { ToolApprovalManager } from '../core/tool-approval.js';
import { ProviderRegistry } from '../providers/registry.js';
import { SkillRegistry } from '../skills_runtime/registry.js';
import { TaskStore } from '../tasks/store.js';
import { GiftCodeStore } from '../billing/gift-codes.js';
import { McpManager } from '../mcp/manager.js';
import { WebAdminServer } from '../web_admin/server.js';
import { PortalChatService } from '../api/portal-chat.js';
import { UserManager } from '../core/user.js';
import { StripeManager } from '../billing/stripe.js';
import type { StripeConfig } from '../billing/stripe.js';
import { LLMProvider } from '../providers/base.js';
import { UsageTracker } from '../billing/usage.js';
import { SystemMailer } from '../core/system-mailer.js';
import { AdminAuth } from '../core/admin-auth.js';
import { SubAgentManager } from '../core/sub-agent.js';
import { createMessageBus } from '../core/message-bus.js';
import { createStores } from '../core/session-store.js';

const SCOPE = 'web';

export async function runWeb(): Promise<void> {
  const config = getConfig();
  const startTime = Date.now();

  if (!config.isConfigured()) {
    console.log(chalk.yellow('Kora is not configured. Run `kora setup` first.'));
    process.exit(1);
  }

  const settings = config.loadSettings();
  logger.setLevel(settings.logLevel);

  console.log(chalk.cyan.bold('\n  Starting Kora (web-only)...\n'));

  const dataDir = path.join(settings.storagePath, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const databaseUrl = process.env.DATABASE_URL;
  const dbPath = databaseUrl || path.join(dataDir, 'korabot.db');
  const database = new DatabaseManager(dbPath);
  if (database.isPostgres) {
    await database.enablePostgres();
    await database.initializeAsync();
  } else {
    database.initialize();
  }
  logger.info(SCOPE, `Database initialized (${database.isPostgres ? 'PostgreSQL' : 'SQLite'})`);

  const redisUrl = process.env.REDIS_URL;
  const messageBus = await createMessageBus(redisUrl);
  const stores = await createStores({ redisUrl });
  if (redisUrl) logger.info(SCOPE, 'Redis message bus and stores initialized');

  const auditLog = new AuditLog(database.async);
  await auditLog.initialize();

  const toolApproval = new ToolApprovalManager(database.async);
  await toolApproval.initialize();

  const providerConfigs = config.loadProviders();
  const providerRegistry = ProviderRegistry.fromConfig(providerConfigs);
  if (settings.defaultProvider) {
    try { providerRegistry.setDefault(settings.defaultProvider); } catch { /* ok */ }
  }

  const skillRegistry = new SkillRegistry();
  try { skillRegistry.loadFromDirectory(config.skillsPath); } catch { /* ok */ }

  const identityManager = new IdentityManager(database.async);
  const workspaceManager = new WorkspaceManager(database.async, config);
  const memoryManager = new MemoryManager(config);
  const userManager = new UserManager(database.async);

  let stripeManager: StripeManager | undefined;
  const billingEnabled = !!settings.billing?.enabled;
  const stripeSecretKey = settings.billing?.stripe?.secretKey || process.env.STRIPE_SECRET_KEY;
  const stripeWebhookSecret = settings.billing?.stripe?.webhookSecret || process.env.STRIPE_WEBHOOK_SECRET;
  if (stripeSecretKey && stripeWebhookSecret) {
    const stripeConfig: StripeConfig = {
      secretKey: stripeSecretKey,
      webhookSecret: stripeWebhookSecret,
      priceId: settings.billing?.stripe?.priceId || process.env.STRIPE_PRICE_ID || '',
      portalConfigId: settings.billing?.stripe?.portalConfigId || process.env.STRIPE_PORTAL_CONFIG_ID,
      baseUrl: process.env.KORA_BASE_URL || `http://localhost:${settings.web_admin?.port || 3120}`,
    };
    stripeManager = new StripeManager(stripeConfig, userManager, workspaceManager, identityManager);
    logger.info(SCOPE, 'Stripe billing initialized');
  }

  const usageTracker = new UsageTracker(database.async, settings.billing);

  const systemMailer = SystemMailer.resolve(settings.storagePath);
  if (systemMailer) {
    logger.info(SCOPE, 'System mailer initialized');
  } else if (settings.multiUser) {
    logger.warn(SCOPE, 'No system SMTP configured — email verification/password reset unavailable');
  }

  const { DelegationManager } = await import('../tools/mail-delegation/index.js');
  const { CalendarManager } = await import('../tools/calendar/index.js');
  const channelConfigs = config.loadChannels();
  const delegationGlobalConfig: Record<string, unknown> = { ...(settings.mail_delegation || {}) };
  if (!delegationGlobalConfig.google_client_id || !delegationGlobalConfig.google_client_secret) {
    const gmailCh = channelConfigs.find(c => c.type === 'gmail');
    if (gmailCh) {
      const cfg = gmailCh.config as unknown as Record<string, unknown>;
      if (cfg.clientId) delegationGlobalConfig.google_client_id = cfg.clientId;
      if (cfg.clientSecret) delegationGlobalConfig.google_client_secret = cfg.clientSecret;
    }
  }
  const delegationManager = new DelegationManager(database.async, delegationGlobalConfig);
  await delegationManager.initTable();
  logger.info(SCOPE, 'DelegationManager initialized');

  const calendarManager = new CalendarManager(database.async, {
    clientId: settings.calendar?.google_client_id,
    clientSecret: settings.calendar?.google_client_secret,
  });
  await calendarManager.initTables();
  logger.info(SCOPE, 'CalendarManager initialized');

  const { MailIndexer } = await import('../tools/mail-delegation/indexer.js');
  const { NoopEmbeddingProvider } = await import('../core/vector-store.js');
  const mailIndexer = new MailIndexer(database.async, delegationManager, config, new NoopEmbeddingProvider());
  await mailIndexer.initTables();
  logger.info(SCOPE, 'MailIndexer initialized (read-only, indexing runs in dedicated service)');

  const mcpManager = new McpManager(config.toolsPath);

  const subAgentManager = new SubAgentManager(config, providerRegistry);
  await subAgentManager.initDb(database.async);

  const taskStore = new TaskStore(database.async);
  await taskStore.initialize();

  const giftCodeStore = new GiftCodeStore(database.async);
  await giftCodeStore.initialize();

  const adminAuth = new AdminAuth(database.async);
  await adminAuth.initialize();

  const webAdminSettings = settings.web_admin || { enabled: true, port: 3120 };

  if (await adminAuth.hasCredentials()) {
    logger.info(SCOPE, `Admin credentials configured (user: ${await adminAuth.getUsername()})`);
  } else {
    logger.warn(SCOPE, 'No admin credentials. Run `kora reset-admin` to configure.');
  }

  const webAdmin = new WebAdminServer({
    auditLog,
    config,
    mcpManager,
    getStatus: () => {
      const channelConfigs = config.loadChannels();
      const toolSettings = settings.tools || {};
      const enabledToolNames = Object.entries(toolSettings).filter(([, v]) => v === true).map(([k]) => k);
      const hbSettings = settings.heartbeat || { enabled: true };
      const elapsed = Date.now() - startTime;
      const h = Math.floor(elapsed / 3_600_000);
      const m = Math.floor((elapsed % 3_600_000) / 60_000);
      return {
        mode: 'multi-user',
        provider: settings.defaultProvider || '—',
        model: settings.defaultModel || '—',
        channels: channelConfigs.filter(c => c.enabled).length,
        toolCount: enabledToolNames.length,
        mcpCount: 0,
        schedulerJobs: 0,
        heartbeat: hbSettings.enabled !== false ? 'active' : 'disabled',
        uptime: h > 0 ? `${h}h ${m}m` : `${m}m`,
        database: database.isPostgres ? 'PostgreSQL' : 'SQLite',
      };
    },
    getHistory: () => [],
    getHistoryKeys: () => [],
    getEnabledTools: () => {
      const toolSettings = settings.tools || {};
      return Object.entries(toolSettings).filter(([, v]) => v === true).map(([k]) => k);
    },
    adminAuth,
    listTasks: async () => await taskStore.listAll(),
    getTask: async (id) => await taskStore.get(id),
    runTaskNow: async (id) => {
      await messageBus.publish('kora:scheduler:run', { taskId: id });
    },
    getTaskLogs: async (taskId, limit) =>
      await taskStore.getTaskLogs(taskId, limit) as unknown as Array<Record<string, unknown>>,
    shutdown: async () => { /* handled by SIGTERM */ },
    reload: async () => {
      const fresh = config.loadSettings();
      logger.setLevel(fresh.logLevel);
      const freshProviders = config.loadProviders();
      providerRegistry.reloadProviders(freshProviders);
      if (fresh.defaultProvider) {
        try { providerRegistry.setDefault(fresh.defaultProvider); } catch { /* ok */ }
      }
      try { skillRegistry.loadFromDirectory(config.skillsPath); } catch { /* ok */ }
      logger.info(SCOPE, 'Hot-reload complete');
    },
    getUnlimitedMode: () => {
      const s = config.loadSettings();
      return s.unlimitedMode === true;
    },
    setUnlimitedMode: (enabled) => {
      toolApproval.setUnlimitedMode(enabled);
      const s = config.loadSettings();
      config.saveSettings({ ...s, unlimitedMode: enabled });
      messageBus.publish('kora:config:reload', { type: 'settings' }).catch(() => { });
    },
    getPermissions: async (wsId?: string) => {
      const effectiveWsId = wsId || (await workspaceManager.ensureDefault()).id;
      return (await toolApproval.listApprovals(effectiveWsId)).map(a => ({
        tool: a.toolName, decision: a.decision, workspace: effectiveWsId,
      }));
    },
    revokePermission: async (tool, wsId?: string) => {
      const effectiveWsId = wsId || (await workspaceManager.ensureDefault()).id;
      await toolApproval.revokeApproval(tool, effectiveWsId);
      return true;
    },
    listSubAgents: (workspaceId?: string) => subAgentManager.list(workspaceId).map(sa => ({ ...sa })),
    createSubAgentConfig: async (data: Record<string, unknown>) => {
      const agent = await subAgentManager.create({
        name: data.name as string,
        description: data.description as string || '',
        systemPrompt: data.systemPrompt as string || '',
        model: data.model as string | undefined,
        maxIterations: data.maxIterations as number | undefined,
        workspaceId: data.workspaceId as string || '',
        createdBy: 'web-admin',
      });
      messageBus.publish('kora:subagent:reload', { reload: true }).catch(() => { });
      return agent ? { ...agent.config } : { ok: false };
    },
    updateSubAgent: async (id: string, data: Record<string, unknown>) => {
      const ok = await subAgentManager.update(id, data);
      if (ok) messageBus.publish('kora:subagent:reload', { reload: true }).catch(() => { });
      return ok;
    },
    removeSubAgent: async (id: string, wsId?: string) => {
      const ok = await subAgentManager.remove(id, wsId || '');
      if (ok) messageBus.publish('kora:subagent:reload', { reload: true }).catch(() => { });
      return ok;
    },
    runSubAgent: async (id: string, task: string, workspaceId?: string) => {
      const wsId = workspaceId || '';
      if (!wsId) return 'No workspace specified.';
      const agent = subAgentManager.list(wsId).find(a => a.id === id);
      if (!agent) return 'Sub-agent not found.';
      const { createQueuedEvent } = await import('../core/message-bus.js');
      const event = createQueuedEvent(wsId, {
        type: 'command',
        content: task,
        channel: 'internal',
        identityId: `subagent:portal:${id}`,
        metadata: {
          workspaceId: wsId,
          subagentWebhook: true,
          subagentId: id,
          subagentName: agent.name,
        },
      });
      await messageBus.enqueue('kora:agent:jobs', event);
      return 'Sub-agent task dispatched to worker.';
    },
    memoryManager,
    skillRegistry,
    getDefaultWorkspaceId: async () => {
      if (settings.multiUser) return undefined as unknown as string;
      return (await workspaceManager.ensureDefault()).id;
    },
    listWorkspaces: async () => {
      const allIdentities = await identityManager.listAll();
      return (await workspaceManager.list()).map(ws => {
        const wsIdentities = allIdentities.filter(i => i.workspaceId === ws.id);
        const tgIdent = wsIdentities.find(i => i.channel === 'telegram');
        const emailIdent = wsIdentities.find(i => i.channel === 'email');
        const displayName = emailIdent?.channelUserId?.replace('email:', '')
          || tgIdent?.channelUserId?.replace('telegram:', '')
          || ws.name;
        return { id: ws.id, name: ws.name, isDefault: ws.isDefault, displayName };
      });
    },
    userManager,
    workspaceManager,
    identityManager,
    dbManager: database,
    multiUserEnabled: settings.multiUser,
    stripeManager,
    billingEnabled,
    systemMailer: systemMailer ?? undefined,
    portalBaseUrl: process.env.KORA_BASE_URL || `http://localhost:${webAdminSettings.port}`,
    subAgentManager,
    baseUrl: process.env.KORA_BASE_URL || `http://localhost:${webAdminSettings.port}`,
    messageBus,
    sessionStore: stores.sessions,
    rateLimitStore: stores.rateLimits,
    usageTracker,
    giftCodeStore,
    delegationManager,
    calendarManager,
    mailIndexer,
    toolApprovalManager: toolApproval,
  });

  let cachedSandboxStatus: import('../tools/sandbox.js').SandboxStatus | undefined;
  await messageBus.subscribe('kora:sandbox:status', async (data: unknown) => {
    cachedSandboxStatus = data as import('../tools/sandbox.js').SandboxStatus;
    (webAdmin as any).ctx.sandboxStatus = cachedSandboxStatus;
    logger.info(SCOPE, `Received sandbox status from worker: active=${cachedSandboxStatus.activeBackend}`);
  });

  await messageBus.subscribe('kora:subagent:reload', async () => {
    logger.info(SCOPE, 'Sub-agent reload signal — reloading from DB');
    try { await subAgentManager.initDb(database.async); } catch { /* ok */ }
  });

  await messageBus.subscribe('kora:audit:live', async (data: unknown) => {
    const { eventBus } = await import('../core/event-bus.js');
    const entry = data as import('../core/event-bus.js').AuditEntry;
    eventBus.emit('audit_entry', entry);
  });

  const portalChat = new PortalChatService({
    config,
    db: database.async,
    identityManager,
    auditLog,
    messageBus,
  });
  await portalChat.initialize();
  webAdmin.setPortalChat(portalChat);

  await webAdmin.start(webAdminSettings.port);

  console.log(chalk.green.bold('  Kora web is running\n'));
  console.log(`  ${chalk.gray('Mode:')}        web-only (multi-user)`);
  console.log(`  ${chalk.gray('Database:')}    ${database.isPostgres ? 'PostgreSQL' : 'SQLite'}`);
  console.log(`  ${chalk.gray('Providers:')}   ${providerConfigs.map(p => p.id).join(', ') || 'none'}`);
  console.log(`  ${chalk.gray('Skills:')}      ${skillRegistry.list().length} loaded`);
  if (await adminAuth.hasCredentials()) {
    console.log(`  ${chalk.gray('Web Admin:')}   http://localhost:${webAdminSettings.port}/admin`);
  } else {
    console.log(`  ${chalk.gray('Web Admin:')}   http://localhost:${webAdminSettings.port}/admin`);
    console.log(`  ${chalk.yellow('  No admin credentials. Run `kora reset-admin`.')}`);
  }
  console.log(`\n  ${chalk.gray('Press Ctrl+C to stop.')}\n`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(chalk.yellow(`\n  Received ${signal}, shutting down...`));
    const forceExit = setTimeout(() => process.kill(process.pid, 'SIGKILL'), 8_000);
    forceExit.unref();
    try {
      await webAdmin.stop();
      await mcpManager.disconnectAll();
      await stores.close();
      await messageBus.close();
      await database.closeAsync();
      console.log(chalk.green('  Kora web stopped gracefully.\n'));
    } finally {
      process.exitCode = 0;
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
