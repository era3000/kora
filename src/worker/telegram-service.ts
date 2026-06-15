/**
 * Standalone Telegram service.
 *
 * Polls the Telegram API, resolves workspaces for incoming messages,
 * enqueues events into the Redis job queue, and relays worker responses
 * back to the user via Telegram.
 */

import path from 'node:path';
import { createHash, randomUUID, randomInt } from 'node:crypto';
import { getConfig } from '../core/config.js';
import { logger } from '../core/logger.js';
import { DatabaseManager } from '../core/database.js';
import { IdentityManager } from '../core/identity.js';
import { WorkspaceManager } from '../core/workspace.js';
import { UserManager } from '../core/user.js';
import { StripeManager } from '../billing/stripe.js';
import type { StripeConfig } from '../billing/stripe.js';
import { createMessageBus, createQueuedEvent } from '../core/message-bus.js';
import type { TelegramChannelConfig, IncomingEvent, OutgoingEvent } from '../core/types.js';
import { SkillRegistry } from '../skills_runtime/registry.js';
import { TaskStore } from '../tasks/store.js';
import { GiftCodeStore } from '../billing/gift-codes.js';
import { SubAgentManager } from '../core/sub-agent.js';
import { ToolApprovalManager } from '../core/tool-approval.js';
import { formatTelegramToolStatus, isTelegramFinishTool, shouldShowTelegramToolStatus } from '../core/tool-status.js';
import { ProviderRegistry } from '../providers/registry.js';
import { SystemMailer } from '../core/system-mailer.js';

const SCOPE = 'telegram-service';
const JOB_QUEUE = 'kora:agent:jobs';

function stableSessionId(key: string): string {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function escapeHtml(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function humanPreview(value: unknown, max = 1200): string {
  function format(v: unknown, indent = 0): string[] {
    const pad = '  '.repeat(indent);

    if (v === null) return [`${pad}null`];
    if (v === undefined) return [`${pad}undefined`];

    if (Array.isArray(v)) {
      if (v.length === 0) return [`${pad}empty list`];

      return v.flatMap((item, i) => {
        if (typeof item === 'object' && item !== null) {
          return [
            `${pad}${i + 1}.`,
            ...format(item, indent + 1),
          ];
        }

        return [`${pad}${i + 1}. ${String(item)}`];
      });
    }

    if (typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>);

      if (entries.length === 0) return [`${pad}no arguments`];

      return entries.flatMap(([key, val]) => {
        if (typeof val === 'object' && val !== null) {
          return [
            `${pad}${key}:`,
            ...format(val, indent + 1),
          ];
        }

        return [`${pad}${key}: ${String(val)}`];
      });
    }

    return [`${pad}${String(v)}`];
  }

  const text = format(value ?? {}).join('\n');
  const clipped = text.length > max ? text.slice(0, max) + '\n…' : text;

  return escapeHtml(clipped);
}

export async function startTelegramService(): Promise<void> {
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

  const identityManager = new IdentityManager(database.async);
  const workspaceManager = new WorkspaceManager(database.async, config);
  const userManager = new UserManager(database.async);

  const billingEnabled = !!settings.billing?.enabled;
  let stripeManager: StripeManager | undefined;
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
  }

  const channelConfigs = config.loadChannels();
  const telegramCfg = channelConfigs.find(c => c.type === 'telegram' && c.enabled);
  if (!telegramCfg) {
    logger.error(SCOPE, 'No enabled Telegram channel found in configuration');
    process.exit(1);
  }

  const providerConfigs = config.loadProviders();
  const providerRegistry = ProviderRegistry.fromConfig(providerConfigs);

  const skillRegistry = new SkillRegistry();
  try { skillRegistry.loadFromDirectory(config.skillsPath); } catch { /* ok */ }

  const taskStore = new TaskStore(database.async);
  await taskStore.initialize();

  const giftCodeStore = new GiftCodeStore(database.async);
  await giftCodeStore.initialize();

  const subAgentManager = new SubAgentManager(config, providerRegistry);
  await subAgentManager.initDb(database.async);

  const toolApproval = new ToolApprovalManager(database.async);
  await toolApproval.initialize();

  const systemMailer = SystemMailer.resolve(settings.storagePath);
  const startTime = Date.now();

  const toolSettings = settings.tools || {};
  const enabledToolNames = Object.entries(toolSettings).filter(([, v]) => v === true || v !== false).map(([k]) => k);

  const tgConfig = telegramCfg.config as TelegramChannelConfig;

  const activeSessions = new Set<string>();

  let cachedMcpServers: Array<Record<string, unknown>> = [];
  const refreshMcpServers = async () => {
    const mcpServiceUrl = process.env.MCP_SERVICE_URL;
    if (!mcpServiceUrl) {
      logger.debug(SCOPE, 'MCP_SERVICE_URL not set, skipping MCP server refresh');
      return;
    }
    try {
      const r = await fetch(`${mcpServiceUrl}/servers`);
      const servers = (await r.json()) as Array<Record<string, unknown>>;
      cachedMcpServers = servers.map(s => ({
        name: s.name, enabled: s.enabled ?? s.connected,
        connected: s.connected, transport: s.transport,
        source: s.source, tools: s.tools,
      }));
      logger.info(SCOPE, `MCP servers refreshed: ${cachedMcpServers.length} server(s)`);
    } catch (err) {
      logger.warn(SCOPE, `MCP servers refresh failed: ${(err as Error).message}`);
    }
  };
  await refreshMcpServers();
  setInterval(refreshMcpServers, 60_000);

  const { TelegramChannel } = await import('../channels/telegram/index.js');
  const telegram = new TelegramChannel(tgConfig.token, {
    allowedChatIds: tgConfig.allowedChatIds,
    multiUserEnabled: !!settings.multiUser,
    onMessage: async (event: IncomingEvent) => {
      const chatId = event.metadata?.chatId as number | undefined;

      const identity = chatId
        ? await identityManager.resolve('telegram', event.identityId)
        : undefined;
      if (!identity && settings.multiUser) {
        throw new Error('Not registered. Send /start first.');
      }

      const wsId = identity?.workspaceId
        ?? (settings.multiUser ? undefined : (await workspaceManager.ensureDefault()).id);
      if (!wsId) {
        logger.warn(SCOPE, `No workspace for identity ${event.identityId}, dropping message`);
        return;
      }

      const tgThreadId = event.metadata?.threadId as number | undefined;
      const isGroup = !!event.metadata?.isGroup;
      const chatTitle = event.metadata?.chatTitle as string | undefined;
      const chatContextKey = tgThreadId
        ? `tg-chat:${chatId}:thread:${tgThreadId}`
        : `tg-chat:${chatId}`;
      const version = await bus.getSessionVersion(chatContextKey);
      const sessionId = await bus.getOrCreateSessionId(chatContextKey, version);

      event.metadata = {
        ...event.metadata,
        workspaceId: wsId,
        sessionId,
        historyKey: chatContextKey,
        routingKey: chatContextKey,
        chatContext: { type: isGroup ? 'group' : 'private', chatId, threadId: tgThreadId, chatTitle },
      };

      if (!isGroup) {
        await bus.setMainSessionKey(wsId, chatContextKey);
      }

      const replyTo = event.metadata?.replyTo as { chatId: number; threadId?: number } | undefined;
      const targetChatId = replyTo?.chatId ?? chatId;
      const threadId = replyTo?.threadId;

      if (targetChatId) {
        telegram.sendTypingAction(targetChatId, threadId).catch(() => { });
      }

      if (activeSessions.has(chatContextKey)) {
        await bus.pushPendingMessage(wsId, chatContextKey, event.content);
        logger.info(SCOPE, `Session ${chatContextKey} busy — queued message as pending for injection`);
        return;
      }

      activeSessions.add(chatContextKey);

      const serializable: IncomingEvent = {
        channel: event.channel,
        identityId: event.identityId,
        type: event.type,
        content: event.content,
        metadata: event.metadata,
        attachments: event.attachments,
      };
      const queuedEvent = createQueuedEvent(wsId, serializable);
      const interimChannel = queuedEvent.replyChannel.replace(/^reply:/, 'interim:');

      let typingInterval: ReturnType<typeof setInterval> | null = null;
      const startTyping = () => {
        if (typingInterval || !targetChatId) return;
        telegram.sendTypingAction(targetChatId, threadId).catch(() => { });
        typingInterval = setInterval(() => {
          telegram.sendTypingAction(targetChatId, threadId).catch(() => { });
        }, 4000);
      };
      const stopTyping = () => {
        if (typingInterval) { clearInterval(typingInterval); typingInterval = null; }
      };

      startTyping();

      let lastSentMessageId: number | undefined;
      let toolStatusMessageId: number | undefined;

      await bus.subscribe(interimChannel, async (data: unknown) => {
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
        if (!targetChatId) return;
        try {
          if (msg.type === 'tool_status' && msg.tool) {
            if (shouldShowTelegramToolStatus(msg.tool)) {
              if (msg.phase === 'start') {
                if (toolStatusMessageId) {
                  await telegram.deleteMessage(targetChatId, toolStatusMessageId).catch(() => { });
                }
                toolStatusMessageId = await telegram.send(
                  targetChatId,
                  formatTelegramToolStatus(msg.tool),
                  threadId ? { threadId, html: true } : { html: true },
                );
              }/* else if (msg.phase === 'end' && toolStatusMessageId) {
                await telegram.deleteMessage(targetChatId, toolStatusMessageId).catch(() => { });
                toolStatusMessageId = undefined;
              }*/
            }
            if (isTelegramFinishTool(msg.tool)) {
              if (toolStatusMessageId) {
                await telegram.deleteMessage(targetChatId, toolStatusMessageId).catch(() => { });
                toolStatusMessageId = undefined;
              }
            }
          } else if (msg.type === 'update_last' && msg.text && lastSentMessageId) {
            await telegram.editMessage(targetChatId, lastSentMessageId, msg.text, threadId);
          } else if (msg.type === 'interim' && msg.text) {
            lastSentMessageId = await telegram.send(targetChatId, msg.text, threadId ? threadId : undefined);
          } else if (msg.type === 'typing') {
            if (msg.active === false) stopTyping();
            else startTyping();
          } else if (msg.type === 'file' && msg.path) {
            await telegram.sendFile(targetChatId, msg.path, {
              caption: msg.caption,
              type: (msg.fileType as 'photo' | 'document') || 'document',
              threadId,
            });
          }
        } catch (err) {
          logger.warn(SCOPE, `Interim message error: ${(err as Error).message}`);
        }
      });

      await bus.subscribe(queuedEvent.replyChannel, async (data: unknown) => {
        stopTyping();
        if (toolStatusMessageId) {
          await telegram.deleteMessage(targetChatId!, toolStatusMessageId).catch(() => { });
          toolStatusMessageId = undefined;
        }
        clearTimeout(activeTimeout);
        activeSessions.delete(chatContextKey);
        const reply = data as OutgoingEvent;
        if (reply?.content && targetChatId) {
          if (threadId) {
            await telegram.send(targetChatId, reply.content, threadId);
          } else {
            await telegram.send(targetChatId, reply.content, { buttons: reply.buttons });
          }
        }
        await bus.unsubscribe(interimChannel);
        await bus.unsubscribe(queuedEvent.replyChannel);
      });

      const activeTimeout = setTimeout(() => {
        if (activeSessions.has(chatContextKey)) {
          activeSessions.delete(chatContextKey);
          logger.warn(SCOPE, `Safety timeout: cleared active flag for session ${chatContextKey}`);
        }
      }, 35 * 60 * 1000);
      activeTimeout.unref();

      await bus.enqueue(JOB_QUEUE, queuedEvent);
      logger.info(SCOPE, `Enqueued job ${queuedEvent.id} for ws=${wsId}`);
    },
    isRegisteredUser: async (chatId: number) => {
      if (!settings.multiUser) return true;
      if (await userManager.getUserByTelegramChatId(String(chatId))) return true;
      const ident = await identityManager.resolve('telegram', `telegram:${chatId}`);
      return !!ident?.workspaceId;
    },
    isAdmin: async (chatId: number) => {
      if (!settings.multiUser) return true;
      const user = await userManager.getUserByTelegramChatId(String(chatId));
      return user?.role === 'admin';
    },
    resolveWorkspaceForChat: async (chatId: number) => {
      const ident = await identityManager.resolve('telegram', `telegram:${chatId}`);
      if (ident?.workspaceId) return ident.workspaceId;
      if (!settings.multiUser) return (await workspaceManager.ensureDefault()).id;
      return undefined;
    },
    onRegistration: async (chatId: number, username?: string): Promise<string> => {
      const tgIdentityId = `telegram:${chatId}`;
      let existingIdent = await identityManager.resolve('telegram', tgIdentityId);
      if (!existingIdent) {
        const wsName = username || `tg-${chatId}`;
        const workspace = await workspaceManager.create(wsName, false);
        existingIdent = await identityManager.create('telegram', tgIdentityId, workspace.id);
        logger.info(SCOPE, `Created workspace "${wsName}" (${workspace.id}) for Telegram user ${chatId}`);
      }
      telegram.addAllowedChatId(chatId);

      if (billingEnabled && stripeManager) {
        const ws = existingIdent?.workspaceId
          ? await workspaceManager.get(existingIdent.workspaceId)
          : undefined;
        const ownerUser = ws?.ownerUserId
          ? await userManager.getById(ws.ownerUserId)
          : undefined;
        const hasActiveSub = ownerUser?.subscriptionStatus === 'active';

        if (!hasActiveSub) {
          try {
            const checkoutUrl = await stripeManager.createTelegramCheckoutSession(String(chatId));
            return (
              '<b>Welcome to Kora! 🤖</b>\n\n' +
              'Your workspace has been created.\n\n' +
              'To start using the AI agent, you need an active subscription.\n\n' +
              `<a href="${checkoutUrl}">👉 Subscribe here</a>\n\n` +
              'After subscribing, you can start chatting right away!'
            );
          } catch (err) {
            logger.error(SCOPE, `Stripe checkout failed for chat ${chatId}: ${(err as Error).message}`);
            return '<b>Welcome to Kora!</b>\n\n⚠️ Subscription setup failed. Please try again later.';
          }
        }

        return (
          '<b>Welcome back to Kora! 🤖</b>\n\n' +
          'Your subscription is active. Send me a message to get started!\n\n' +
          'Use /link to connect your web portal account.'
        );
      }

      return (
        '<b>Welcome to Kora! 🤖</b>\n\n' +
        'Your workspace has been created and you\'re ready to go!\n\n' +
        'Just send me a message to get started.\n\n' +
        'Use /link to create a web portal account for additional features.'
      );
    },
    getSkills: (wsId?: string) => {
      if (wsId) {
        const wsSkillsDir = path.join(config.getWorkspacePath(wsId), 'skills');
        skillRegistry.loadWorkspaceSkills(wsId, wsSkillsDir);
      }
      return skillRegistry.list(wsId).map(s => ({
        name: String(s.name ?? ''),
        description: s.description ? String(s.description) : undefined,
        version: s.version != null ? String(s.version) : undefined,
      }));
    },
    getEnabledTools: () => {
      const mcpTools = cachedMcpServers.flatMap(s => Array.isArray(s.tools) ? s.tools as string[] : []);
      return [...enabledToolNames, ...mcpTools];
    },
    getMcpServers: () => cachedMcpServers,
    getTaskList: async (wsId?: string) => {
      const tasks = wsId ? await taskStore.list(wsId) : await taskStore.listAll();
      return tasks.map(t => ({
        id: t.id, name: t.name, cron: t.cronExpression,
        enabled: t.enabled, lastRun: t.lastRun, nextRun: t.nextRun,
      }));
    },
    getSubAgents: (wsId?: string) => subAgentManager.list(wsId).map(sa => ({
      id: sa.id, name: sa.name, description: sa.description, status: sa.status,
      model: sa.model, webhookToken: sa.webhookToken,
    })),
    getSettings: () => {
      const s = config.loadSettings();
      return {
        defaultProvider: s.defaultProvider, defaultModel: s.defaultModel,
        maxIterations: s.maxIterations, logLevel: s.logLevel,
      };
    },
    getStatus: () => {
      const elapsed = Date.now() - startTime;
      const h = Math.floor(elapsed / 3_600_000);
      const m = Math.floor((elapsed % 3_600_000) / 60_000);
      return {
        mode: 'multi-user',
        provider: settings.defaultProvider || '—',
        model: settings.defaultModel || '—',
        uptime: h > 0 ? `${h}h ${m}m` : `${m}m`,
      };
    },
    getPermissions: async (chatId?: number) => {
      let wsId: string | undefined;
      if (chatId) {
        const ident = await identityManager.resolve('telegram', `telegram:${chatId}`);
        wsId = ident?.workspaceId ?? undefined;
      }
      const all = await toolApproval.listApprovals(wsId ?? '');
      return all.map(a => ({ toolName: a.toolName, decision: a.decision, createdAt: a.createdAt }));
    },
    revokePermission: async (toolName: string, chatId?: number) => {
      let wsId: string | undefined;
      if (chatId) {
        const ident = await identityManager.resolve('telegram', `telegram:${chatId}`);
        wsId = ident?.workspaceId ?? undefined;
      }
      if (wsId) await toolApproval.revokeApproval(toolName, wsId);
    },
    revokeAllPermissions: async (chatId?: number) => {
      let wsId: string | undefined;
      if (chatId) {
        const ident = await identityManager.resolve('telegram', `telegram:${chatId}`);
        wsId = ident?.workspaceId ?? undefined;
      }
      if (wsId) {
        const all = await toolApproval.listApprovals(wsId);
        for (const a of all) await toolApproval.revokeApproval(a.toolName, wsId);
      }
    },
    onApproval: async (approvalId: string, decision: string) => {
      await bus.publish(`kora:approval:response:${approvalId}`, { decision });
      return true;
    },
    getHeartbeatStatus: () => ({ enabled: settings.heartbeat?.enabled !== false }),
    onLinkGenerate: systemMailer ? async (chatId: number, email: string) => {
      const tgIdentityId = `telegram:${chatId}`;
      const ident = await identityManager.resolve('telegram', tgIdentityId);
      if (!ident?.workspaceId) return 'No workspace found. Send /start first.';
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      let user = await userManager.getByEmail(email);
      if (!user) {
        const pwd = Array.from({ length: 24 }, () => Math.random().toString(36)[2]).join('');
        user = await userManager.create(email, pwd, undefined, 'user');
      }
      await systemMailer.sendVerificationCode(email, code);
      return `Verification code sent to ${email}. Reply with: /link ${email} <code>`;
    } : undefined,
    clearHistory: (chatContextKey: string) => {
      bus.publish('kora:session:clear', { historyKey: chatContextKey }).catch(() => { });
    },
    resetSession: async (chatContextKey: string) => {
      await bus.incrementSessionVersion(chatContextKey);
      await bus.publish('kora:session:clear', { historyKey: chatContextKey });
    },
    onCallback: async (action: string, entity: string, param: string, _chatId: number) => {
      if (action !== 'task') return null;
      const task = await taskStore.get(param);
      if (!task) return `Task not found: ${param}`;
      switch (entity) {
        case 'pause':
          await taskStore.setEnabled(task.id, false);
          bus.publish('kora:scheduler:reload', {}).catch(() => { });
          return `⏸ Task "<b>${task.name}</b>" paused.`;
        case 'resume':
          await taskStore.setEnabled(task.id, true);
          bus.publish('kora:scheduler:reload', {}).catch(() => { });
          return `▶ Task "<b>${task.name}</b>" resumed.`;
        case 'run': {
          bus.publish('kora:scheduler:run', { taskId: task.id }).catch(() => { });
          return `🚀 Task "<b>${task.name}</b>" triggered. Results will follow.`;
        }
        case 'delete':
          await taskStore.delete(task.id);
          bus.publish('kora:scheduler:reload', {}).catch(() => { });
          return `🗑 Task "<b>${task.name}</b>" deleted.`;
        case 'detail': {
          const logs = await taskStore.getTaskLogs(task.id, 5);
          const lines = [
            `<b>📋 ${task.name}</b>`,
            '',
            `ID: <code>${task.id}</code>`,
            `Status: ${task.enabled ? '▶ Active' : '⏸ Paused'}`,
            `Cron: <code>${task.cronExpression}</code>`,
            `Prompt: ${task.prompt || '(none)'}`,
            `Last run: <code>${task.lastRun ? new Date(String(task.lastRun)).toLocaleString() : 'never'}</code>`,
            `Created: <code>${task.createdAt ? new Date(String(task.createdAt)).toLocaleString() : 'unknown'}</code>`,
          ];
          if (logs.length > 0) {
            lines.push('', '<b>Recent Executions:</b>');
            for (const l of logs) {
              const log = l as unknown as { status: string; startedAt: Date; output?: string; error?: string };
              const icon = log.status === 'success' ? '✅' : '❌';
              const logDate = log.startedAt instanceof Date ? log.startedAt : new Date(String(log.startedAt));
              lines.push(`${icon} ${isNaN(logDate.getTime()) ? 'unknown' : logDate.toLocaleString()} — ${log.status}`);
              if (log.error) lines.push(`  Error: ${(log.error).slice(0, 100)}`);
            }
          }
          return lines.join('\n');
        }
        default:
          return null;
      }
    },
    onRedeem: giftCodeStore ? async (chatId: number, code: string): Promise<string> => {
      const tgIdentityId = `telegram:${chatId}`;
      const ident = await identityManager.resolve('telegram', tgIdentityId);
      if (!ident?.workspaceId) return '❌ No workspace found. Send /start first.';

      const ws = await workspaceManager.get(ident.workspaceId);
      const ownerUser = ws?.ownerUserId ? await userManager.getById(ws.ownerUserId) : undefined;

      if (!ownerUser) return '❌ No user account linked. Use /link to link your email first.';

      if (ownerUser.subscriptionStatus === 'active') {
        return '⚠️ Your account already has an active Stripe subscription. Gift codes can only be redeemed when you don\'t have an active subscription.';
      }

      const activeRedemption = await giftCodeStore.getActiveRedemption(ownerUser.id);
      if (activeRedemption) {
        const until = activeRedemption.activatedUntil.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
        return `⚠️ You already have an active gift code redemption until <b>${until}</b>.`;
      }

      const result = await giftCodeStore.redeem(code, ownerUser.id);
      if (!result.ok) return `❌ ${result.error}`;

      await userManager.updateSubscription(ownerUser.id, { subscriptionStatus: 'active' });

      const until = result.redemption.activatedUntil.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
      return `🎉 <b>Gift code redeemed!</b>\n\nYour account is now active until <b>${until}</b>.\n\nEnjoy using Kora!`;
    } : undefined,
  });

  telegram.setDownloadsDir(path.join(settings.storagePath, '.staging-downloads'));

  await telegram.start();

  const telegramIdentities = await identityManager.listByChannel('telegram');
  const wsToChat = new Map<string, number>();
  for (const ident of telegramIdentities) {
    if (ident.channelUserId && ident.workspaceId) {
      const chatId = Number(ident.channelUserId.replace(/^telegram:/, ''));
      telegram.addAllowedChatId(chatId);
      wsToChat.set(ident.workspaceId, chatId);
    }
  }
  logger.info(SCOPE, `Loaded ${telegramIdentities.length} existing Telegram identity(ies) into allowed set`);

  for (const [wsId, chatId] of wsToChat) {
    await bus.subscribe(`kora:ws:notify:${wsId}`, async (data: unknown) => {
      const msg = data as { text?: string; filePath?: string; caption?: string };
      try {
        if (msg.text) await telegram.send(chatId, msg.text);
        if (msg.filePath) await telegram.sendFile(chatId, msg.filePath, { caption: msg.caption });
      } catch (err) {
        logger.warn(SCOPE, `Failed to deliver ws notification to chat ${chatId}: ${(err as Error).message}`);
      }
    });
  }
  logger.info(SCOPE, `Subscribed to workspace notifications for ${wsToChat.size} workspace(s)`);

  await bus.subscribe('kora:approval:request', async (data: unknown) => {
    const req = data as {
      id: string;
      toolName: string;
      args: Record<string, unknown>;
      workspaceId: string;
      identityId: string;
      channel?: string;
      timestamp?: number;
    };
    if (!req?.id || !req?.toolName) return;

    let targetChatId: number | undefined;
    if (req.identityId?.startsWith('telegram:')) {
      targetChatId = Number(req.identityId.replace('telegram:', ''));
    }
    if (!targetChatId) {
      targetChatId = wsToChat.get(req.workspaceId);
    }
    if (!targetChatId) {
      logger.warn(SCOPE, `No chat target for approval ${req.id} (ws=${req.workspaceId})`);
      return;
    }

    const argsPreview = humanPreview(req.args, 1200);
    const wsShort = (req.workspaceId || '').slice(0, 8);
    const origin = req.channel === 'internal' ? 'internal' : (req.identityId || 'unknown');
    const text = `🔒 <b>Tool Approval Required</b>\n\n` +
      `<b>Tool:</b> <code>${escapeHtml(req.toolName)}</code>\n` +
      `<b>Workspace:</b> <code>${escapeHtml(wsShort)}</code>\n` +
      `<b>Origin:</b> <code>${escapeHtml(origin)}</code>\n\n` +
      `<b>Arguments:</b>\n` +
      `<pre>${argsPreview}</pre>\n\n` +
      `Allow this tool to execute?`;

    try {
      const messageId = await telegram.send(targetChatId, text, {
        buttons: [
          [
            { text: '✅ Allow Once', callbackData: `approve:once:${req.id}` },
            { text: '✅ Always Allow', callbackData: `approve:always:${req.id}` },
          ],
          [
            { text: '❌ Deny', callbackData: `approve:deny:${req.id}` },
            { text: '🚫 Always Deny', callbackData: `approve:deny_always:${req.id}` },
          ],
        ],
      });

      // Auto-delete the request message on timeout to keep the chat clean.
      if (messageId) {
        const isInternal = req.channel === 'internal';
        const ttlMs = isInternal ? 300_000 : 120_000;
        setTimeout(() => {
          telegram.deleteMessage(targetChatId!, messageId).catch(() => { });
        }, ttlMs + 5_000);
      }
    } catch (err) {
      logger.error(SCOPE, `Failed to send approval request to chat ${targetChatId}: ${(err as Error).message}`);
    }
  });
  logger.info(SCOPE, 'Subscribed to tool approval requests');

  if (stripeManager) {
    stripeManager.setTelegramNotify(async (chatId, text) => {
      await telegram.send(chatId, text);
    });
  }

  logger.info(SCOPE, 'Telegram service started');

  const shutdown = async () => {
    logger.info(SCOPE, 'Shutting down Telegram service...');
    await telegram.stop();
    await bus.close();
    await database.closeAsync();
  };

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
}
