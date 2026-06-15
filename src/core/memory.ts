import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ConfigManager } from './config.js';
import { logger } from './logger.js';

const SCOPE = 'memory';
const ENTRY_HEADER = /^## \[mem-([a-z0-9]+)\] (.+)$/;

const HIGH_IMPORTANCE_PATTERNS = [
  /\bprefer/i, /\bfavorit/i, /\balways\b/i, /\bnever\b/i,
  /\bimportant\b/i, /\bremember\b/i, /\buser\s+(is|wants|needs|likes|dislikes)/i,
  /\bname\s*[:=]/i, /\blanguage\s*[:=]/i, /\btimezone\s*[:=]/i,
  /\bproject\b/i, /\bstack\b/i, /\bdeployed?\b/i, /\bconfigur/i,
  /\bpassword\b/i, /\bapi.?key\b/i, /\bcredential/i,
  /\bgoal\b/i, /\bobjective\b/i, /\bdeadline\b/i,
  /\brecurring\b/i, /\bweekly\b/i, /\bdaily\b/i, /\bschedule/i,
];

const LOW_IMPORTANCE_PATTERNS = [
  /^\[transcript:/i, /^\[source:heartbeat\]/i,
  /^\[.*\]\s*\[source:internal_agent/i,
  /^Sent to user:/i,
];

export interface MemoryEntry {
  id: string;
  timestamp: string;
  content: string;
}

function generateId(): string {
  return crypto.randomBytes(4).toString('hex');
}

function scoreEntry(entry: MemoryEntry): number {
  const ageMs = Date.now() - new Date(entry.timestamp).getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);

  let importance = 1.0;
  for (const pattern of HIGH_IMPORTANCE_PATTERNS) {
    if (pattern.test(entry.content)) { importance += 0.3; break; }
  }
  for (const pattern of LOW_IMPORTANCE_PATTERNS) {
    if (pattern.test(entry.content)) { importance *= 0.4; break; }
  }

  if (entry.content.length < 30) importance *= 0.7;
  if (entry.content.length > 200) importance *= 0.85;

  const recencyDecay = Math.max(0.2, 1 - (ageDays / 90));

  return importance * recencyDecay;
}

export class MemoryManager {
  private configManager: ConfigManager;

  constructor(configManager: ConfigManager) {
    this.configManager = configManager;
  }

  private memoryPath(workspaceId: string): string {
    return path.join(this.configManager.getWorkspacePath(workspaceId), 'MEMORY.md');
  }

  load(workspaceId: string): string {
    const filePath = this.memoryPath(workspaceId);
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf-8');
  }

  save(workspaceId: string, content: string): void {
    const filePath = this.memoryPath(workspaceId);
    this.configManager.ensureWorkspaceDir(workspaceId);
    fs.writeFileSync(filePath, content, 'utf-8');
    logger.debug(SCOPE, `Saved MEMORY.md for workspace ${workspaceId}`);
  }

  parseEntries(workspaceId: string): MemoryEntry[] {
    const raw = this.load(workspaceId);
    if (!raw.trim()) return [];

    const lines = raw.split('\n');
    const entries: MemoryEntry[] = [];
    let current: MemoryEntry | null = null;

    for (const line of lines) {
      const match = line.match(ENTRY_HEADER);
      if (match) {
        if (current) entries.push(current);
        current = { id: match[1], timestamp: match[2], content: '' };
      } else if (current) {
        current.content += (current.content ? '\n' : '') + line;
      } else if (line.trim()) {
        const legacyMatch = line.match(/^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*(.+)$/);
        if (legacyMatch) {
          entries.push({
            id: generateId(),
            timestamp: legacyMatch[1],
            content: legacyMatch[2],
          });
        } else {
          entries.push({
            id: generateId(),
            timestamp: new Date().toISOString(),
            content: line.trim(),
          });
        }
      }
    }
    if (current) entries.push(current);

    for (const e of entries) {
      e.content = e.content.trim();
    }

    return entries.filter(e => e.content.length > 0);
  }

  private serializeEntries(entries: MemoryEntry[]): string {
    return entries.map(e =>
      `## [mem-${e.id}] ${e.timestamp}\n${e.content}`
    ).join('\n\n') + '\n';
  }

  append(workspaceId: string, entry: string): MemoryEntry {
    const entries = this.parseEntries(workspaceId);
    const newEntry: MemoryEntry = {
      id: generateId(),
      timestamp: new Date().toISOString(),
      content: entry.trim(),
    };
    entries.push(newEntry);
    this.save(workspaceId, this.serializeEntries(entries));
    logger.debug(SCOPE, `Appended entry mem-${newEntry.id} for workspace ${workspaceId}`);
    return newEntry;
  }

  update(workspaceId: string, entryId: string, newContent: string): boolean {
    const entries = this.parseEntries(workspaceId);
    const entry = entries.find(e => e.id === entryId);
    if (!entry) return false;
    entry.content = newContent.trim();
    this.save(workspaceId, this.serializeEntries(entries));
    logger.debug(SCOPE, `Updated entry mem-${entryId} for workspace ${workspaceId}`);
    return true;
  }

  remove(workspaceId: string, entryId: string): boolean {
    const entries = this.parseEntries(workspaceId);
    const idx = entries.findIndex(e => e.id === entryId);
    if (idx === -1) return false;
    entries.splice(idx, 1);
    this.save(workspaceId, entries.length > 0 ? this.serializeEntries(entries) : '');
    logger.debug(SCOPE, `Removed entry mem-${entryId} from workspace ${workspaceId}`);
    return true;
  }

  list(workspaceId: string): MemoryEntry[] {
    return this.parseEntries(workspaceId);
  }

  /**
   * Builds the memory context for injection into the system prompt.
   * Uses importance scoring: high-value entries (user preferences, ongoing
   * projects, decisions) are prioritized over transient entries (transcript
   * summaries, heartbeat logs). Recent entries score higher than old ones
   * via a 90-day decay curve.
   */
  getContextSnippet(workspaceId: string, maxChars = 12000): string {
    const entries = this.parseEntries(workspaceId);
    if (entries.length === 0) return '';

    const scored = entries
      .map(e => ({ entry: e, score: scoreEntry(e) }))
      .sort((a, b) => b.score - a.score);

    const selected: MemoryEntry[] = [];
    let totalLen = 0;

    for (const { entry } of scored) {
      const line = `<memory-entry id="mem-${entry.id}" timestamp="${entry.timestamp}">${entry.content}</memory-entry>`;
      if (totalLen + line.length > maxChars) continue;
      selected.push(entry);
      totalLen += line.length + 1;
    }

    selected.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    return selected.map(e =>
      `<memory-entry id="mem-${e.id}" timestamp="${e.timestamp}">${e.content}</memory-entry>`
    ).join('\n');
  }

  getEntryCount(workspaceId: string): number {
    return this.parseEntries(workspaceId).length;
  }
}
