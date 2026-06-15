import type { Page, ElementHandle } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { join, resolve as pathResolve } from 'node:path';
import type { ToolDefinition } from '../core/types.js';
import { logger } from '../core/logger.js';
import { getBrowserManager } from './browser-manager.js';

const SCOPE = 'browser-tool';
const REF_ATTR = 'data-kora-ref';

const INTERACTIVE_SELECTOR =
  'a, button, input, textarea, select, details, summary, ' +
  '[role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick]';

const BLOCKED_URL_SCHEMES = ['file:', 'javascript:', 'data:', 'vbscript:', 'ftp:'];
const BLOCKED_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', 'metadata.google.internal', '169.254.169.254'];

function validateUrl(url: string): { valid: boolean; reason?: string } {
  try {
    const parsed = new URL(url);

    if (BLOCKED_URL_SCHEMES.includes(parsed.protocol)) {
      return { valid: false, reason: `Blocked URL scheme: ${parsed.protocol}` };
    }

    const hostname = parsed.hostname.toLowerCase();
    if (BLOCKED_HOSTS.includes(hostname)) {
      return { valid: false, reason: `Blocked host: ${hostname} (SSRF protection)` };
    }

    if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(hostname)) {
      return { valid: false, reason: `Blocked private IP range: ${hostname}` };
    }

    return { valid: true };
  } catch {
    return { valid: false, reason: `Invalid URL: ${url}` };
  }
}

export interface BrowserToolContext {
  screenshotDir: string;
  workspaceId: string;
}

export const browserToolDefinitions: ToolDefinition[] = [
  {
    name: 'browser_navigate',
    description: 'Navigate the headless browser to a URL. Returns page title, URL, and a simplified DOM structure with interactive elements. Each element has a unique [ref=N] attribute you can use with browser_click or browser_fill.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to navigate to' },
        wait_for: { type: 'string', description: 'Optional CSS selector to wait for before returning' },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_get_dom',
    description: 'Get a simplified DOM snapshot of the current page showing interactive elements (links, buttons, inputs, forms, selects). Each element has a unique [ref=N] attribute you can use with browser_click or browser_fill.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector to scope the DOM extraction' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Take a screenshot of the current page or a specific element. Optionally navigate to a URL first.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional URL to navigate to before taking the screenshot' },
        selector: { type: 'string', description: 'Optional CSS selector to capture instead of full page' },
      },
    },
  },
  {
    name: 'browser_extract_text',
    description: 'Extract visible text content from the current page or a URL, optionally scoped to a CSS selector.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional URL to navigate to first (if omitted, uses current page)' },
        selector: { type: 'string', description: 'Optional CSS selector to limit text extraction' },
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element on the current page. Use [ref=N] from browser_get_dom (e.g. "[ref=3]") or a standard CSS selector. Returns updated page info after click.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector or [ref=N] of the element to click' },
      },
      required: ['selector'],
    },
  },
  {
    name: 'browser_fill',
    description: 'Type text into an input/textarea on the current page. Clears existing content first. Use [ref=N] from browser_get_dom or a standard CSS selector.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector or [ref=N] of the input element' },
        value: { type: 'string', description: 'Value to type into the field' },
      },
      required: ['selector', 'value'],
    },
  },
  {
    name: 'browser_select',
    description: 'Select an option from a <select> dropdown element. Use [ref=N] from browser_get_dom or a standard CSS selector.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector or [ref=N] of the select element' },
        value: { type: 'string', description: 'Value of the option to select' },
      },
      required: ['selector', 'value'],
    },
  },
  {
    name: 'browser_evaluate',
    description: 'Execute JavaScript in the page context and return the result. Use for complex interactions not covered by other tools.',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate in the page' },
      },
      required: ['expression'],
    },
  },
  {
    name: 'browser_wait',
    description: 'Wait for a condition: a CSS selector to appear, navigation to complete, or a fixed delay.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to wait for' },
        timeout_ms: { type: 'number', description: 'Max wait time in ms (default: 10000)' },
      },
    },
  },
];

/**
 * Inject data-kora-ref attributes into the live DOM and return a serialised
 * snapshot of all interactive elements. This ensures that [ref=N] selectors
 * used later by browser_click / browser_fill actually resolve.
 */
async function extractDom(p: Page, scope?: string): Promise<string> {
  const title = await p.title();
  const url = p.url();
  const scopeSel = scope || 'body';

  type DomElement = { tag: string; attrs: Record<string, string>; text: string };

  // Clear stale refs from a previous extraction
  await p.evaluate((attr) => {
    for (const el of (globalThis as any).document.querySelectorAll(`[${attr}]`)) {
      el.removeAttribute(attr);
    }
  }, REF_ATTR).catch(() => {});

  const query = scopeSel === 'body'
    ? INTERACTIVE_SELECTOR
    : INTERACTIVE_SELECTOR.split(',').map(s => `${scopeSel} ${s.trim()}`).join(', ');

  // $$eval runs in the browser context with direct access to matched elements
  const elements = await p.$$eval(
    query,
    (els: any[], refAttr: string) => els.map((el: any, i: number) => {
      const ref = String(i + 1);
      el.setAttribute(refAttr, ref);

      const tag = el.tagName.toLowerCase();
      const attrs: Record<string, string> = { ref };

      if (tag === 'a' && el.href) attrs.href = el.href;
      if (tag === 'input') {
        attrs.type = el.type || 'text';
        if (el.name) attrs.name = el.name;
        if (el.value && el.type !== 'password') attrs.value = el.value.slice(0, 50);
        if (el.placeholder) attrs.placeholder = el.placeholder;
      }
      if (tag === 'textarea' && el.name) attrs.name = el.name;
      if (tag === 'select' && el.name) attrs.name = el.name;
      if (el.id) attrs.id = el.id;
      if (el.className && typeof el.className === 'string') {
        const cls = el.className.trim().slice(0, 60);
        if (cls) attrs['class'] = cls;
      }

      const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      return { tag, attrs, text };
    }),
    REF_ATTR,
  ).catch(() => [] as DomElement[]);

  const lines = [`Page: ${title}`, `URL: ${url}`, '---'];

  if (elements.length > 0) {
    for (const el of elements) {
      const attrStr = Object.entries(el.attrs).map(([k, v]) => `${k}="${v}"`).join(' ');
      lines.push(`<${el.tag} ${attrStr}>${el.text}</${el.tag}>`);
    }
  } else {
    lines.push('(No interactive elements found)');
    const textPreview = await p.$eval(scopeSel, (el) =>
      (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 2000),
    ).catch(() => '');
    if (textPreview) {
      lines.push('Text preview:');
      lines.push(textPreview);
    }
  }

  return lines.join('\n');
}

/**
 * Resolve a selector that may use the [ref=N] shorthand from extractDom.
 * Converts "[ref=5]" → "[data-kora-ref='5']" so it matches the live DOM.
 * Regular CSS selectors pass through unchanged.
 */
function resolveSelector(selector: string): string {
  return selector.replace(
    /\[ref=["']?(\d+)["']?\]/g,
    (_match, n) => `[${REF_ATTR}="${n}"]`,
  );
}

/**
 * Find an element by selector with fallback: try resolved selector first,
 * then original selector. Returns null if not found.
 */
async function findElement(p: Page, rawSelector: string): Promise<ElementHandle | null> {
  const resolved = resolveSelector(rawSelector);

  let el = await p.$(resolved).catch(() => null);
  if (el) return el;

  if (resolved !== rawSelector) {
    el = await p.$(rawSelector).catch(() => null);
  }
  return el;
}

export async function handleBrowserTool(
  name: string,
  args: Record<string, unknown>,
  ctx: BrowserToolContext,
): Promise<string> {
  const mgr = getBrowserManager();

  try {
    switch (name) {
      case 'browser_navigate': {
        const url = args.url as string;
        const waitFor = args.wait_for as string | undefined;
        const urlCheck = validateUrl(url);
        if (!urlCheck.valid) return JSON.stringify({ ok: false, error: urlCheck.reason });
        const p = await mgr.getPage(ctx.workspaceId);
        await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        if (waitFor) {
          await p.waitForSelector(waitFor, { timeout: 10_000 }).catch(() => {});
        }
        const title = await p.title();
        const dom = await extractDom(p);
        return JSON.stringify({ ok: true, title, url: p.url(), dom });
      }

      case 'browser_get_dom': {
        const selector = args.selector as string | undefined;
        const p = await mgr.getPage(ctx.workspaceId);
        const dom = await extractDom(p, selector);
        return JSON.stringify({ ok: true, dom, currentUrl: p.url() });
      }

      case 'browser_screenshot': {
        const url = args.url as string | undefined;
        const selector = args.selector as string | undefined;
        const p = await mgr.getPage(ctx.workspaceId);

        if (url) {
          const urlCheck = validateUrl(url);
          if (!urlCheck.valid) return JSON.stringify({ ok: false, error: urlCheck.reason });
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        }

        await mkdir(ctx.screenshotDir, { recursive: true });
        const filename = `screenshot-${Date.now()}.png`;
        const filepath = join(ctx.screenshotDir, filename);
        if (!pathResolve(filepath).startsWith(pathResolve(ctx.screenshotDir))) {
          return JSON.stringify({ ok: false, error: 'Invalid screenshot path' });
        }

        if (selector) {
          const resolved = resolveSelector(selector);
          const el = await p.$(resolved);
          if (!el) return JSON.stringify({ ok: false, error: `Selector "${selector}" not found` });
          await el.screenshot({ path: filepath });
        } else {
          await p.screenshot({ path: filepath, fullPage: true });
        }

        logger.info(SCOPE, `Screenshot saved: ${filepath}`);
        return JSON.stringify({ ok: true, filepath, filename });
      }

      case 'browser_extract_text': {
        const url = args.url as string | undefined;
        const selector = args.selector as string | undefined;
        const p = await mgr.getPage(ctx.workspaceId);

        if (url) {
          const urlCheck = validateUrl(url);
          if (!urlCheck.valid) return JSON.stringify({ ok: false, error: urlCheck.reason });
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        }

        let text: string;
        if (selector) {
          const resolved = resolveSelector(selector);
          const extracted = await p.$eval(resolved, (node) => (node as unknown as { innerText: string }).innerText).catch(() => null);
          if (extracted === null) return JSON.stringify({ ok: false, error: `Selector "${selector}" not found` });
          text = extracted;
        } else {
          text = await p.evaluate('document.body.innerText') as string;
        }

        const trimmed = text.slice(0, 10_000);
        return JSON.stringify({ ok: true, text: trimmed, truncated: text.length > 10_000 });
      }

      case 'browser_click': {
        const rawSelector = args.selector as string;
        const p = await mgr.getPage(ctx.workspaceId);
        const resolved = resolveSelector(rawSelector);

        const el = await findElement(p, rawSelector);
        if (!el) {
          return JSON.stringify({ ok: false, error: `Element not found: "${rawSelector}"` });
        }

        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click();
        await p.waitForLoadState('networkidle').catch(() => {});
        const title = await p.title();
        return JSON.stringify({ ok: true, message: `Clicked "${rawSelector}"`, currentUrl: p.url(), title });
      }

      case 'browser_fill': {
        const rawSelector = args.selector as string;
        const value = args.value as string;
        const p = await mgr.getPage(ctx.workspaceId);

        const el = await findElement(p, rawSelector);
        if (!el) {
          return JSON.stringify({ ok: false, error: `Element not found: "${rawSelector}"` });
        }

        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.fill(value);
        return JSON.stringify({ ok: true, message: `Filled "${rawSelector}" with value` });
      }

      case 'browser_select': {
        const rawSelector = args.selector as string;
        const value = args.value as string;
        const p = await mgr.getPage(ctx.workspaceId);
        const resolved = resolveSelector(rawSelector);

        await p.selectOption(resolved, value);
        return JSON.stringify({ ok: true, message: `Selected "${value}" in "${rawSelector}"` });
      }

      case 'browser_evaluate': {
        const expression = args.expression as string;
        const p = await mgr.getPage(ctx.workspaceId);
        const result = await p.evaluate(expression);
        const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
        return JSON.stringify({ ok: true, result: resultStr?.slice(0, 10_000) });
      }

      case 'browser_wait': {
        const selector = args.selector as string | undefined;
        const timeout = (args.timeout_ms as number) || 10_000;
        const p = await mgr.getPage(ctx.workspaceId);
        if (selector) {
          const resolved = resolveSelector(selector);
          await p.waitForSelector(resolved, { timeout });
          return JSON.stringify({ ok: true, message: `Element "${selector}" appeared` });
        }
        await new Promise(r => setTimeout(r, Math.min(timeout, 30_000)));
        return JSON.stringify({ ok: true, message: `Waited ${timeout}ms` });
      }

      default:
        return JSON.stringify({ ok: false, error: `Unknown browser tool: ${name}` });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(SCOPE, `${name} failed: ${msg}`);
    return JSON.stringify({ ok: false, error: msg });
  }
}

export async function closeBrowser(workspaceId?: string): Promise<void> {
  const mgr = getBrowserManager();
  if (workspaceId) {
    await mgr.closeSession(workspaceId);
  } else {
    await mgr.destroyAll();
  }
}
