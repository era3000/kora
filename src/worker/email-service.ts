/**
 * Standalone Email channel service.
 *
 * Connects to configured IMAP/Gmail accounts, listens for incoming emails,
 * enqueues events into the Redis job queue, and relays worker responses
 * back to the user via email replies.
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { getConfig } from '../core/config.js';
import { logger } from '../core/logger.js';
import { DatabaseManager } from '../core/database.js';
import { IdentityManager } from '../core/identity.js';
import { WorkspaceManager } from '../core/workspace.js';
import { createMessageBus, createQueuedEvent } from '../core/message-bus.js';
import type { IncomingEvent, OutgoingEvent } from '../core/types.js';

const SCOPE = 'email-service';
const JOB_QUEUE = 'kora:agent:jobs';

function stableSessionId(key: string): string {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export async function startEmailService(): Promise<void> {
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

  const channelConfigs = config.loadChannels();
  const emailCfg = channelConfigs.find(c => (c.type === 'email' || c.type === 'gmail') && c.enabled);

  const activeSessions = new Set<string>();

  const onMessage = async (event: IncomingEvent) => {
    const fromAddress = (event.metadata?.from as string) || '';
    const historyKey = event.metadata?.historyKey as string || `email:${fromAddress}:unknown`;

    const identity = await identityManager.resolve('email', event.identityId);
    if (!identity && settings.multiUser) {
      logger.warn(SCOPE, `Unknown email identity ${event.identityId}, dropping`);
      return;
    }

    const wsId = identity?.workspaceId
      ?? (settings.multiUser ? undefined : (await workspaceManager.ensureDefault()).id);
    if (!wsId) {
      logger.warn(SCOPE, `No workspace for email identity ${event.identityId}, dropping`);
      return;
    }

    const version = await bus.getSessionVersion(historyKey);
    const sessionId = await bus.getOrCreateSessionId(historyKey, version);

    event.metadata = {
      ...event.metadata,
      workspaceId: wsId,
      sessionId,
      historyKey,
      routingKey: historyKey,
    };

    if (activeSessions.has(historyKey)) {
      await bus.pushPendingMessage(wsId, historyKey, event.content);
      logger.info(SCOPE, `Session ${historyKey} busy — queued email message as pending`);
      return;
    }

    activeSessions.add(historyKey);

    const serializable: IncomingEvent = {
      channel: event.channel,
      identityId: event.identityId,
      type: event.type,
      content: event.content,
      metadata: event.metadata,
      attachments: event.attachments,
    };
    const queuedEvent = createQueuedEvent(wsId, serializable);
    const replyChannel = queuedEvent.replyChannel;
    const interimChannel = replyChannel.replace(/^reply:/, 'interim:');

    const replyTo = event.metadata?.from as string;
    const subject = event.metadata?.subject as string || 'Re: message';
    const inReplyTo = event.metadata?.messageId as string;

    const sendEmailReply = async (text: string) => {
      if (!text || !emailChannel || !replyTo) return;
      try {
        await emailChannel.send(replyTo, `Re: ${subject}`, text, {
          inReplyTo: inReplyTo || '', references: inReplyTo || '',
        });
        logger.info(SCOPE, `Sent email reply to ${replyTo}: ${text.slice(0, 80)}`);
      } catch (err) {
        logger.error(SCOPE, `Email reply delivery error: ${(err as Error).message}`);
      }
    };

    await bus.subscribe(interimChannel, async (data: unknown) => {
      const msg = data as { type: string; text?: string };
      if (msg.type === 'interim' && msg.text) {
        await sendEmailReply(msg.text);
      } else if (msg.type === 'update_last' && msg.text) {
        await sendEmailReply(msg.text);
      }
    });

    await bus.subscribe(replyChannel, async (data: unknown) => {
      try {
        const reply = data as OutgoingEvent;
        if (reply.content) {
          await sendEmailReply(reply.content);
        }
      } catch (err) {
        logger.error(SCOPE, `Reply delivery error: ${(err as Error).message}`);
      } finally {
        activeSessions.delete(historyKey);
        bus.unsubscribe(replyChannel).catch(() => {});
        bus.unsubscribe(interimChannel).catch(() => {});
      }
    });

    await bus.enqueue(JOB_QUEUE, queuedEvent);
    logger.info(SCOPE, `Enqueued email job ${queuedEvent.id} from ${fromAddress} for ws=${wsId}`);
  };

  type EmailSender = { send: (to: string, subject: string, body: string, opts?: Record<string, string>) => Promise<void>; stop?: () => Promise<void> | void };
  let emailChannel: EmailSender | null = null;

  const startChannel = async (cfg: typeof emailCfg) => {
    if (!cfg) return;
    if (emailChannel?.stop) {
      try { await emailChannel.stop(); } catch { /* ok */ }
    }
    emailChannel = null;

    if (cfg.type === 'gmail') {
      const { GmailChannel } = await import('../channels/gmail/index.js');
      const raw = cfg.config as unknown as Record<string, unknown>;
      const gmailCfg = {
        clientId: (raw.clientId as string) || '',
        clientSecret: (raw.clientSecret as string) || '',
        refreshToken: (raw.refreshToken as string) || '',
        credentialsPath: (raw.credentialsPath as string) || path.join(settings.storagePath, 'gmail-credentials.json'),
        tokenPath: (raw.tokenPath as string) || path.join(settings.storagePath, 'gmail-token.json'),
        allowedSenders: (raw.allowedSenders as string[]) || [],
        pollIntervalSeconds: (raw.pollIntervalSeconds as number) || 30,
      };
      const gmail = new GmailChannel(gmailCfg, {
        onMessage,
        onTokenRefresh: () => Promise.resolve(),
      });
      await gmail.start();
      emailChannel = gmail;
      logger.info(SCOPE, 'Gmail channel started');
    } else {
      const { EmailChannel } = await import('../channels/email/index.js');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const email = new EmailChannel(cfg.config as any, { onMessage });
      await email.start();
      emailChannel = email;
      logger.info(SCOPE, 'IMAP email channel started');
    }
  };

  if (emailCfg) {
    await startChannel(emailCfg);
  } else {
    logger.warn(SCOPE, 'No email channel configured yet — waiting for config reload');
  }

  await bus.subscribe('kora:config:reload', async (data: unknown) => {
    const msg = data as Record<string, unknown>;
    if (msg.type !== 'channels' && msg.type !== 'settings') return;
    logger.info(SCOPE, 'Config reload signal received — checking for email channel changes');
    try {
      const freshChannels = config.loadChannels();
      const freshEmailCfg = freshChannels.find(c => (c.type === 'email' || c.type === 'gmail') && c.enabled);
      if (freshEmailCfg) {
        await startChannel(freshEmailCfg);
      } else {
        logger.info(SCOPE, 'No enabled email channel found after reload');
      }
    } catch (err) {
      logger.error(SCOPE, `Config reload failed: ${(err as Error).message}`);
    }
  });

  logger.info(SCOPE, 'Email service started');

  const shutdown = async () => {
    logger.info(SCOPE, 'Shutting down email service...');
    if (emailChannel?.stop) { try { await emailChannel.stop(); } catch { /* ok */ } }
    await bus.close();
    await database.closeAsync();
  };

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
}
