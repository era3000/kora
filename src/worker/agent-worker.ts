/**
 * Standalone agent-worker process.
 *
 * Connects to PostgreSQL + Redis, dequeues jobs, runs the full dispatch
 * loop (LLM calls, tool execution, audit logging), and publishes results
 * back to the reply channel.
 */

import path from 'node:path';
import { getConfig } from '../core/config.js';
import { logger } from '../core/logger.js';
import { DatabaseManager } from '../core/database.js';
import { AuditLog } from '../core/audit.js';
import { IdentityManager } from '../core/identity.js';
import { WorkspaceManager } from '../core/workspace.js';
import { MemoryManager } from '../core/memory.js';
import { Dispatcher, buildSandboxContextBlock, buildSkillContextBlock } from '../core/dispatcher.js';
import { ProviderRegistry } from '../providers/registry.js';
import { SkillRegistry } from '../skills_runtime/registry.js';
import { PermissionManager } from '../skills_runtime/permissions.js';
import { ToolApprovalManager } from '../core/tool-approval.js';
import { LLMProvider } from '../providers/base.js';
import { UserManager } from '../core/user.js';
import { SubAgentManager } from '../core/sub-agent.js';
import { TaskStore } from '../tasks/store.js';
import { TaskScheduler } from '../tasks/scheduler.js';
import { McpManager } from '../mcp/manager.js';
import { DelegationManager } from '../tools/mail-delegation/index.js';
import { CalendarManager } from '../tools/calendar/index.js';
import { MailIndexer } from '../tools/mail-delegation/indexer.js';
import { getToolDefinitionsForEnabled } from '../tools/index.js';
import type { ToolExecutionContext, EnabledTools } from '../tools/index.js';
import { detectSandboxProvider, probeSandboxAvailability } from '../tools/sandbox.js';
import type { SandboxProvider, SandboxStatus } from '../tools/sandbox.js';
import { OpenAIEmbeddingProvider, OpenAICompatEmbeddingProvider, WorkerEmbeddingProvider } from '../core/vector-store.js';
import type { EmbeddingProvider } from '../core/vector-store.js';
import { SpeechToText } from '../tools/speech-tool.js';
import { createMessageBus, createQueuedEvent } from '../core/message-bus.js';
import type { QueuedEvent } from '../core/message-bus.js';
import type { IncomingEvent, OutgoingEvent } from '../core/types.js';

const SCOPE = 'agent-worker';
const JOB_QUEUE = 'kora:agent:jobs';

function notifySourceLabel(event: IncomingEvent): string {
  const id = event.identityId || '';
  if (id.startsWith('system:heartbeat:')) return 'heartbeat';
  if (event.channel === 'scheduler' || id.startsWith('scheduler:')) {
    const taskName = event.metadata?.taskName as string | undefined;
    return taskName ? `scheduled task "${taskName}"` : 'scheduled task';
  }
  if (event.channel === 'internal') return `background task (${id})`;
  return event.channel;
}

function formatNotifyForMainHistory(source: string, text: string): string {
  return `[Notification from ${source}]\n${text}`;
}

export async function startAgentWorker(): Promise<void> {
  const config = getConfig();
  if (!config.isConfigured()) {
    logger.error(SCOPE, 'Kora is not configured. Run `kora setup` first.');
    process.exit(1);
  }

  const settings = config.loadSettings();
  logger.setLevel(settings.logLevel);

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    logger.error(SCOPE, 'DATABASE_URL is required for worker mode');
    process.exit(1);
  }

  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    logger.error(SCOPE, 'REDIS_URL is required for worker mode');
    process.exit(1);
  }

  const database = new DatabaseManager(databaseUrl);
  await database.enablePostgres();
  logger.info(SCOPE, 'Connected to PostgreSQL');

  const auditLog = new AuditLog(database.async);
  await auditLog.initialize();

  const bus = await createMessageBus(redisUrl);
  auditLog.setMessageBus(bus);
  logger.info(SCOPE, 'Connected to Redis');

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
  const permissionManager = new PermissionManager(database.async);
  const userManager = new UserManager(database.async);

  if (settings.billing?.enabled) {
    LLMProvider.setSubscriptionChecker(async (wsId: string) => {
      const ws = await workspaceManager.get(wsId);
      if (!ws?.ownerUserId) return false;
      const owner = await userManager.getById(ws.ownerUserId);
      return owner?.subscriptionStatus === 'active';
    });
  }

  const concurrency = settings.llmConcurrency ?? 10;
  LLMProvider.setConcurrencyLimit(concurrency);
  logger.info(SCOPE, `LLM concurrency limit: ${concurrency}`);

  // --- Embedding provider (null = dispatcher uses its built-in SimpleEmbeddingProvider) ---
  let embeddingProvider: EmbeddingProvider | null = null;
  const embeddingConfig = settings.embedding;

  if (embeddingConfig?.provider === 'openai' || embeddingConfig?.provider === 'auto' || !embeddingConfig) {
    const key = embeddingConfig?.apiKey || providerConfigs.find(p => p.type === 'openai' && p.apiKey)?.apiKey;
    if (key) {
      const model = embeddingConfig?.model || 'text-embedding-3-small';
      embeddingProvider = new OpenAIEmbeddingProvider(key, model);
      logger.info(SCOPE, `Embedding: OpenAI (${model})`);
    }
  } else if (embeddingConfig?.provider === 'openai_compat' && embeddingConfig.baseUrl) {
    const model = embeddingConfig.model || 'nomic-embed-text';
    embeddingProvider = new OpenAICompatEmbeddingProvider(
      embeddingConfig.baseUrl, model, embeddingConfig.apiKey,
    );
    logger.info(SCOPE, `Embedding: OpenAI-compat (${model})`);
  } else if (embeddingConfig?.provider === 'local') {
    embeddingProvider = new WorkerEmbeddingProvider(embeddingConfig.model);
    logger.info(SCOPE, 'Embedding: local worker thread');
  }
  if (!embeddingProvider) {
    const openaiKey = providerConfigs.find(p => p.type === 'openai' && p.apiKey)?.apiKey;
    if (openaiKey) {
      embeddingProvider = new OpenAIEmbeddingProvider(openaiKey);
      logger.info(SCOPE, 'Embedding: OpenAI (auto-detected from providers)');
    } else {
      embeddingProvider = new WorkerEmbeddingProvider();
      logger.info(SCOPE, 'Embedding: local worker thread (default)');
    }
  }

  // --- Tool approval ---
  const toolApproval = new ToolApprovalManager(database.async);
  await toolApproval.initialize();

  const APPROVAL_REQ_CHANNEL = 'kora:approval:request';
  const APPROVAL_RESP_PREFIX = 'kora:approval:response:';

  toolApproval.setNotifier(async (request) => {
    const respChannel = `${APPROVAL_RESP_PREFIX}${request.id}`;

    return new Promise<void>((resolve) => {
      let resolved = false;
      const cleanup = () => {
        if (resolved) return;
        resolved = true;
        bus.unsubscribe(respChannel).catch(() => { });
        resolve();
      };

      void (async () => {
        await bus.subscribe(respChannel, async (data: unknown) => {
          const msg = data as { decision: string };
          if (msg?.decision) {
            await toolApproval.resolveApproval(request.id, msg.decision as import('../core/tool-approval.js').ApprovalDecision);
          }
          cleanup();
        });

        await bus.publish(APPROVAL_REQ_CHANNEL, request);
        logger.info(SCOPE, `Published approval request ${request.id} for "${request.toolName}" (ws=${request.workspaceId.slice(0, 8)})`);

        const waitMs = request.channel === 'internal' ? 310_000 : 130_000;
        setTimeout(cleanup, waitMs);
      })();
    });
  });

  // --- Dispatcher ---
  const dispatcher = new Dispatcher({
    providerRegistry,
    skillRegistry,
    identityManager,
    workspaceManager,
    memoryManager,
    config,
    permissionManager,
  });
  dispatcher.setAuditLog(auditLog);
  dispatcher.setToolApproval(toolApproval);
  if (embeddingProvider) dispatcher.setEmbeddingProvider(embeddingProvider);
  if (settings.multiUser) dispatcher.setUserManager(userManager);

  // --- Tools setup ---
  const toolSettings = settings.tools || {};
  const enabledTools: EnabledTools = {
    scheduler: toolSettings.scheduler !== false,
    mail: toolSettings.mail === true,
    mail_delegation: toolSettings.mail_delegation === true,
    browser: toolSettings.browser !== false,
    web_search: toolSettings.web_search === true,
    homeassistant_mqtt: toolSettings.homeassistant_mqtt === true,
    shell: toolSettings.shell === true,
    mcp: toolSettings.mcp !== false,
    subagents: true,
    settings: toolSettings.settings !== false,
    identity: toolSettings.identity !== false,
    web_fetch: toolSettings.web_fetch === true,
    calendar: toolSettings.calendar === true,
  };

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
  if ((await delegationManager.listAll()).length > 0) {
    enabledTools.mail_delegation = true;
  }

  const calendarGlobal = settings.calendar as unknown as Record<string, unknown> | undefined;
  const calendarManager = new CalendarManager(database.async, {
    clientId: calendarGlobal?.google_client_id as string | undefined,
    clientSecret: calendarGlobal?.google_client_secret as string | undefined,
  });
  await calendarManager.initTables();

  const { SimpleEmbeddingProvider } = await import('../core/vector-store.js');
  const effectiveEmbedding = embeddingProvider ?? new SimpleEmbeddingProvider();

  const { ContentGuard } = await import('../core/content-guard.js');
  const contentGuard = new ContentGuard(effectiveEmbedding);
  contentGuard.initialize().catch(err => {
    logger.error(SCOPE, `ContentGuard init failed: ${(err as Error).message}`);
  });

  const mailIndexer = new MailIndexer(database.async, delegationManager, config, effectiveEmbedding, contentGuard);
  await mailIndexer.initTables();

  // --- MCP ---
  const mcpManager = new McpManager(config.toolsPath);
  const mcpServiceUrl = process.env.MCP_SERVICE_URL;
  if (enabledTools.mcp !== false) {
    if (mcpServiceUrl) {
      try {
        const { RemoteMcpClient } = await import('../mcp/remote-client.js');
        const remoteClient = new RemoteMcpClient(mcpServiceUrl);
        await remoteClient.connect();
        mcpManager.setRemoteClient(remoteClient);
        logger.info(SCOPE, `MCP: remote service at ${mcpServiceUrl} (${remoteClient.tools.length} global tools)`);
        if (!remoteClient.isConnected) {
          const retryInterval = setInterval(async () => {
            try {
              await remoteClient.connect();
              if (remoteClient.isConnected) {
                logger.info(SCOPE, `MCP: remote service reconnected (${remoteClient.tools.length} tools)`);
                clearInterval(retryInterval);
              }
            } catch { /* retry next interval */ }
          }, 15_000);
        }
      } catch (err) {
        logger.warn(SCOPE, `MCP remote connect error: ${(err as Error).message}`);
      }
    } else {
      try {
        await mcpManager.connectAll();
        if (mcpManager.getConnectedCount() > 0) {
          logger.info(SCOPE, `MCP: ${mcpManager.getConnectedCount()} server(s), ${mcpManager.getToolDefinitions().length} tool(s)`);
        }
      } catch (err) {
        logger.warn(SCOPE, `MCP connect error: ${(err as Error).message}`);
      }
    }
  }

  // --- Task store ---
  const taskStore = new TaskStore(database.async);
  await taskStore.initialize();
  const scheduler = new TaskScheduler(taskStore);

  // --- Sub-agent manager ---
  const allToolDefs = getToolDefinitionsForEnabled(enabledTools, mcpManager);
  const subAgentManager = new SubAgentManager(config, providerRegistry, allToolDefs);
  await subAgentManager.initDb(database.async);
  subAgentManager.setToolExecutor(async (toolCall, workspaceId) => {
    return dispatcher.executeToolCall(toolCall, workspaceId);
  });
  subAgentManager.setAuditLog(auditLog);
  subAgentManager.setBaseContextBuilder((wsId: string) => {
    const parts: string[] = [];
    parts.push('You are a sub-agent — an isolated worker executing a specific task on behalf of the main agent.');
    parts.push('You do NOT have access to user memories or conversation history. Focus solely on the task assigned to you.');
    parts.push('You have access to all workspace tools and skills. Use them as needed to complete your task.');
    parts.push('When done, call `task_report()` with your results. Do NOT use `notify` or `finish`.\n');
    parts.push(buildSkillContextBlock({ skillRegistry, workspaceId: wsId }));
    const shellCtx = dispatcher.getToolContext()?.shell;
    if (shellCtx?.sandboxProvider && shellCtx?.sandboxConfig) {
      const wsWorkDir = path.join(config.getWorkspacePath(wsId), 'work');
      parts.push(buildSandboxContextBlock({
        sandboxName: shellCtx.sandboxProvider.name,
        mounts: shellCtx.sandboxConfig.mounts,
        networkAccess: shellCtx.sandboxConfig.networkAccess,
        memoryLimitMb: shellCtx.sandboxConfig.memoryLimitMb,
        wsWorkDir,
        wsSkillsPath: path.join(config.getWorkspacePath(wsId), 'skills'),
      }));
    }
    return parts.join('\n');
  });

  // --- Sandbox ---
  let sandboxProvider: SandboxProvider | null = null;
  let sandboxStatus: SandboxStatus | null = null;
  const sandboxCfg = settings.shell_sandbox;
  if (enabledTools.shell && sandboxCfg?.containerEnabled) {
    sandboxProvider = await detectSandboxProvider({
      backend: sandboxCfg.backend ?? 'auto',
      dockerKeepAliveSec: sandboxCfg.dockerKeepAlive ?? 0,
    });
    if (sandboxProvider) {
      logger.info(SCOPE, `Shell sandbox: ${sandboxProvider.name}`);
    } else {
      logger.warn(SCOPE, 'Shell sandbox enabled but no backend available');
    }
  }
  if (enabledTools.shell) {
    sandboxStatus = await probeSandboxAvailability();
    if (sandboxStatus) {
      bus.publish('kora:sandbox:status', sandboxStatus).catch(() => { });
    }
  }

  const screenshotDir = path.join(settings.storagePath, 'screenshots');

  let emailChannel: import('../tools/mail-tool.js').MailSender | undefined;
  for (const ch of channelConfigs) {
    if (!ch.enabled) continue;
    if (ch.type === 'email' && !emailChannel) {
      const { EmailChannel } = await import('../channels/email/index.js');
      emailChannel = new EmailChannel(ch.config as import('../core/types.js').EmailChannelConfig, {
        onMessage: () => Promise.resolve(),
      });
      enabledTools.mail = true;
    }
    if (ch.type === 'gmail' && !emailChannel) {
      const { GmailChannel } = await import('../channels/gmail/index.js');
      const gmailCfg = ch.config as import('../core/types.js').GmailChannelConfig;
      emailChannel = new GmailChannel(gmailCfg, {
        onMessage: () => Promise.resolve(),
        onTokenRefresh: () => Promise.resolve(),
      });
      enabledTools.mail = true;
    }
  }

  const TASK_RELOAD_CHANNEL = 'kora:scheduler:reload';
  const SUBAGENT_RELOAD_CHANNEL = 'kora:subagent:reload';
  const MCP_RELOAD_CHANNEL = 'kora:mcp:reload';

  // --- Tool context ---
  const toolContext: ToolExecutionContext = {
    workspaceId: '',
    taskStore,
    taskScheduler: scheduler,
    emailChannel,
    notifyTaskChange: () => {
      bus.publish(TASK_RELOAD_CHANNEL, { reload: true }).catch(() => { });
    },
    publishSchedulerRun: async (taskId: string) => {
      await bus.publish('kora:scheduler:run', { taskId });
    },
    notifySubAgentChange: () => {
      bus.publish(SUBAGENT_RELOAD_CHANNEL, { reload: true }).catch(() => { });
    },
    notifyMcpChange: () => {
      bus.publish(MCP_RELOAD_CHANNEL, { reload: true }).catch(() => { });
    },
    delegationManager,
    calendarManager,
    contentGuard,
    sensitiveMailFilter: true,
    screenshotDir,
    webSearch: toolSettings.web_search_api_key
      ? { apiKey: toolSettings.web_search_api_key as string, engine: (toolSettings.web_search_engine || 'brave') as 'brave' | 'google' }
      : undefined,
    homeAssistant: (toolSettings.ha_url && toolSettings.ha_token)
      ? { haUrl: toolSettings.ha_url as string, haToken: toolSettings.ha_token as string }
      : undefined,
    shell: enabledTools.shell
      ? {
        workingDirectory: settings.storagePath,
        allowedPaths: sandboxCfg?.allowedPaths?.length
          ? [...new Set([...sandboxCfg.allowedPaths, settings.storagePath, '/tmp'])]
          : undefined,
        customEnv: sandboxCfg?.customEnv,
        sandboxProvider: sandboxProvider ?? undefined,
        sandboxConfig: sandboxProvider ? {
          mounts: sandboxCfg?.mounts ?? [],
          networkAccess: sandboxCfg?.networkAccess ?? false,
          memoryLimitMb: sandboxCfg?.memoryLimitMb ?? 512,
          image: sandboxCfg?.dockerImage,
          storagePath: settings.storagePath,
        } : undefined,
      }
      : undefined,
    mcpManager,
    subAgentManager,
    memoryManager,
    configManager: config,
    skillRegistry,
    skillsDir: config.skillsPath,
    dbManager: database,
    multiUserMode: settings.multiUser,
  };

  dispatcher.setToolContext(toolContext);
  dispatcher.setEnabledTools(enabledTools);
  dispatcher.setMcpManager(mcpManager);

  if (toolSettings.stt !== false) {
    const stt = new SpeechToText({
      modelName: (toolSettings.stt_model as 'tiny' | 'base' | 'small') || 'base',
      storagePath: settings.storagePath,
    });
    dispatcher.setSpeechToText(stt);
    logger.info(SCOPE, `STT enabled (model: ${toolSettings.stt_model || 'base'})`);
  }

  const enabledToolNames = Object.entries(enabledTools)
    .filter(([, v]) => v)
    .map(([k]) => k);
  logger.info(SCOPE, `Tools enabled: ${enabledToolNames.join(', ') || 'none'}`);

  // --- Job processing loop ---
  let shuttingDown = false;

  const JOB_TIMEOUT_MS = 30 * 60 * 1000;

  const processJob = async (event: QueuedEvent): Promise<void> => {
    const { workspaceId, payload, replyChannel } = event;
    const interimChannel = replyChannel.replace(/^reply:/, 'interim:');
    logger.info(SCOPE, `Processing job ${event.id} for workspace ${workspaceId}`);

    const incomingForLock = payload as IncomingEvent;
    const sessionKey = (incomingForLock.metadata?.historyKey as string)
      || (incomingForLock.metadata?.routingKey as string)
      || workspaceId;
    const lockAcquired = await bus.acquireSessionLock(workspaceId, sessionKey, 120);
    if (!lockAcquired) {
      const retryCount = ((event as any)._retries ?? 0) + 1;
      if (retryCount > 30) {
        logger.error(SCOPE, `Job ${event.id} for session ${sessionKey} exceeded max lock retries — forcing lock release`);
        await bus.releaseSessionLock(workspaceId, sessionKey);
        const lockNow = await bus.acquireSessionLock(workspaceId, sessionKey, 120);
        if (!lockNow) {
          logger.error(SCOPE, `Still cannot lock session ${sessionKey} after force release — dropping job`);
          return;
        }
      } else {
        logger.warn(SCOPE, `Session ${sessionKey} locked — re-enqueuing job ${event.id} (retry ${retryCount})`);
        (event as any)._retries = retryCount;
        const delay = Math.min(retryCount * 2000, 10000);
        await new Promise(r => setTimeout(r, delay));
        await bus.enqueue(JOB_QUEUE, event);
        return;
      }
    }

    const lockRenewer = setInterval(() => {
      bus.extendSessionLock(workspaceId, sessionKey, 120).catch(() => { });
    }, 30_000);
    lockRenewer.unref?.();

    const timer = setTimeout(() => {
      logger.error(SCOPE, `Job ${event.id} timed out after ${JOB_TIMEOUT_MS / 1000}s`);
    }, JOB_TIMEOUT_MS);

    let historyKey: string | undefined;

    try {
      try {
        const wsPath = config.getWorkspacePath(workspaceId);
        mcpManager.loadWorkspaceConfig(workspaceId, wsPath);
        await mcpManager.connectWorkspaceServers(workspaceId);
      } catch (err) {
        logger.warn(SCOPE, `Workspace MCP init failed for ws=${workspaceId}: ${(err as Error).message}`);
      }

      const incomingEvent = payload as IncomingEvent;
      if (!incomingEvent.metadata) incomingEvent.metadata = {};
      incomingEvent.metadata.sessionId = incomingEvent.metadata.sessionId || event.id;
      incomingEvent.metadata.workspaceId = workspaceId;

      if (incomingEvent.metadata.subagentWebhook) {
        const saId = incomingEvent.metadata.subagentId as string;
        const saName = incomingEvent.metadata.subagentName as string;
        const task = incomingEvent.content;
        logger.info(SCOPE, `Running webhook sub-agent "${saName}" (${saId}) for ws=${workspaceId}`);

        const result = await subAgentManager.runTask(saId, task, workspaceId);
        logger.info(SCOPE, `Webhook sub-agent "${saName}" completed`);

        const resultText = result || '(no output)';
        const summary = `[Sub-agent "${saName}" completed]\n\nTask: ${task.slice(0, 1000)}\n\nResult:\n${resultText}`;

        /*await bus.publish(`kora:ws:notify:${workspaceId}`, {
          text: `🤖 Sub-agent **${saName}** finished:\n\n${resultText}`,
        });*/

        const followUp = createQueuedEvent(workspaceId, {
          type: 'command',
          content: summary,
          channel: 'internal',
          identityId: `subagent:webhook:${saId}`,
          metadata: { workspaceId },
        });
        await bus.enqueue(JOB_QUEUE, followUp);
        logger.info(SCOPE, `Forwarded webhook sub-agent result for ws=${workspaceId}`);
        return;
      }

      historyKey = incomingEvent.metadata?.historyKey as string | undefined;
      const shouldNotifyWorkspace =
        incomingEvent.channel === 'internal'
        || incomingEvent.channel === 'scheduler'
        || incomingEvent.identityId?.startsWith('scheduler:');
      const wsNotifyChannel = `kora:ws:notify:${workspaceId}`;
      const mainHistoryKey = shouldNotifyWorkspace
        ? await bus.getMainSessionKey(workspaceId)
        : null;
      if (mainHistoryKey) {
        incomingEvent.metadata = { ...incomingEvent.metadata, mainHistoryKey };
      }

      incomingEvent.sendInterimMessage = async (text: string) => {
        await bus.publish(interimChannel, { type: 'interim', text });
        if (shouldNotifyWorkspace) {
          await bus.publish(wsNotifyChannel, { text });
          if (mainHistoryKey && text) {
            dispatcher.injectMessage(
              mainHistoryKey,
              'assistant',
              formatNotifyForMainHistory(notifySourceLabel(incomingEvent), text),
            );
          }
        }
      };
      incomingEvent.updateLastMessage = async (text: string) => {
        await bus.publish(interimChannel, { type: 'update_last', text });
      };
      incomingEvent.sendFile = async (filePath: string, options?: { caption?: string; type?: 'photo' | 'document' }) => {
        await bus.publish(interimChannel, { type: 'file', path: filePath, caption: options?.caption, fileType: options?.type });
        if (shouldNotifyWorkspace) {
          await bus.publish(wsNotifyChannel, { filePath, caption: options?.caption });
        }
      };
      incomingEvent.setTyping = (active: boolean) => {
        bus.publish(interimChannel, { type: 'typing', active }).catch(() => { });
      };
      incomingEvent.sendToolStatus = (toolName: string, phase: 'start' | 'end') => {
        bus.publish(interimChannel, { type: 'tool_status', tool: toolName, phase }).catch(() => { });
      };
      incomingEvent.drainPendingMessages = () => {
        const pendingKey = historyKey || sessionKey;
        return bus.drainPendingMessages(workspaceId, pendingKey);
      };

      const dispatchPromise = dispatcher.handleIncomingEvent(incomingEvent);
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Job ${event.id} timed out after ${JOB_TIMEOUT_MS / 1000}s`)), JOB_TIMEOUT_MS),
      );

      const result: OutgoingEvent = await Promise.race([dispatchPromise, timeoutPromise]);
      await bus.publish(replyChannel, result);
      logger.info(SCOPE, `Job ${event.id} completed`);
    } catch (err) {
      logger.error(SCOPE, `Job ${event.id} failed: ${(err as Error).message}`);
      await bus.publish(replyChannel, {
        type: 'error',
        content: 'Internal error processing your request.',
        metadata: { error: (err as Error).message },
      });
    } finally {
      clearInterval(lockRenewer);
      clearTimeout(timer);
      if (historyKey?.startsWith('task:')) {
        dispatcher.clearHistory(historyKey);
      }
      await bus.releaseSessionLock(workspaceId, sessionKey);
    }
  };

  await bus.subscribe('kora:config:reload', async () => {
    logger.info(SCOPE, 'Config reload signal received — reloading settings');
    const fresh = config.loadSettings();
    logger.setLevel(fresh.logLevel);
    const freshProviders = config.loadProviders();
    providerRegistry.reloadProviders(freshProviders);
    if (fresh.defaultProvider) {
      try { providerRegistry.setDefault(fresh.defaultProvider); } catch { /* ok */ }
    }
    try { skillRegistry.loadFromDirectory(config.skillsPath); } catch { /* ok */ }

    if (fresh.unlimitedMode !== undefined) {
      toolApproval.setUnlimitedMode(fresh.unlimitedMode === true);
      logger.info(SCOPE, `Unlimited mode: ${fresh.unlimitedMode}`);
    }

    const freshSandbox = fresh.shell_sandbox;
    if (freshSandbox && toolContext.shell) {
      if (freshSandbox.dockerImage) {
        toolContext.shell.sandboxConfig = {
          ...toolContext.shell.sandboxConfig!,
          image: freshSandbox.dockerImage,
        };
        logger.info(SCOPE, `Sandbox Docker image updated: ${freshSandbox.dockerImage}`);
      }
      if (freshSandbox.networkAccess !== undefined && toolContext.shell.sandboxConfig) {
        toolContext.shell.sandboxConfig.networkAccess = freshSandbox.networkAccess;
      }
      if (freshSandbox.memoryLimitMb !== undefined && toolContext.shell.sandboxConfig) {
        toolContext.shell.sandboxConfig.memoryLimitMb = freshSandbox.memoryLimitMb;
      }
    }

    const freshTools = fresh.tools || {} as Record<string, unknown>;
    if (freshTools.web_search_api_key) {
      toolContext.webSearch = {
        apiKey: freshTools.web_search_api_key as string,
        engine: (freshTools.web_search_engine || 'brave') as 'brave' | 'google',
      };
    }

    enabledTools.scheduler = freshTools.scheduler !== false;
    enabledTools.mail = freshTools.mail === true || enabledTools.mail;
    enabledTools.browser = freshTools.browser !== false;
    enabledTools.web_search = freshTools.web_search === true;
    enabledTools.homeassistant_mqtt = freshTools.homeassistant_mqtt === true;
    enabledTools.shell = freshTools.shell === true;
    enabledTools.mcp = freshTools.mcp !== false;
    enabledTools.settings = freshTools.settings !== false;
    enabledTools.identity = freshTools.identity !== false;
    enabledTools.web_fetch = freshTools.web_fetch === true;
    enabledTools.mail_delegation = freshTools.mail_delegation === true || enabledTools.mail_delegation;
    enabledTools.calendar = freshTools.calendar === true;
    dispatcher.setEnabledTools(enabledTools);

    logger.info(SCOPE, 'Config reload complete (tools updated)');
  });

  await bus.subscribe('kora:delegation:cache-clear', async (data: unknown) => {
    const msg = data as { delegationId?: string };
    delegationManager.clearAccountCache(msg?.delegationId);
    logger.info(SCOPE, `Delegation account cache cleared${msg?.delegationId ? ` (id=${msg.delegationId})` : ''}`);
  });

  await bus.subscribe('kora:subagent:reload', async () => {
    logger.info(SCOPE, 'Sub-agent reload signal — reloading from DB');
    try { await subAgentManager.initDb(database.async); } catch { /* ok */ }
  });

  await bus.subscribe(MCP_RELOAD_CHANNEL, async () => {
    logger.info(SCOPE, 'MCP reload signal received');
    try {
      const remote = mcpManager.getRemoteClient();
      if (remote) {
        await remote.refreshTools();
        logger.info(SCOPE, `MCP remote cache refreshed: ${remote.tools.length} tool(s)`);
      } else {
        await mcpManager.disconnectAll();
        await mcpManager.connectAll();
        logger.info(SCOPE, `MCP reloaded: ${mcpManager.getConnectedCount()} server(s), ${mcpManager.getToolDefinitions().length} tool(s)`);
      }
    } catch (err) {
      logger.warn(SCOPE, `MCP reload error: ${(err as Error).message}`);
    }
  });

  await bus.subscribe('kora:session:clear', async (data: unknown) => {
    const { historyKey } = data as { historyKey: string };
    if (historyKey) {
      dispatcher.clearHistory(historyKey);
      logger.info(SCOPE, `Cleared history for key: ${historyKey}`);
    }
  });

  logger.info(SCOPE, `Agent worker started, listening on queue "${JOB_QUEUE}"`);

  while (!shuttingDown) {
    try {
      const event = await bus.dequeue(JOB_QUEUE, 5);
      if (event && event.id) {
        await processJob(event);
      }
    } catch (err) {
      if (!shuttingDown) {
        logger.error(SCOPE, `Queue error: ${(err as Error).message}`);
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(SCOPE, 'Shutting down agent worker...');
    dispatcher.shutdown();
    await mcpManager.disconnectAll();
    mailIndexer.closeVectorStores();
    if (sandboxProvider?.destroy) {
      await sandboxProvider.destroy().catch(() => { });
    }
    if (embeddingProvider && 'destroy' in embeddingProvider) {
      await (embeddingProvider as WorkerEmbeddingProvider).destroy().catch(() => { });
    }
    await bus.close();
    await database.closeAsync();
    logger.info(SCOPE, 'Agent worker stopped');
  };

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
}
