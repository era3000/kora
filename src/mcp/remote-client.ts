import type { IMcpClient } from './client.js';
import type { ToolDefinition } from '../core/types.js';
import { logger } from '../core/logger.js';

const SCOPE = 'remote-mcp';

/**
 * MCP client that delegates to a remote MCP service over HTTP.
 * Used by workers to access global/admin MCP servers without
 * spawning local stdio processes.
 */
export class RemoteMcpClient implements IMcpClient {
  private _tools: ToolDefinition[] = [];
  private _connected = false;

  constructor(private baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  get tools(): ToolDefinition[] {
    return this._tools;
  }

  get serverName(): string {
    return `remote:${this.baseUrl}`;
  }

  get isConnected(): boolean {
    return this._connected;
  }

  async connect(): Promise<void> {
    const MAX_RETRIES = 5;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      await this.refreshTools();
      if (this._connected) {
        logger.info(SCOPE, `Connected to MCP service at ${this.baseUrl} (${this._tools.length} tools)`);
        return;
      }
      if (attempt < MAX_RETRIES) {
        const delay = attempt * 2000;
        logger.info(SCOPE, `MCP service not ready, retrying in ${delay / 1000}s (attempt ${attempt}/${MAX_RETRIES})`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
    logger.warn(SCOPE, `Could not connect to MCP service at ${this.baseUrl} after ${MAX_RETRIES} attempts`);
  }

  async refreshTools(): Promise<ToolDefinition[]> {
    try {
      const res = await fetch(`${this.baseUrl}/tools`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }
      this._tools = (await res.json()) as ToolDefinition[];
      this._connected = true;
      return this._tools;
    } catch (err) {
      logger.warn(SCOPE, `Failed to fetch tools from MCP service: ${(err as Error).message}`);
      this._connected = false;
      return this._tools;
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    try {
      const res = await fetch(`${this.baseUrl}/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName: name, args }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        const errText = await res.text();
        return JSON.stringify({ ok: false, error: `MCP service error: ${errText}` });
      }
      const data = (await res.json()) as { ok: boolean; result?: string; error?: string };
      if (data.error) {
        return JSON.stringify({ ok: false, error: data.error });
      }
      return data.result ?? JSON.stringify({ ok: true });
    } catch (err) {
      return JSON.stringify({ ok: false, error: `MCP service unreachable: ${(err as Error).message}` });
    }
  }

  async disconnect(): Promise<void> {
    this._tools = [];
    this._connected = false;
  }
}
