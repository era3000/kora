import { html, useState, useEffect, useCallback, useRef } from 'https://esm.sh/htm@3/preact/standalone?bundle';

function formatSize(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileIcon(name, type) {
  if (type === 'directory') return '📁';
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return '🖼️';
  if (['pdf'].includes(ext)) return '📄';
  if (['zip', 'tar', 'gz', '7z'].includes(ext)) return '📦';
  if (['md', 'txt', 'json', 'yml', 'yaml'].includes(ext)) return '📝';
  if (['js', 'ts', 'py', 'go', 'rs', 'java'].includes(ext)) return '💻';
  return '📎';
}

export function FilesPage({ csrf, onPickFile, pickMode = false }) {
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [newFolder, setNewFolder] = useState('');
  const [showMkdir, setShowMkdir] = useState(false);
  const fileInputRef = useRef(null);

  const load = useCallback(async (p = path) => {
    setLoading(true);
    setError('');
    const q = p ? `?path=${encodeURIComponent(p)}` : '';
    const res = await fetch(`/api/workdrive${q}`, { credentials: 'same-origin' });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setError(data?.error || 'Failed to load');
      setEntries([]);
    } else {
      setEntries(data.entries || []);
      setPath(data.path || p || '');
    }
    setLoading(false);
  }, [path]);

  useEffect(() => { load(''); }, []);

  const breadcrumbs = path ? path.split('/').filter(Boolean) : [];

  const navigateTo = (idx) => {
    if (idx < 0) { load(''); return; }
    const seg = breadcrumbs.slice(0, idx + 1).join('/');
    load(seg);
  };

  const openEntry = (entry) => {
    if (entry.type === 'directory') {
      load(entry.path);
    } else if (pickMode && onPickFile) {
      onPickFile(entry.path);
    } else {
      window.open(`/api/workdrive/download?path=${encodeURIComponent(entry.path)}`, '_blank');
    }
  };

  const uploadFiles = async (files) => {
    if (!files?.length) return;
    setUploading(true);
    setError('');
    try {
      const form = new FormData();
      for (const f of files) form.append('files', f);
      const q = path ? `?path=${encodeURIComponent(path)}` : '';
      const res = await fetch(`/api/workdrive/upload${q}`, {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrf },
        credentials: 'same-origin',
        body: form,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) setError(data?.error || 'Upload failed');
      else await load(path);
    } catch {
      setError('Upload failed');
    }
    setUploading(false);
  };

  const deleteEntry = async (entry) => {
    if (!confirm(`Delete "${entry.name}"?`)) return;
    const res = await fetch(`/api/workdrive?path=${encodeURIComponent(entry.path)}`, {
      method: 'DELETE',
      headers: { 'X-CSRF-Token': csrf },
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) setError(data?.error || 'Delete failed');
    else await load(path);
  };

  const createFolder = async () => {
    const name = newFolder.trim();
    if (!name) return;
    const full = path ? `${path}/${name}` : name;
    const res = await fetch('/api/workdrive/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      credentials: 'same-origin',
      body: JSON.stringify({ path: full }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) setError(data?.error || 'Could not create folder');
    else {
      setShowMkdir(false);
      setNewFolder('');
      await load(path);
    }
  };

  return html`
    <link rel="stylesheet" href="/chat.css" />
    <div class="workdrive-page">
      <div class="card" style="padding:16px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px">
          <h2 style="margin:0;font-size:16px">📁 Files</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-secondary btn-sm" onClick=${() => setShowMkdir(!showMkdir)}>New folder</button>
            <button class="btn btn-primary btn-sm" disabled=${uploading} onClick=${() => fileInputRef.current?.click()}>
              ${uploading ? 'Uploading…' : 'Upload'}
            </button>
            <input ref=${fileInputRef} type="file" multiple hidden
              onChange=${e => { uploadFiles(e.target.files); e.target.value = ''; }} />
          </div>
        </div>

        <nav class="workdrive-breadcrumb" aria-label="Path">
          <button type="button" class="crumb" onClick=${() => navigateTo(-1)}>work</button>
          ${breadcrumbs.map((seg, i) => html`
            <span class="crumb-sep">/</span>
            <button type="button" class="crumb" onClick=${() => navigateTo(i)}>${seg}</button>
          `)}
        </nav>

        ${showMkdir && html`
          <div style="display:flex;gap:8px;margin:12px 0">
            <input placeholder="Folder name" value=${newFolder} onInput=${e => setNewFolder(e.target.value)}
              onKeyDown=${e => e.key === 'Enter' && createFolder()} />
            <button class="btn btn-primary btn-sm" onClick=${createFolder}>Create</button>
          </div>
        `}

        ${error && html`<div class="login-card error" style="margin-bottom:12px;padding:10px">${error}</div>`}

        ${loading ? html`<p class="empty">Loading…</p>` : entries.length === 0 ? html`
          <p class="empty">This folder is empty. Upload files or create a folder.</p>
        ` : html`
          <div class="workdrive-list">
            ${entries.map(entry => html`
              <div class="workdrive-item" key=${entry.path}>
                <button type="button" class="workdrive-item-main" onClick=${() => openEntry(entry)}>
                  <span class="workdrive-icon">${fileIcon(entry.name, entry.type)}</span>
                  <span class="workdrive-meta">
                    <span class="workdrive-name">${entry.name}</span>
                    <span class="workdrive-sub">${entry.type === 'file' ? formatSize(entry.size) : 'Folder'}
                      · ${new Date(entry.mtime).toLocaleString()}</span>
                  </span>
                </button>
                ${!pickMode && html`
                  <button type="button" class="btn btn-danger btn-sm" title="Delete"
                    onClick=${e => { e.stopPropagation(); deleteEntry(entry); }}>✕</button>
                `}
                ${pickMode && entry.type === 'file' && html`
                  <button type="button" class="btn btn-primary btn-sm" onClick=${() => onPickFile?.(entry.path)}>Attach</button>
                `}
              </div>
            `)}
          </div>
        `}
      </div>
    </div>
  `;
}
