import { html, render, useState, useEffect, useCallback, useRef, useMemo } from 'https://esm.sh/htm@3/preact/standalone?bundle';

const PAGE_SIZE = 40;

function relativeTime(ts) {
  const diff = Date.now() - new Date(ts).getTime();
  if (diff < 0) return 'just now';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function fmtTs(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDuration(ms) {
  if (!ms) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

function stripThinkTags(text) {
  if (!text) return '';
  return text.replace(/<\/?think>/gi, '').trim();
}

function getThinkingFromRawContent(rawContent) {
  if (!rawContent) return '';
  const match = rawContent.match(/<think>([\s\S]*?)<\/think>/i);
  return match ? match[1].trim() : '';
}

function simpleMarkdown(text) {
  if (!text) return '';
  text = stripThinkTags(text);
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/^### (.+)$/gm, '<h4>$1</h4>')
    .replace(/^## (.+)$/gm, '<h3>$1</h3>')
    .replace(/^# (.+)$/gm, '<h2>$1</h2>')
    .replace(/^[-*] (.+)$/gm, '<li>$1</li>')
    .replace(/(<li>.*<\/li>)/gs, '<ul>$1</ul>')
    .replace(/\n/g, '<br/>');
}

function channelIcon(ch) {
  if (ch === 'telegram') return '💬';
  if (ch === 'email') return '📧';
  if (ch === 'api' || ch === 'client') return '🖥️';
  if (ch === 'web') return '🌐';
  return '🔗';
}

function parseJsonSafe(str) {
  if (!str) return null;
  try { return JSON.parse(str); } catch {
    // Truncated JSON — try extracting key fields via regex
    const extracted = {};
    const stdoutMatch = str.match(/"stdout"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
    if (stdoutMatch) extracted.stdout = stdoutMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const stderrMatch = str.match(/"stderr"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
    if (stderrMatch) extracted.stderr = stderrMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const exitMatch = str.match(/"exitCode"\s*:\s*(\d+)/);
    if (exitMatch) extracted.exitCode = parseInt(exitMatch[1], 10);
    const okMatch = str.match(/"ok"\s*:\s*(true|false)/);
    if (okMatch) extracted.ok = okMatch[1] === 'true';
    const errorMatch = str.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
    if (errorMatch) extracted.error = errorMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
    return Object.keys(extracted).length > 0 ? extracted : null;
  }
}

function formatToolResult(d) {
  const raw = d?.resultPreview || '';
  const parsed = parseJsonSafe(raw);
  if (!parsed) return raw.slice(0, 200);
  if (parsed.error) return `Error: ${parsed.error}`;
  if (parsed.ok === false) return `Failed ${parsed.error ? ': ' + parsed.error : ''}`;
  if (parsed.ok === true && parsed.message) return parsed.message;
  if (parsed.ok === true && parsed.content) return parsed.content.slice(0, 200);
  if (parsed.ok === true && parsed.task) return JSON.stringify(parsed.task).slice(0, 200);
  if (parsed.ok === true && parsed.result) return typeof parsed.result === 'string' ? parsed.result.slice(0, 200) : 'OK';
  if (parsed.ok === true) return 'OK';
  if (parsed.message) return parsed.message.slice(0, 200);
  if (parsed.result) return typeof parsed.result === 'string' ? parsed.result.slice(0, 200) : JSON.stringify(parsed.result).slice(0, 200);
  const keys = Object.keys(parsed);
  if (keys.length <= 3) return keys.map(k => `${k}: ${JSON.stringify(parsed[k]).slice(0, 60)}`).join(' · ');
  return raw.slice(0, 200);
}

function classifyGroup(entry) {
  const t = entry.type;
  const name = entry.data?.name || '';
  if (t === 'user_msg' || t === 'notify') return 'chat';
  if (t === 'session_start' || t === 'session_end') return 'status';
  if (t === 'error') return 'error';
  if (t === 'context_compaction') return 'status';
  if ((t === 'tool_call' || t === 'tool_result') && name === 'shell_exec') return 'terminal';
  if ((t === 'tool_call' || t === 'tool_result') && name.startsWith('browser_')) return 'browser';
  if (t === 'tool_call' || t === 'tool_result') return 'tool';
  if (t === 'llm_response' || t === 'assistant_msg') return 'thinking';
  if (t === 'llm_request' || t === 'system_prompt') return 'thinking';
  return 'other';
}

function groupEntries(entries) {
  const groups = [];
  let current = null;
  for (const e of entries) {
    const g = classifyGroup(e);
    if (current && current.type === g) {
      current.entries.push(e);
    } else {
      current = { type: g, entries: [e] };
      groups.push(current);
    }
  }
  return groups;
}

function useLiveUpdates(mode, workspaceId, onMessage, isLive) {
  const wsRef = useRef(null);
  const timer = useRef(null);
  const pollTimer = useRef(null);
  const onMessageRef = useRef(onMessage);
  const wsConnected = useRef(false);
  const lastPollTs = useRef(new Date().toISOString());
  onMessageRef.current = onMessage;

  useEffect(() => {
    let disposed = false;

    function connectWs() {
      if (disposed) return;
      try {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsPath = mode === 'admin'
          ? `${proto}//${location.host}/admin/ws`
          : `${proto}//${location.host}/portal/ws?workspaceId=${encodeURIComponent(workspaceId || '')}`;
        const ws = new WebSocket(wsPath);
        wsRef.current = ws;
        ws.onopen = () => { wsConnected.current = true; };
        ws.onmessage = (evt) => {
          try {
            const msg = JSON.parse(evt.data);
            if (msg.type === 'audit_entry' && msg.data) onMessageRef.current(msg.data);
          } catch { }
        };
        ws.onclose = () => {
          wsConnected.current = false;
          if (!disposed) timer.current = setTimeout(connectWs, 5000);
        };
        ws.onerror = () => ws.close();
      } catch {
        wsConnected.current = false;
        if (!disposed) timer.current = setTimeout(connectWs, 5000);
      }
    }

    async function poll() {
      if (disposed || wsConnected.current) return;
      try {
        const pfx = mode === 'admin' ? '/admin' : '';
        const url = `${pfx}/api/audit/poll?since=${encodeURIComponent(lastPollTs.current)}&limit=50`;
        const r = await fetch(url, { credentials: 'same-origin' });
        const entries = await r.json();
        if (Array.isArray(entries) && entries.length > 0) {
          for (const entry of entries) onMessageRef.current(entry);
          lastPollTs.current = entries[entries.length - 1].timestamp;
        }
      } catch { }
    }

    connectWs();
    pollTimer.current = setInterval(poll, 5000);

    return () => {
      disposed = true;
      clearTimeout(timer.current);
      clearInterval(pollTimer.current);
      wsRef.current?.close();
    };
  }, [mode, workspaceId]);
}

// ── Search Results ──
function SearchResults({ results, onJump }) {
  if (!results.length) return html`<div class="atl-empty" style="padding:12px;font-size:12px">No results found</div>`;
  return html`
    <div class="atl-search-results">
      ${results.map(r => {
        const d = r.data || {};
        let label = r.type;
        if (r.type === 'tool_call' || r.type === 'tool_result') label = d.name || r.type;
        if (r.type === 'user_msg') label = (d.content || '').slice(0, 60);
        if (r.type === 'notify') label = (d.message || '').slice(0, 60);
        if (r.type === 'assistant_msg') label = stripThinkTags(d.content || '').slice(0, 60);
        return html`
          <button key=${r.id} class="atl-search-item" onClick=${() => onJump(r.sessionId, r.id)}>
            <div class="atl-search-item-type">
              <span class="atl-badge ${r.type === 'tool_call' ? 'atl-bg-blue' : r.type === 'notify' ? 'atl-bg-green' : r.type === 'error' ? 'atl-bg-red' : 'atl-bg-dim'}">${label}</span>
            </div>
            <div class="atl-search-item-meta">
              ${new Date(r.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              · ${r.channel || ''}
            </div>
          </button>`;
      })}
    </div>
  `;
}

// ── Session List ──
function SessionList({ sessions, selectedId, onSelect, mode, onJumpToEntry }) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState(null);
  const [searching, setSearching] = useState(false);
  const debounceRef = useRef(null);

  const doSearch = useCallback(async (q) => {
    if (!q || q.length < 2) { setSearchResults(null); return; }
    setSearching(true);
    try {
      const pfx = mode === 'admin' ? '/admin' : '';
      const url = `${pfx}/api/audit/search?q=${encodeURIComponent(q)}&limit=30`;
      const r = await fetch(url, { credentials: 'same-origin' });
      const data = await r.json();
      setSearchResults(Array.isArray(data) ? data : []);
    } catch { setSearchResults([]); }
    setSearching(false);
  }, [mode]);

  const onInput = useCallback((e) => {
    const q = e.target.value;
    setSearchQuery(q);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!q || q.length < 2) { setSearchResults(null); return; }
    debounceRef.current = setTimeout(() => doSearch(q), 400);
  }, [doSearch]);

  const clearSearch = useCallback(() => {
    setSearchQuery('');
    setSearchResults(null);
  }, []);

  return html`
    <div class="atl-sidebar-inner">
      <div class="atl-search-bar">
        <input type="text" placeholder="Search activity..." value=${searchQuery}
          onInput=${onInput} class="atl-search-input" />
        ${searchQuery && html`<button class="atl-search-clear" onClick=${clearSearch}>×</button>`}
      </div>
      ${searching && html`<div class="atl-search-status">Searching...</div>`}
      ${searchResults !== null ? html`
        <${SearchResults} results=${searchResults} onJump=${(sid, eid) => { clearSearch(); onJumpToEntry(sid, eid); }} />
      ` : html`
        ${!sessions.length ? html`<div class="atl-empty">No interactive sessions found</div>` : html`
          <div class="atl-sessions">
            ${sessions.map(s => html`
              <button key=${s.sessionId}
                class="atl-session-item ${selectedId === s.sessionId ? 'atl-session-active' : ''}"
                onClick=${() => onSelect(s.sessionId)}>
                <span class="atl-session-icon">${channelIcon(s.channel)}</span>
                <div class="atl-session-info">
                  <span class="atl-session-identity">${s.identityId?.replace(/^[^:]+:/, '') || 'unknown'}</span>
                  <span class="atl-session-meta">${relativeTime(s.lastActivityAt)} · ${s.entryCount} events</span>
                </div>
              </button>
            `)}
          </div>
        `}
      `}
    </div>
  `;
}

// ── Status Block ──
function StatusBlock({ entries }) {
  return html`
    <div class="atl-status-block">
      ${entries.map(e => {
    const d = e.data || {};
    if (e.type === 'session_start') return html`
          <div key=${e.id} class="atl-status-pill atl-pill-green">
            Session started · ${d.channel || e.channel}${d.chatContext?.chatTitle ? ` · ${d.chatContext.chatTitle}` : ''}
            <span class="atl-ts">${fmtTs(e.timestamp)}</span>
          </div>`;
    if (e.type === 'session_end') return html`
          <div key=${e.id} class="atl-status-pill atl-pill-dim">
            Session ended${d.reason ? ` · ${d.reason}` : ''}${d.totalDurationMs ? ` · ${fmtDuration(d.totalDurationMs)}` : ''}
            <span class="atl-ts">${fmtTs(e.timestamp)}</span>
          </div>`;
    if (e.type === 'context_compaction') return html`
          <div key=${e.id} class="atl-status-pill atl-pill-yellow">
            Context compacted${d.reason ? `: ${d.reason}` : ''}
            <span class="atl-ts">${fmtTs(e.timestamp)}</span>
          </div>`;
    return null;
  })}
    </div>
  `;
}

// ── Chat Block ──
function ChatBlock({ entries }) {
  return html`
    <div class="atl-chat-block">
      ${entries.map(e => {
    if (e.type === 'user_msg') return html`
          <div key=${e.id} class="atl-msg atl-msg-user">
            <div class="atl-bubble atl-bub-user">
              <div class="atl-bub-text">${e.data?.content || ''}</div>
              <div class="atl-bub-ts">${fmtTs(e.timestamp)}</div>
            </div>
          </div>`;
    if (e.type === 'notify') return html`
          <div key=${e.id} class="atl-msg atl-msg-agent">
            <div class="atl-bubble atl-bub-agent">
              <div class="atl-bub-md" dangerouslySetInnerHTML=${{ __html: simpleMarkdown(e.data?.message || '') }}></div>
              <div class="atl-bub-ts">${fmtTs(e.timestamp)}${e.data?.delivered === false ? html` · <span class="atl-red">not delivered</span>` : ''}</div>
            </div>
          </div>`;
    return null;
  })}
    </div>
  `;
}

// ── Thinking Block ──
function ThinkingBlock({ entries }) {
  const meaningful = entries.filter(e => {
    if (e.type === 'llm_response' && (e.data?.reasoning || e.data?.contentPreview)) return true;
    if (e.type === 'assistant_msg' && e.data?.content) return true;
    return false;
  });
  if (!meaningful.length) return null;

  return html`
    <div class="atl-thinking-block">
      <div class="atl-block-hdr"><span class="atl-block-icon">🧠</span> Thinking</div>
      ${meaningful.map(e => {
    if (e.type === 'llm_response') {
      const d = e.data || {};
      const reasoning = stripThinkTags(d.reasoning || '');
      const preview = stripThinkTags(d.contentPreview || '');
      const thinkingFromRawContent = getThinkingFromRawContent(d.rawContent || d.content);
      if (!reasoning && !preview && !thinkingFromRawContent) return null;
      return html`
            <div key=${e.id} class="atl-think-entry">
              ${reasoning || thinkingFromRawContent && html`<pre class="atl-reasoning">${reasoning || thinkingFromRawContent}</pre>`}
              ${preview && !reasoning && html`<div class="atl-preview">${preview}</div>`}
              <div class="atl-ts-right">${fmtTs(e.timestamp)}${e.durationMs ? ` · ${fmtDuration(e.durationMs)}` : ''}</div>
            </div>`;
    }
    if (e.type === 'assistant_msg') {
      const content = stripThinkTags(e.data?.rawContent || e.data?.content || '');
      if (!content) return null;
      return html`
            <div key=${e.id} class="atl-think-entry">
              <div class="atl-md thinking-content" dangerouslySetInnerHTML=${{ __html: simpleMarkdown(content) }}></div>
              <div class="atl-ts-right">${fmtTs(e.timestamp)}</div>
            </div>`;
    }
    return null;
  })}
    </div>
  `;
}

// ── Terminal Block ──
function TerminalBlock({ entries }) {
  const pairs = useMemo(() => {
    const out = [];
    const pending = [];
    for (const e of entries) {
      if (e.type === 'tool_call') pending.push({ call: e, result: null });
      else if (e.type === 'tool_result') {
        const m = pending.find(p => !p.result);
        if (m) { m.result = e; out.push(m); pending.splice(pending.indexOf(m), 1); }
        else out.push({ call: null, result: e });
      }
    }
    for (const p of pending) out.push(p);
    return out;
  }, [entries]);

  return html`
    <div class="atl-terminal-block">
      <div class="atl-term-hdr">⬛ Terminal</div>
      <div class="atl-term-body">
        ${pairs.map((p, i) => {
    const cmd = p.call?.data?.arguments?.command || p.call?.data?.arguments?.cmd || '';
    const parsed = parseJsonSafe(p.result?.data?.resultPreview);
    const stdout = parsed?.stdout || '';
    const stderr = parsed?.stderr || '';
    const exitCode = parsed?.exitCode ?? parsed?.exit_code;
    return html`
            <div key=${i} class="atl-term-cmd-block">
              ${cmd && html`<div class="atl-term-prompt"><span class="atl-dollar">$</span> ${cmd}</div>`}
              ${stdout && html`<pre class="atl-term-stdout">${stdout}</pre>`}
              ${stderr && html`<pre class="atl-term-stderr">${stderr}</pre>`}
              ${!stdout && !stderr && p.result && html`<pre class="atl-term-dim">(no output)</pre>`}
              <div class="atl-term-footer">
                ${p.call && fmtTs(p.call.timestamp)}${p.result?.durationMs ? ` · ${fmtDuration(p.result.durationMs)}` : ''}${exitCode != null && exitCode !== 0 ? html`<span class="atl-exit"> exit ${exitCode}</span>` : ''}${!p.result ? html`<span class="atl-running">⟳ running...</span>` : ''}
              </div>
            </div>
          `;
  })}
      </div>
    </div>
  `;
}

// ── Browser Block ──
function BrowserBlock({ entries }) {
  return html`
    <div class="atl-browser-block">
      <div class="atl-block-hdr"><span class="atl-block-icon">🌐</span> Browser</div>
      ${entries.map(e => {
    const d = e.data || {};
    if (e.type === 'tool_call') {
      const a = d.arguments || {};
      const action = d.name?.replace('browser_', '') || 'action';
      const detail = a.url || a.selector || a.text?.slice(0, 50) || '';
      return html`
            <div key=${e.id} class="atl-browser-row">
              <span class="atl-badge atl-bg-blue">${action}</span>
              <span class="atl-browser-detail">${detail}</span>
              <span class="atl-ts">${fmtTs(e.timestamp)}</span>
            </div>`;
    }
    if (e.type === 'tool_result') {
      const text = formatToolResult(d);
      return html`
            <div key=${e.id} class="atl-browser-row ${d.isError ? 'atl-row-err' : ''}">
              <span class="atl-badge ${d.isError ? 'atl-bg-red' : 'atl-bg-green'}">${d.isError ? '✗' : '✓'}</span>
              <span class="atl-browser-detail">${text}</span>
              <span class="atl-ts">${fmtTs(e.timestamp)}${e.durationMs ? ` · ${fmtDuration(e.durationMs)}` : ''}</span>
            </div>`;
    }
    return null;
  })}
    </div>
  `;
}

// ── Tool Block ──
function ToolBlock({ entries }) {
  return html`
    <div class="atl-tool-block">
      <div class="atl-block-hdr"><span class="atl-block-icon">🔧</span> Tools</div>
      ${entries.map(e => {
    const d = e.data || {};
    if (e.type === 'tool_call') {
      const a = d.arguments || {};
      let summary = d.name || 'tool';
      if (d.name === 'web_search') summary = `Search: "${a.query || '?'}"`;
      else if (d.name === 'web_fetch') summary = `Fetch: ${a.url || '?'}`;
      else if (d.name === 'mail_send') summary = `Send mail → ${a.subject || '?'}`;
      else if (d.name === 'mail_delegation_send') summary = `Send mail → ${a.to || '?'}`;
      else if (d.name === 'notify') summary = `Notify user`;
      else if (d.name === 'scheduler_create') summary = `Create task: ${a.name || '?'}`;
      else if (d.name === 'subagent_dispatch') summary = `Dispatch: ${a.task || '?'}`;
      else if (d.name === 'finish') summary = `Finish: ${a.reason ? `: ${a.reason}` : ''}`;
      else if (d.name === 'file_write_text') summary = `Write file: ${a.path || '?'}`;
      else if (d.name === 'file_read_text') summary = `Read file: ${a.path || '?'}`;
      else if (d.name === 'mcp_list') summary = 'List MCP servers';
      else if (d.name === 'mcp_install') summary = `Install MCP: ${a.source || '?'}`;
      else if (a.query) summary = `${d.name}: "${a.query}"`;
      else if (a.url) summary = `${d.name}: ${a.url}`;
      return html`
            <div key=${e.id} class="atl-tool-row">
              <span class="atl-badge atl-bg-blue">${d.name || 'call'}</span>
              <span class="atl-tool-summary">${summary}</span>
              <span class="atl-ts">${fmtTs(e.timestamp)}</span>
            </div>`;
    }
    if (e.type === 'tool_result') {
      const text = formatToolResult(d);
      return html`
            <div key=${e.id} class="atl-tool-row ${d.isError ? 'atl-row-err' : ''}">
              <span class="atl-badge ${d.isError ? 'atl-bg-red' : 'atl-bg-green'}">${d.name || 'result'} ${d.isError ? '✗' : '✓'}</span>
              <span class="atl-tool-result">${text}</span>
              <span class="atl-ts">${fmtTs(e.timestamp)}${e.durationMs ? ` · ${fmtDuration(e.durationMs)}` : ''}</span>
            </div>`;
    }
    return null;
  })}
    </div>
  `;
}

// ── Error Block ──
function ErrorBlock({ entries }) {
  return html`
    <div class="atl-error-block">
      ${entries.map(e => {
    const d = e.data || {};
    return html`
          <div key=${e.id} class="atl-error-card">
            <span class="atl-badge atl-bg-red">error</span>
            <div class="atl-error-msg">${d.message || d.error || 'Unknown error'}</div>
            <span class="atl-ts">${fmtTs(e.timestamp)}</span>
          </div>`;
  })}
    </div>
  `;
}

const BLOCK_RENDERERS = {
  chat: ChatBlock, thinking: ThinkingBlock, terminal: TerminalBlock,
  browser: BrowserBlock, tool: ToolBlock, error: ErrorBlock,
  status: StatusBlock, other: ToolBlock,
};

// ── Timeline ──
function Timeline({ groups, hasMore, loadingMore, onLoadMore, timelineRef }) {
  const sentinelRef = useRef(null);
  const loadTriggered = useRef(false);

  useEffect(() => {
    loadTriggered.current = false;
  }, [groups.length]);

  useEffect(() => {
    if (!sentinelRef.current || !hasMore || loadingMore) return;
    const obs = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !loadTriggered.current && hasMore && !loadingMore) {
        loadTriggered.current = true;
        onLoadMore();
      }
    }, { rootMargin: '100px' });
    obs.observe(sentinelRef.current);
    return () => obs.disconnect();
  }, [hasMore, loadingMore, onLoadMore]);

  if (!groups.length) return html`<div class="atl-empty">No events in this session</div>`;

  return html`
    <div class="atl-timeline" ref=${timelineRef}>
      ${hasMore && html`<div ref=${sentinelRef} class="atl-load-more">${loadingMore ? html`<div class="atl-spinner" /> Loading...` : 'Scroll up for more'}</div>`}
      ${groups.map((g, i) => {
    const Renderer = BLOCK_RENDERERS[g.type] || BLOCK_RENDERERS.other;
    return html`<div key=${i}>${g.entries.map(e => html`<span key=${e.id} id="audit-entry-${e.id}"></span>`)}<${Renderer} entries=${g.entries} /></div>`;
  })}
    </div>
  `;
}

// ── Main ──
export function AuditDashboard({ mode = 'portal', workspaceId }) {
  const apiPrefix = mode === 'admin' ? '/admin' : '';
  const [sessions, setSessions] = useState([]);
  const [selectedSession, setSelectedSession] = useState(null);
  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [isLive, setIsLive] = useState(false);
  const liveSessionRef = useRef(null);
  const bottomRef = useRef(null);
  const mainRef = useRef(null);
  const timelineRef = useRef(null);

  const fetchSessions = useCallback(async () => {
    try {
      const url = mode === 'admin' ? `${apiPrefix}/api/sessions?limit=100` : '/api/audit/sessions?limit=100';
      const r = await fetch(url, { credentials: 'same-origin' });
      let data = await r.json();
      if (!Array.isArray(data)) data = [];
      if (mode === 'admin') {
        const interactive = ['telegram', 'api', 'email', 'web', 'client'];
        data = data.filter(s => {
          if (s.identityId?.startsWith('system:heartbeat')) return false;
          if (s.identityId?.startsWith('scheduler:')) return false;
          if (s.identityId?.startsWith('internal:')) return false;
          if (s.identityId?.startsWith('subagent:')) return false;
          if (s.channel && !interactive.includes(s.channel)) return false;
          return true;
        });
      }
      setSessions(data);
    } catch { }
  }, [mode]);

  const fetchPage = useCallback(async (sessionId, offset = 0, append = false) => {
    if (!sessionId) return;
    if (!append) setLoading(true);
    else setLoadingMore(true);
    try {
      const url = mode === 'admin'
        ? `${apiPrefix}/api/sessions/${sessionId}?sort=desc&limit=${PAGE_SIZE}&offset=${offset}`
        : `/api/audit/sessions/${sessionId}?sort=desc&limit=${PAGE_SIZE}&offset=${offset}`;
      const r = await fetch(url, { credentials: 'same-origin' });
      const data = await r.json();
      const newEntries = Array.isArray(data) ? data : (data.entries || []);
      const entryTotal = data.total ?? newEntries.length;
      const reversed = [...newEntries].reverse();

      if (append) {
        const scrollContainer = mainRef.current;
        const prevHeight = scrollContainer?.scrollHeight || 0;
        setEntries(prev => [...reversed, ...prev]);
        requestAnimationFrame(() => {
          if (scrollContainer) {
            const newHeight = scrollContainer.scrollHeight;
            scrollContainer.scrollTop += (newHeight - prevHeight);
          }
        });
      } else {
        setEntries(reversed);
        setTotal(entryTotal);
      }
    } catch { }
    setLoading(false);
    setLoadingMore(false);
  }, [mode]);

  useEffect(() => { fetchSessions(); }, [fetchSessions]);

  useEffect(() => {
    if (sessions.length > 0 && !selectedSession) {
      setSelectedSession(sessions[0].sessionId);
    }
  }, [sessions]);

  useEffect(() => {
    if (selectedSession) {
      fetchPage(selectedSession, 0, false);
      const isLatest = sessions.length > 0 && sessions[0].sessionId === selectedSession;
      setIsLive(isLatest);
    }
  }, [selectedSession]);

  useEffect(() => {
    if (!loading && entries.length > 0 && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: 'auto' });
    }
  }, [loading, selectedSession]);

  const loadMore = useCallback(() => {
    if (loadingMore || entries.length >= total) return;
    const sessionId = selectedSession;
    if (!sessionId) return;
    fetchPage(sessionId, entries.length, true);
  }, [selectedSession, entries.length, total, loadingMore, fetchPage]);

  const handleWsMessage = useCallback((entry) => {
    if (!entry?.sessionId) return;
    liveSessionRef.current = entry.sessionId;
    if (selectedSession && entry.sessionId === selectedSession && isLive) {
      setEntries(prev => {
        if (prev.some(e => e.id === entry.id)) return prev;
        return [...prev, entry];
      });
      setTotal(t => t + 1);
      setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
    }
  }, [selectedSession, isLive]);

  useLiveUpdates(mode, workspaceId, handleWsMessage, isLive);

  const handleJumpToEntry = useCallback((sessionId, entryId) => {
    setSelectedSession(sessionId);
    // After the session loads, scroll to the entry
    setTimeout(() => {
      const el = document.getElementById(`audit-entry-${entryId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('atl-highlight');
        setTimeout(() => el.classList.remove('atl-highlight'), 3000);
      }
    }, 800);
  }, []);

  const groups = useMemo(() => groupEntries(entries), [entries]);
  const hasMore = entries.length < total;

  return html`
    <div class="atl-root">
      <div class="atl-header">
        <h3 class="atl-title">Activity</h3>
        ${isLive && html`<span class="atl-live-badge">LIVE</span>`}
      </div>
      <div class="atl-layout">
        <aside class="atl-sidebar">
          <${SessionList}
            sessions=${sessions}
            selectedId=${selectedSession}
            onSelect=${setSelectedSession}
            mode=${mode}
            onJumpToEntry=${handleJumpToEntry}
          />
        </aside>
        <main class="atl-main" ref=${mainRef}>
          ${loading && html`<div class="atl-loading"><div class="atl-spinner" /> Loading...</div>`}
          ${!loading && !selectedSession && html`
            <div class="atl-empty-state">
              <div class="atl-empty-icon">📋</div>
              <p>Select a session to view activity</p>
            </div>
          `}
          ${!loading && selectedSession && html`
            <${Timeline}
              groups=${groups}
              hasMore=${hasMore}
              loadingMore=${loadingMore}
              onLoadMore=${loadMore}
              timelineRef=${timelineRef}
            />
            <div ref=${bottomRef} />
          `}
        </main>
      </div>
    </div>
  `;
}
