/**
 * Dedicated MCP service for multi-user Docker deployments.
 *
 * Runs global/admin stdio MCP servers in an isolated container with
 * Node, Python, uvx and other runtimes pre-installed. Exposes an
 * HTTP API that workers and the web service use to list tools and
 * execute tool calls.
 *
 * Does NOT handle per-workspace (user) SSE MCP servers — those
 * connect directly from workers.
 */

import http from 'node:http';
import { McpManager } from '../mcp/manager.js';
import { ConfigManager } from '../core/config.js';
import { logger } from '../core/logger.js';

const SCOPE = 'mcp-service';
const PORT = Number(process.env.MCP_SERVICE_PORT) || 3130;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

export async function runMcpService(): Promise<void> {
  logger.info(SCOPE, 'Starting MCP service...');

  const config = new ConfigManager();
  const mcpManager = new McpManager(config.toolsPath);

  await mcpManager.connectAll();
  logger.info(SCOPE, `Connected ${mcpManager.getConnectedCount()} global MCP server(s), ${mcpManager.getToolDefinitions().length} tool(s)`);

  let bus: { subscribe: (ch: string, cb: (data: unknown) => Promise<void>) => Promise<void> } | null = null;
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    try {
      const { createMessageBus } = await import('../core/message-bus.js');
      bus = await createMessageBus(redisUrl);
      await bus.subscribe('kora:mcp:reload', async () => {
        logger.info(SCOPE, 'MCP reload signal received — reconnecting');
        try {
          await mcpManager.disconnectAll();
          await mcpManager.connectAll();
          logger.info(SCOPE, `Reloaded: ${mcpManager.getConnectedCount()} server(s), ${mcpManager.getToolDefinitions().length} tool(s)`);
        } catch (err) {
          logger.error(SCOPE, `Reload failed: ${(err as Error).message}`);
        }
      });
      logger.info(SCOPE, 'Subscribed to kora:mcp:reload');
    } catch (err) {
      logger.warn(SCOPE, `Redis not available: ${(err as Error).message}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, {
          ok: true,
          servers: mcpManager.getConnectedCount(),
          tools: mcpManager.getToolDefinitions().length,
        });
        return;
      }

      if (method === 'GET' && pathname === '/tools') {
        sendJson(res, mcpManager.getToolDefinitions());
        return;
      }

      if (method === 'POST' && pathname === '/tools/call') {
        const body = JSON.parse(await readBody(req));
        const { toolName, args } = body as { toolName: string; args: Record<string, unknown> };
        if (!toolName) {
          sendJson(res, { ok: false, error: 'Missing toolName' }, 400);
          return;
        }
        const result = await mcpManager.callTool(toolName, args ?? {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
        return;
      }

      if (method === 'GET' && pathname === '/servers') {
        sendJson(res, mcpManager.listServersWithTools());
        return;
      }

      if (method === 'POST' && pathname === '/servers/install') {
        const body = JSON.parse(await readBody(req));
        const { source, env, args, transport, url: serverUrl, command, name } = body as Record<string, unknown>;
        const result = await mcpManager.install(
          (source as string) ?? '',
          {
            env: env as Record<string, string> | undefined,
            args: args as string[] | undefined,
            transport: transport as 'stdio' | 'sse' | undefined,
            url: serverUrl as string | undefined,
            command: command as string | undefined,
            name: name as string | undefined,
          },
        );
        sendJson(res, { ok: true, server: result });
        return;
      }

      if (method === 'DELETE' && pathname.startsWith('/servers/')) {
        const serverId = pathname.slice('/servers/'.length);
        if (!serverId) {
          sendJson(res, { ok: false, error: 'Missing server ID' }, 400);
          return;
        }
        const removed = mcpManager.remove(serverId);
        sendJson(res, { ok: removed });
        return;
      }

      if (method === 'PUT' && pathname.startsWith('/servers/')) {
        const serverId = pathname.slice('/servers/'.length);
        const body = JSON.parse(await readBody(req));
        const result = mcpManager.update(serverId, body);
        if (!result) {
          sendJson(res, { ok: false, error: 'Not found' }, 404);
          return;
        }
        sendJson(res, { ok: true, server: result });
        return;
      }

      if (method === 'POST' && pathname.startsWith('/servers/') && pathname.endsWith('/reconnect')) {
        const serverId = pathname.slice('/servers/'.length).replace(/\/reconnect$/, '');
        const serverConfig = mcpManager.getServer(serverId);
        if (!serverConfig) {
          sendJson(res, { ok: false, error: 'Not found' }, 404);
          return;
        }
        const client = await mcpManager.connectServer(serverConfig);
        sendJson(res, { ok: true, tools: client.tools.map(t => t.name) });
        return;
      }

      if (method === 'POST' && pathname === '/servers/enable') {
        const body = JSON.parse(await readBody(req));
        const { server_id, enabled } = body as { server_id: string; enabled: boolean };
        const success = mcpManager.setEnabled(server_id, enabled);
        if (!success) {
          sendJson(res, { ok: false, error: 'Not found' }, 404);
          return;
        }
        if (enabled) {
          const serverConfig = mcpManager.getServer(server_id);
          if (serverConfig) {
            try { await mcpManager.connectServer(serverConfig); } catch { /* logged internally */ }
          }
        }
        sendJson(res, { ok: true });
        return;
      }

      sendJson(res, { error: 'Not found' }, 404);
    } catch (err) {
      logger.error(SCOPE, `Request error ${method} ${pathname}: ${(err as Error).message}`);
      sendJson(res, { ok: false, error: (err as Error).message }, 500);
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    logger.info(SCOPE, `MCP service listening on port ${PORT}`);
  });

  const shutdown = async (signal: string) => {
    logger.info(SCOPE, `${signal} received, shutting down...`);
    server.close();
    await mcpManager.disconnectAll();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
