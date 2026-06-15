/**
 * Standalone mail indexer service.
 *
 * Runs background mail indexing (RAG) as an independent process.
 * Connects to PostgreSQL for mail delegation state and vector storage.
 */

import { getConfig } from '../core/config.js';
import { logger } from '../core/logger.js';
import { DatabaseManager } from '../core/database.js';
import { DelegationManager } from '../tools/mail-delegation/index.js';
import { MailIndexer } from '../tools/mail-delegation/indexer.js';
import { createMessageBus } from '../core/message-bus.js';
import type { EmbeddingProvider } from '../core/vector-store.js';

const SCOPE = 'mail-indexer-service';

export async function startMailIndexerService(): Promise<void> {
  const config = getConfig();
  if (!config.isConfigured()) {
    logger.error(SCOPE, 'Kora is not configured.');
    process.exit(1);
  }

  const settings = config.loadSettings();
  logger.setLevel(settings.logLevel);

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) { logger.error(SCOPE, 'DATABASE_URL required'); process.exit(1); }

  const database = new DatabaseManager(databaseUrl);
  await database.enablePostgres();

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

  const embeddingConfig = settings.embedding;
  let embeddingProvider: EmbeddingProvider;

  const providerConfigs = config.loadProviders();
  if (embeddingConfig?.provider === 'openai') {
    const key = embeddingConfig.apiKey || providerConfigs.find(p => p.type === 'openai' && p.apiKey)?.apiKey;
    if (key) {
      const { OpenAIEmbeddingProvider } = await import('../core/vector-store.js');
      embeddingProvider = new OpenAIEmbeddingProvider(key, embeddingConfig.model);
    } else {
      const { WorkerEmbeddingProvider } = await import('../core/vector-store.js');
      embeddingProvider = new WorkerEmbeddingProvider();
    }
  } else {
    const { WorkerEmbeddingProvider } = await import('../core/vector-store.js');
    embeddingProvider = new WorkerEmbeddingProvider();
  }

  const { ContentGuard } = await import('../core/content-guard.js');
  const contentGuard = new ContentGuard(embeddingProvider);
  await contentGuard.initialize();

  const mailIndexer = new MailIndexer(database.async, delegationManager, config, embeddingProvider, contentGuard);
  await mailIndexer.initTables();

  const allDelegations = await delegationManager.listAll();
  const workspaceIds = [...new Set(allDelegations.map(d => d.workspaceId))];
  for (const wsId of workspaceIds) {
    const wsSettings = config.loadWorkspaceSettings(wsId) as unknown as Record<string, unknown>;
    const security = wsSettings.mail_delegation_security as Record<string, unknown> | undefined;
    if (security?.sensitiveMailFilter !== undefined) {
      mailIndexer.setSensitiveMailFilter(security.sensitiveMailFilter !== false);
    }
    mailIndexer.startIndexing(wsId).catch(err => {
      logger.error(SCOPE, `Indexer start failed for workspace ${wsId}: ${(err as Error).message}`);
    });
  }

  logger.info(SCOPE, `Mail indexer service started for ${workspaceIds.length} workspace(s)`);

  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    const bus = await createMessageBus(redisUrl);

    await bus.subscribe('kora:mail-indexer:start', async (data: unknown) => {
      const msg = data as Record<string, unknown>;
      const wsId = msg.workspaceId as string;
      if (!wsId) return;
      logger.info(SCOPE, `Received start indexing signal for workspace ${wsId}`);
      mailIndexer.startIndexing(wsId).catch(err => {
        logger.error(SCOPE, `Indexer start failed for workspace ${wsId}: ${(err as Error).message}`);
      });
    });

    await bus.subscribe('kora:mail-indexer:stop', async (data: unknown) => {
      const msg = data as Record<string, unknown>;
      const wsId = msg.workspaceId as string;
      if (!wsId) return;
      logger.info(SCOPE, `Received stop indexing signal for workspace ${wsId}`);
      mailIndexer.stopIndexing(wsId);
    });

    logger.info(SCOPE, 'Subscribed to mail indexer Redis signals');
  }

  const shutdown = async () => {
    logger.info(SCOPE, 'Shutting down mail indexer service...');
    mailIndexer.stopAll();
    mailIndexer.closeVectorStores();
    if ('destroy' in embeddingProvider) {
      await (embeddingProvider as any).destroy();
    }
    await database.closeAsync();
  };

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());

  await new Promise(() => {}); // keep alive
}
