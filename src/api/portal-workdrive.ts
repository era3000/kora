import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { logger } from '../core/logger.js';
import type { ConfigManager } from '../core/config.js';

const SCOPE = 'portal-workdrive';
export const WORKDRIVE_MAX_UPLOAD = 52_428_800; // 50 MB

export interface WorkdriveEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  mtime: string;
}

export function getWorkRoot(config: ConfigManager, workspaceId: string): string {
  const root = path.join(config.getWorkspacePath(workspaceId), 'work');
  fs.mkdirSync(root, { recursive: true });
  return root;
}

export function resolveSafeWorkPath(workRoot: string, relativePath: string): string | null {
  const normalized = (relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter(p => p && p !== '.');

  if (normalized.some(p => p === '..')) return null;

  const resolved = path.resolve(workRoot, ...normalized);
  if (!isPathWithin(resolved, workRoot)) return null;
  return resolved;
}

function isPathWithin(child: string, parent: string): boolean {
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  return resolvedChild === resolvedParent || resolvedChild.startsWith(resolvedParent + path.sep);
}

export function toRelativePath(workRoot: string, absolutePath: string): string {
  const rel = path.relative(workRoot, absolutePath);
  return rel === '' ? '' : rel.split(path.sep).join('/');
}

export function listDirectory(workRoot: string, relativePath: string): WorkdriveEntry[] | { error: string; status: number } {
  const target = resolveSafeWorkPath(workRoot, relativePath);
  if (!target) return { error: 'Invalid path', status: 403 };
  if (!fs.existsSync(target)) return { error: 'Not found', status: 404 };
  if (!fs.statSync(target).isDirectory()) return { error: 'Not a directory', status: 400 };

  const entries: WorkdriveEntry[] = [];
  for (const name of fs.readdirSync(target)) {
    if (name.startsWith('.')) continue;
    const full = path.join(target, name);
    try {
      const stat = fs.statSync(full);
      entries.push({
        name,
        path: toRelativePath(workRoot, full),
        type: stat.isDirectory() ? 'directory' : 'file',
        size: stat.isFile() ? stat.size : 0,
        mtime: stat.mtime.toISOString(),
      });
    } catch {
      /* skip inaccessible entries */
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
  return entries;
}

export function mkdir(workRoot: string, relativePath: string): { ok: true; path: string } | { error: string; status: number } {
  const target = resolveSafeWorkPath(workRoot, relativePath);
  if (!target) return { error: 'Invalid path', status: 403 };
  if (fs.existsSync(target)) return { error: 'Already exists', status: 409 };
  fs.mkdirSync(target, { recursive: true });
  return { ok: true, path: toRelativePath(workRoot, target) };
}

export function removeEntry(workRoot: string, relativePath: string): { ok: true } | { error: string; status: number } {
  const target = resolveSafeWorkPath(workRoot, relativePath);
  if (!target) return { error: 'Invalid path', status: 403 };
  if (!fs.existsSync(target)) return { error: 'Not found', status: 404 };
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    const children = fs.readdirSync(target).filter(n => !n.startsWith('.'));
    if (children.length > 0) return { error: 'Directory not empty', status: 400 };
    fs.rmdirSync(target);
  } else {
    fs.unlinkSync(target);
  }
  return { ok: true };
}

export function renameEntry(
  workRoot: string,
  fromPath: string,
  toPath: string,
): { ok: true; path: string } | { error: string; status: number } {
  const from = resolveSafeWorkPath(workRoot, fromPath);
  const to = resolveSafeWorkPath(workRoot, toPath);
  if (!from || !to) return { error: 'Invalid path', status: 403 };
  if (!fs.existsSync(from)) return { error: 'Source not found', status: 404 };
  if (fs.existsSync(to)) return { error: 'Destination already exists', status: 409 };
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  return { ok: true, path: toRelativePath(workRoot, to) };
}

export function writeUploadedFile(
  workRoot: string,
  dirPath: string,
  filename: string,
  data: Buffer,
): { ok: true; path: string; name: string } | { error: string; status: number } {
  const safeName = path.basename(filename).replace(/[^\w.\- ()[\]]+/g, '_') || 'file';
  const dir = resolveSafeWorkPath(workRoot, dirPath);
  if (!dir) return { error: 'Invalid path', status: 403 };
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.statSync(dir).isDirectory()) return { error: 'Target is not a directory', status: 400 };

  let dest = path.join(dir, safeName);
  if (fs.existsSync(dest)) {
    const ext = path.extname(safeName);
    const base = path.basename(safeName, ext);
    dest = path.join(dir, `${base}-${Date.now()}${ext}`);
  }
  if (!isPathWithin(dest, workRoot)) return { error: 'Invalid path', status: 403 };
  if (data.length > WORKDRIVE_MAX_UPLOAD) return { error: 'File too large', status: 413 };

  fs.writeFileSync(dest, data);
  return { ok: true, path: toRelativePath(workRoot, dest), name: path.basename(dest) };
}

export function serveDownload(
  workRoot: string,
  relativePath: string,
  res: http.ServerResponse,
): boolean {
  const target = resolveSafeWorkPath(workRoot, relativePath);
  if (!target) {
    res.writeHead(403);
    res.end(JSON.stringify({ error: 'Invalid path' }));
    return true;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'File not found' }));
    return true;
  }
  const filename = path.basename(target);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
    'Content-Length': fs.statSync(target).size,
  });
  fs.createReadStream(target).pipe(res);
  return true;
}

export function ensureChatUploadDir(config: ConfigManager, workspaceId: string): string {
  const dir = path.join(getWorkRoot(config, workspaceId), 'uploads', 'chat');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function saveChatUpload(
  config: ConfigManager,
  workspaceId: string,
  filename: string,
  data: Buffer,
  mimeType?: string,
): { path: string; relativePath: string; mimeType?: string } | { error: string; status: number } {
  if (data.length > WORKDRIVE_MAX_UPLOAD) return { error: 'File too large', status: 413 };
  const workRoot = getWorkRoot(config, workspaceId);
  const dir = ensureChatUploadDir(config, workspaceId);
  const safeName = path.basename(filename).replace(/[^\w.\- ()[\]]+/g, '_') || 'file';
  const dest = path.join(dir, `${Date.now()}-${safeName}`);
  if (!isPathWithin(dest, workRoot)) return { error: 'Invalid path', status: 403 };
  fs.writeFileSync(dest, data);
  return {
    path: dest,
    relativePath: toRelativePath(workRoot, dest),
    mimeType,
  };
}

export function resolveWorkFilePath(config: ConfigManager, workspaceId: string, relativePath: string): string | null {
  const workRoot = getWorkRoot(config, workspaceId);
  return resolveSafeWorkPath(workRoot, relativePath);
}
