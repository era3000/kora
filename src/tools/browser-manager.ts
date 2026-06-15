import type { Browser, Page, BrowserContext } from 'playwright-core';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { logger } from '../core/logger.js';

const SCOPE = 'browser-mgr';
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
const CONTAINER_STARTUP_TIMEOUT_MS = 60_000;
const CDP_PORT_BASE = 13000;

interface BrowserSession {
  browser: Browser;
  context: BrowserContext;
  page: Page | null;
  containerId: string | null;
  cdpUrl: string;
  inactivityTimer: ReturnType<typeof setTimeout> | null;
  lastUsed: number;
}

function spawnCollect(
  cmd: string,
  args: string[],
  timeout: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) { child.kill('SIGTERM'); }
    }, timeout);

    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

    child.on('close', (code) => {
      finished = true;
      clearTimeout(timer);
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: code ?? 1 });
    });
    child.on('error', (err) => {
      finished = true;
      clearTimeout(timer);
      resolve({ stdout: '', stderr: err.message, exitCode: 1 });
    });
  });
}

export class BrowserManager {
  private sessions = new Map<string, BrowserSession>();
  private portCounter = CDP_PORT_BASE;
  private browserImage: string;
  private browserNetwork: string;
  private isolationMode: 'container' | 'shared' | 'local';

  constructor() {
    this.browserImage = process.env.CLOAKBROWSER_IMAGE || 'cloakhq/cloakbrowser:latest';
    this.browserNetwork = process.env.CLOAKBROWSER_NETWORK || '';

    if (process.env.CLOAKBROWSER_ISOLATION === 'container') {
      this.isolationMode = 'container';
    } else if (process.env.CLOAKBROWSER_CDP_URL) {
      this.isolationMode = 'shared';
    } else {
      this.isolationMode = 'local';
    }

    logger.info(SCOPE, `Browser isolation mode: ${this.isolationMode}`);
  }

  async getPage(workspaceId: string): Promise<Page> {
    let session = this.sessions.get(workspaceId);

    if (session) {
      if (!session.browser.isConnected()) {
        await this.destroySession(workspaceId);
        session = undefined;
      }
    }

    if (!session) {
      session = await this.createSession(workspaceId);
      this.sessions.set(workspaceId, session);
    }

    this.resetTimer(workspaceId, session);

    if (!session.page || session.page.isClosed()) {
      session.page = await session.context.newPage();
    }

    session.lastUsed = Date.now();
    return session.page;
  }

  async closeSession(workspaceId: string): Promise<void> {
    await this.destroySession(workspaceId);
  }

  async destroyAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.allSettled(ids.map(id => this.destroySession(id)));
    logger.info(SCOPE, `Destroyed ${ids.length} browser session(s)`);
  }

  private async createSession(workspaceId: string): Promise<BrowserSession> {
    switch (this.isolationMode) {
      case 'container':
        return this.createContainerSession(workspaceId);
      case 'shared':
        return this.createSharedSession(workspaceId);
      case 'local':
        return this.createLocalSession(workspaceId);
    }
  }

  private async createContainerSession(workspaceId: string): Promise<BrowserSession> {
    const containerName = `kora-browser-${workspaceId.slice(0, 8)}-${randomUUID().slice(0, 6)}`;

    const args: string[] = [
      'run', '-d',
      '--name', containerName,
      '--shm-size', '2g',
      '--memory', '1g',
      '--cpus', '1',
    ];

    if (this.browserNetwork) {
      args.push('--network', this.browserNetwork);
    }

    args.push(this.browserImage);
    args.push('cloakserve');

    const cmdStr = `docker ${args.join(' ')}`;
    logger.info(SCOPE, `Creating browser container: ${containerName} (workspace: ${workspaceId.slice(0, 8)})`);
    logger.debug(SCOPE, `Command: ${cmdStr}`);

    const result = await spawnCollect('docker', args, 120_000);

    if (result.exitCode !== 0) {
      logger.error(SCOPE, `docker run failed (exit ${result.exitCode}): stdout=${result.stdout} stderr=${result.stderr}`);
      throw new Error(`Failed to start browser container: ${result.stderr || result.stdout}`);
    }

    const containerId = result.stdout.trim().slice(0, 12);
    logger.info(SCOPE, `Container created: ${containerId}`);

    await new Promise(r => setTimeout(r, 3000));

    const inspect = await spawnCollect(
      'docker', ['inspect', '-f', '{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}', containerId],
      5_000,
    );
    const [running, exitCode, oomKilled] = inspect.stdout.trim().split(' ');

    if (running !== 'true') {
      const logs = await spawnCollect('docker', ['logs', containerId], 5_000);
      const logOutput = [logs.stdout, logs.stderr].filter(Boolean).join('\n') || '(no logs)';
      logger.error(SCOPE, `Container ${containerId} exited (code=${exitCode}, OOM=${oomKilled}). Logs:\n${logOutput}`);
      await spawnCollect('docker', ['rm', '-f', containerId], 5_000);
      throw new Error(`Browser container crashed (exit=${exitCode}, OOM=${oomKilled}). Logs: ${logOutput.slice(0, 500)}`);
    }

    const cdpHost = this.browserNetwork ? containerName : 'localhost';
    const cdpPort = 9222;
    const cdpUrl = `http://${cdpHost}:${cdpPort}`;

    logger.info(SCOPE, `Container running, waiting for CDP at ${cdpUrl}`);
    await this.waitForCdp(cdpUrl, containerId, containerName);

    const { chromium } = await import('playwright-core');
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });

    logger.info(SCOPE, `Browser container ready: ${containerName} → ${cdpUrl}`);

    return {
      browser,
      context,
      page: null,
      containerId,
      cdpUrl,
      inactivityTimer: null,
      lastUsed: Date.now(),
    };
  }

  private async createSharedSession(workspaceId: string): Promise<BrowserSession> {
    const cdpUrl = process.env.CLOAKBROWSER_CDP_URL!;
    logger.info(SCOPE, `Connecting to shared browser (workspace: ${workspaceId.slice(0, 8)}) at ${cdpUrl}`);

    const { chromium } = await import('playwright-core');
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });

    return {
      browser,
      context,
      page: null,
      containerId: null,
      cdpUrl,
      inactivityTimer: null,
      lastUsed: Date.now(),
    };
  }

  private async createLocalSession(_workspaceId: string): Promise<BrowserSession> {
    logger.info(SCOPE, 'Launching local stealth browser (CloakBrowser)');
    const { launch } = await import('cloakbrowser');
    const browser = await launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });

    return {
      browser,
      context,
      page: null,
      containerId: null,
      cdpUrl: '',
      inactivityTimer: null,
      lastUsed: Date.now(),
    };
  }

  private async checkContainerRunning(containerId: string): Promise<boolean> {
    const check = await spawnCollect(
      'docker', ['inspect', '-f', '{{.State.Running}}', containerId], 5_000,
    );
    return check.exitCode === 0 && check.stdout.trim() === 'true';
  }

  private async waitForCdp(cdpUrl: string, containerId: string, containerName: string): Promise<void> {
    const start = Date.now();
    const httpUrl = cdpUrl.replace('ws://', 'http://').replace('wss://', 'https://') + '/json/version';
    let lastError = '';

    while (Date.now() - start < CONTAINER_STARTUP_TIMEOUT_MS) {
      const running = await this.checkContainerRunning(containerId);
      if (!running) {
        const logs = await spawnCollect('docker', ['logs', '--tail', '20', containerId], 5_000);
        await spawnCollect('docker', ['rm', '-f', containerId], 5_000);
        throw new Error(`Browser container ${containerName} died during startup. Logs: ${(logs.stdout || logs.stderr).slice(0, 500)}`);
      }

      try {
        const response = await fetch(httpUrl, { signal: AbortSignal.timeout(3000) });
        if (response.ok) {
          logger.debug(SCOPE, `CDP ready after ${Date.now() - start}ms`);
          return;
        }
        lastError = `HTTP ${response.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    logger.error(SCOPE, `CDP not ready after ${CONTAINER_STARTUP_TIMEOUT_MS / 1000}s. Last error: ${lastError}`);
    await spawnCollect('docker', ['rm', '-f', containerId], 10_000);
    throw new Error(`Browser container did not become ready within ${CONTAINER_STARTUP_TIMEOUT_MS / 1000}s (${lastError})`);
  }

  private resetTimer(workspaceId: string, session: BrowserSession): void {
    if (session.inactivityTimer) clearTimeout(session.inactivityTimer);
    session.inactivityTimer = setTimeout(async () => {
      logger.info(SCOPE, `Browser session for workspace ${workspaceId.slice(0, 8)} expired (inactivity)`);
      await this.destroySession(workspaceId);
    }, INACTIVITY_TIMEOUT_MS);
  }

  private async destroySession(workspaceId: string): Promise<void> {
    const session = this.sessions.get(workspaceId);
    if (!session) return;

    this.sessions.delete(workspaceId);

    if (session.inactivityTimer) clearTimeout(session.inactivityTimer);

    try { await session.browser.close(); } catch { /* already closed */ }

    if (session.containerId) {
      logger.info(SCOPE, `Removing browser container ${session.containerId} (workspace: ${workspaceId.slice(0, 8)})`);
      await spawnCollect('docker', ['rm', '-f', session.containerId], 10_000).catch(() => { });
    }
  }
}

let _instance: BrowserManager | null = null;

export function getBrowserManager(): BrowserManager {
  if (!_instance) _instance = new BrowserManager();
  return _instance;
}
