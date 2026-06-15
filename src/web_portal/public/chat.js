import { html, useState, useEffect, useRef, useCallback } from 'https://esm.sh/htm@3/preact/standalone?bundle';
import { FilesPage } from './workdrive.js';

function stripThinkBlocks(text) {
  if (!text) return '';
  let result = text.replace(/<think(?:ing)?>\s*[\s\S]*?<\/think(?:ing)?>/gi, '');
  result = result.replace(/^[\s\S]*?<\/think(?:ing)?>/i, '');
  result = result.replace(/<\/think(?:ing)?>/gi, '');
  result = result.replace(/<think(?:ing)?>\s*$/gim, '');
  return result.trim();
}

function stripAttachmentBlocks(text) {
  if (!text) return '';
  let result = text;
  result = result.replace(/\[Attachment:[^\]]*\]\s*/gi, '');
  result = result.replace(/\n?--- Content of [^\n]+ ---\n[\s\S]*?--- End of content ---\s*/gi, '');
  result = result.replace(/^\(attachment\)$/i, '').trim();
  return result;
}

function displayContent(text) {
  return stripAttachmentBlocks(stripThinkBlocks(text));
}

function simpleMarkdown(text) {
  text = displayContent(text);
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^### (.+)$/gm, '<h4>$1</h4>')
    .replace(/^## (.+)$/gm, '<h3>$1</h3>')
    .replace(/^# (.+)$/gm, '<h2>$1</h2>')
    .replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/^[-*] (.+)$/gm, '<li>$1</li>')
    .replace(/(<li>[\s\S]*?<\/li>)/g, '<ul>$1</ul>')
    .replace(/\n/g, '<br/>');
}

function normalizeRole(role) {
  return role === 'notification' ? 'assistant' : role;
}

function parseAttachments(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapMessage(m) {
  return {
    ...m,
    role: normalizeRole(m.role),
    content: displayContent(m.content),
    attachments: parseAttachments(m.attachments),
  };
}

function mergeMessageLists(existing, incoming) {
  const byId = new Map();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, mapMessage(m));
  return [...byId.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function formatTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleString([], {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

function ApprovalModal({ request, csrf, onClose, onDecide }) {
  if (!request) return null;
  const decide = async (decision) => {
    await fetch(`/api/chat/approvals/${encodeURIComponent(request.approvalId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      credentials: 'same-origin',
      body: JSON.stringify({ decision }),
    });
    onDecide(request.approvalId, decision);
    onClose();
  };
  return html`
    <div class="approval-overlay" onClick=${onClose}>
      <div class="approval-modal" onClick=${e => e.stopPropagation()}>
        <h3>Tool approval required</h3>
        <p style="font-size:13px;color:#7d8590;margin-bottom:8px">Tool: <code>${request.toolName}</code></p>
        <pre>${JSON.stringify(request.args, null, 2)}</pre>
        <div class="approval-actions">
          <button class="btn btn-primary btn-sm" onClick=${() => decide('once')}>Allow once</button>
          <button class="btn btn-secondary btn-sm" onClick=${() => decide('always')}>Always allow</button>
          <button class="btn btn-danger btn-sm" onClick=${() => decide('deny')}>Deny</button>
          <button class="btn btn-danger btn-sm" onClick=${() => decide('deny_always')}>Always deny</button>
        </div>
      </div>
    </div>
  `;
}

export function ChatPage({ user, csrf }) {
  const workspaceId = user?.workspaceId || '';
  const [sessions, setSessions] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [pendingFiles, setPendingFiles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [typing, setTyping] = useState(false);
  const [activeTool, setActiveTool] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [mobileView, setMobileView] = useState('sessions');
  const [approval, setApproval] = useState(null);
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [error, setError] = useState('');
  const wsRef = useRef(null);
  const wsGenRef = useRef(0);
  const wsSessionRef = useRef(null);
  const activeIdRef = useRef(null);
  const messagesContainerRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const fileInputRef = useRef(null);
  const reconnectTimer = useRef(null);
  const pollTimer = useRef(null);

  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);

  const scrollToBottom = useCallback((force = false) => {
    if (!force && !stickToBottomRef.current) return;
    const el = messagesContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  const onMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  const fetchMessages = useCallback(async (sessionId) => {
    const res = await fetch(`/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`, {
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => null);
    return (data?.messages || []).map(mapMessage);
  }, []);

  const loadSessions = useCallback(async () => {
    const data = await fetch('/api/chat/sessions', { credentials: 'same-origin' }).then(r => r.json()).catch(() => null);
    setSessions(data?.sessions || []);
    setLoading(false);
    return data?.sessions || [];
  }, []);

  useEffect(() => {
    loadSessions().then(list => {
      if (list.length > 0 && !activeIdRef.current) {
        const firstWeb = list.find(s => !s.isTelegramArchive);
        setActiveId(firstWeb?.id || list[0].id);
      }
    });
  }, [loadSessions]);

  useEffect(() => {
    if (!agentBusy || !activeId) return;
    pollTimer.current = setInterval(async () => {
      const msgs = await fetchMessages(activeId);
      if (!msgs) return;
      setMessages(prev => mergeMessageLists(prev, msgs));
      scrollToBottom();
    }, 2000);
    return () => {
      if (pollTimer.current) clearInterval(pollTimer.current);
    };
  }, [agentBusy, activeId, fetchMessages, scrollToBottom]);

  const appendMessage = useCallback((msg) => {
    setMessages(prev => {
      if (prev.some(m => m.id === msg.id)) return prev;
      return [...prev, mapMessage(msg)];
    });
    requestAnimationFrame(() => scrollToBottom(true));
  }, [scrollToBottom]);

  const handleWsMessage = useCallback((msg, sessionId, setSessionsFn) => {
    if (msg.type === 'connected') {
      if (msg.sessionId !== sessionId) return;
      setMessages((msg.messages || []).map(mapMessage));
      setAgentBusy(!!msg.agentBusy);
      setReadOnly(!!msg.readOnly);
      setSending(!!msg.agentBusy);
      stickToBottomRef.current = true;
      requestAnimationFrame(() => scrollToBottom(true));
    } else if (msg.type === 'user_message') {
      appendMessage({
        id: msg.id,
        role: 'user',
        content: msg.content,
        created_at: msg.created_at,
        attachments: msg.attachments,
      });
    } else if (msg.type === 'assistant_message') {
      appendMessage({
        id: msg.id,
        role: 'assistant',
        content: msg.content,
        created_at: msg.created_at,
      });
    } else if (msg.type === 'notification') {
      appendMessage({
        id: msg.id || `n-${Date.now()}`,
        role: 'assistant',
        content: msg.content,
        created_at: msg.created_at || new Date().toISOString(),
      });
    } else if (msg.type === 'set_typing') {
      setTyping(!!msg.active);
    } else if (msg.type === 'tool_status') {
      if (msg.phase === 'start' && msg.tool) setActiveTool(msg.tool);
      else if (msg.phase === 'end') setActiveTool('');
    } else if (msg.type === 'agent_busy') {
      setAgentBusy(!!msg.active);
      setSending(!!msg.active);
      if (!msg.active) {
        setTyping(false);
        setActiveTool('');
      }
    } else if (msg.type === 'approval_request') {
      setApproval(msg);
    } else if (msg.type === 'queued') {
      appendMessage({
        id: `q-${Date.now()}`,
        role: 'assistant',
        content: msg.content,
        created_at: new Date().toISOString(),
      });
      setAgentBusy(false);
      setSending(false);
    } else if (msg.type === 'session_title') {
      setSessionsFn(prev => prev.map(s =>
        s.id === msg.sessionId
          ? { ...s, title: msg.title, subtitle: msg.subtitle || s.subtitle }
          : s,
      ));
    } else if (msg.type === 'done') {
      setSending(false);
      setAgentBusy(false);
      setTyping(false);
      setActiveTool('');
    } else if (msg.type === 'error') {
      setError(msg.error || 'Error');
      setSending(false);
      setAgentBusy(false);
      setTyping(false);
      setActiveTool('');
    }
  }, [appendMessage, scrollToBottom]);

  const connectWs = useCallback((sessionId) => {
    if (!sessionId || !workspaceId) return;

    const gen = ++wsGenRef.current;
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }

    const prev = wsRef.current;
    if (prev) {
      prev.onclose = null;
      prev.onmessage = null;
      prev.close();
      wsRef.current = null;
      wsSessionRef.current = null;
    }

    setMessages([]);
    setTyping(false);
    setActiveTool('');
    setAgentBusy(false);
    setSending(false);
    stickToBottomRef.current = true;

    setReadOnly(sessionId.startsWith('tg-archive:') || sessionId === 'main');

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/portal/chat/ws?session=${encodeURIComponent(sessionId)}`);

    ws.onopen = () => {
      if (gen !== wsGenRef.current) {
        ws.close();
        return;
      }
      wsRef.current = ws;
      wsSessionRef.current = sessionId;
      setError('');
    };

    ws.onmessage = (ev) => {
      if (gen !== wsGenRef.current) return;
      if (wsSessionRef.current !== sessionId) return;
      try {
        handleWsMessage(JSON.parse(ev.data), sessionId, setSessions);
      } catch { /* ignore */ }
    };

    ws.onclose = () => {
      if (gen !== wsGenRef.current) return;
      if (wsRef.current === ws) {
        wsRef.current = null;
        wsSessionRef.current = null;
      }
      reconnectTimer.current = setTimeout(() => {
        if (wsGenRef.current === gen && activeIdRef.current === sessionId) {
          connectWs(sessionId);
        }
      }, 3000);
    };

    ws.onerror = () => {
      if (gen === wsGenRef.current) setError('Connection error');
    };
  }, [workspaceId, handleWsMessage]);

  useEffect(() => {
    if (!activeId) return;
    connectWs(activeId);
    setMobileView('chat');
    return () => {
      wsGenRef.current += 1;
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      if (pollTimer.current) clearInterval(pollTimer.current);
      const ws = wsRef.current;
      if (ws) {
        ws.onclose = null;
        ws.onmessage = null;
        ws.close();
        wsRef.current = null;
        wsSessionRef.current = null;
      }
    };
  }, [activeId, connectWs]);

  const createSession = async () => {
    const res = await fetch('/api/chat/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      credentials: 'same-origin',
      body: JSON.stringify({ title: 'New Chat' }),
    });
    const data = await res.json().catch(() => null);
    if (data?.id) {
      const now = data.createdAt || new Date().toISOString();
      setSessions(prev => [{
        id: data.id,
        title: data.title || 'New Chat',
        subtitle: now,
        isMain: false,
        createdAt: now,
        lastMessageAt: now,
      }, ...prev]);
      setActiveId(data.id);
    }
  };

  const deleteSession = async (id) => {
    if (id === 'main' || id.startsWith('tg-archive:')) return;
    if (!confirm('Delete this chat?')) return;
    await fetch(`/api/chat/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'X-CSRF-Token': csrf },
      credentials: 'same-origin',
    });
    if (activeId === id) {
      const next = sessions.find(s => !s.isTelegramArchive && s.id !== id);
      setActiveId(next?.id || sessions.find(s => s.id !== id)?.id || null);
    }
    await loadSessions();
  };

  const uploadFile = async (file) => {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch('/api/chat/upload', {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrf },
      credentials: 'same-origin',
      body: form,
    });
    const data = await res.json().catch(() => null);
    if (data?.path) return { path: data.path, name: file.name, mimeType: file.type };
    setError(data?.error || 'Upload failed');
    return null;
  };

  const sendMessage = async () => {
    const text = input.trim();
    if (!text && pendingFiles.length === 0) return;
    if (!activeId || readOnly) return;
    if (agentBusy) {
      setError('Agent is still working — please wait');
      return;
    }
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || wsSessionRef.current !== activeId) {
      setError('Not connected — wait a moment and try again');
      return;
    }
    setSending(true);
    setError('');
    const attachments = [...pendingFiles];
    setInput('');
    setPendingFiles([]);
    wsRef.current.send(JSON.stringify({
      type: 'message',
      content: text,
      attachments: attachments.map(a => ({ path: a.path, mimeType: a.mimeType })),
    }));
  };

  const onAttachFiles = async (files) => {
    for (const f of files) {
      const uploaded = await uploadFile(f);
      if (uploaded) setPendingFiles(prev => [...prev, uploaded]);
    }
  };

  const activeSession = sessions.find(s => s.id === activeId);
  const layoutClass = `chat-layout ${mobileView === 'sessions' ? 'mobile-sessions' : 'mobile-chat'}`;
  const statusLabel = activeTool
    ? `Using tool: ${activeTool}`
    : typing
      ? 'Agent is thinking…'
      : agentBusy
        ? 'Agent is working…'
        : '';

  const webChats = sessions.filter(s => !s.isTelegramArchive);
  const archives = sessions.filter(s => s.isTelegramArchive);

  const renderSession = (s) => html`
    <button key=${s.id}
      class="chat-session-item ${activeId === s.id ? 'active' : ''}"
      onClick=${() => setActiveId(s.id)}>
      <span class="session-text">
        <span class="title-row">
          <span class="title">${s.title || 'Chat'}</span>
        </span>
        ${(s.subtitle || s.createdAt) && html`
          <span class="subtitle">${formatDateTime(s.subtitle || s.createdAt)}</span>
        `}
      </span>
      ${s.isTelegramCurrent && html`<span class="badge-sync">Current</span>`}
      ${s.isTelegramArchive && !s.isTelegramCurrent && html`<span class="badge-archive">Archive</span>`}
    </button>
  `;

  const renderBubble = (m) => html`
    <div key=${m.id} class="chat-bubble ${m.role}">
      ${m.attachments?.length > 0 && html`
        <div class="chat-bubble-attachments">
          ${m.attachments.map((a, i) => html`
            <span class="chat-attach-chip" key=${i}>📎 ${a.name || a.path?.split('/').pop() || 'file'}</span>
          `)}
        </div>
      `}
      ${m.content && html`<div dangerouslySetInnerHTML=${{ __html: simpleMarkdown(m.content) }}></div>`}
      <div class="msg-time">${formatTime(m.created_at)}</div>
    </div>
  `;

  return html`
    <link rel="stylesheet" href="/chat.css" />
    <div class=${layoutClass}>
      <aside class="chat-sidebar">
        <div class="chat-sidebar-header">
          <button class="btn btn-primary btn-sm" style="flex:1" onClick=${createSession}>+ New chat</button>
        </div>
        <div class="chat-session-list">
          ${loading ? html`<p class="empty">Loading…</p>` : html`
            ${webChats.length > 0 && html`<div class="session-divider">Chats</div>`}
            ${webChats.map(renderSession)}
            ${archives.length > 0 && html`<div class="session-divider">Telegram history</div>`}
            ${archives.map(renderSession)}
          `}
        </div>
      </aside>

      <section class="chat-main">
        <header class="chat-header">
          <button type="button" class="chat-back-btn" onClick=${() => setMobileView('sessions')}>← Chats</button>
          <div style="flex:1;min-width:0">
            <div style="font-weight:600;font-size:15px">${activeSession?.title || 'Chat'}</div>
            ${activeSession?.isTelegramArchive && html`<div style="font-size:11px;color:#7d8590">Telegram session (read-only)</div>`}
            ${activeSession?.subtitle && html`<div style="font-size:11px;color:#7d8590">${formatDateTime(activeSession.subtitle)}</div>`}
          </div>
          ${activeId && !activeId.startsWith('tg-archive:') && activeId !== 'main' && html`
            <button class="btn btn-danger btn-sm" onClick=${() => deleteSession(activeId)}>Delete</button>
          `}
        </header>

        <div class="chat-messages" ref=${messagesContainerRef} onScroll=${onMessagesScroll}>
          ${messages.length === 0 && !loading && html`<p class="empty">Send a message to start the conversation.</p>`}
          ${messages.map(renderBubble)}
        </div>

        ${error && html`<div class="chat-error">${error}</div>`}

        ${statusLabel && html`
          <div class="chat-agent-status">
            <span class="chat-agent-status-dot"></span>
            ${statusLabel}
          </div>
        `}

        ${!readOnly ? html`
          <div class="chat-composer">
            ${pendingFiles.length > 0 && html`
              <div class="chat-attachments-preview">
                ${pendingFiles.map((f, i) => html`
                  <span class="chat-attach-chip" key=${i}>
                    📎 ${f.name}
                    <button type="button" class="chat-attach-remove"
                      onClick=${() => setPendingFiles(prev => prev.filter((_, j) => j !== i))}>×</button>
                  </span>
                `)}
              </div>
            `}
            <div class="chat-composer-row">
              <button type="button" class="btn btn-secondary btn-icon" title="Attach file"
                disabled=${agentBusy}
                onClick=${() => fileInputRef.current?.click()}>📎</button>
              <button type="button" class="btn btn-secondary btn-icon" title="From Files"
                disabled=${agentBusy}
                onClick=${() => setShowFilePicker(true)}>📁</button>
              <textarea
                placeholder=${agentBusy ? 'Agent is working…' : 'Message your agent…'}
                value=${input}
                rows="1"
                onInput=${e => setInput(e.target.value)}
                onKeyDown=${e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
                disabled=${agentBusy || sending}
              />
              <button type="button" class="btn btn-primary btn-icon"
                disabled=${agentBusy || sending || (!input.trim() && !pendingFiles.length)}
                onClick=${sendMessage}>➤</button>
            </div>
            <input ref=${fileInputRef} type="file" multiple hidden
              onChange=${e => { onAttachFiles(e.target.files); e.target.value = ''; }} />
          </div>
        ` : html`
          <div class="chat-composer chat-composer-readonly">
            <p class="empty" style="padding:12px">This session is read-only.</p>
          </div>
        `}
      </section>
    </div>

    ${showFilePicker && html`
      <div class="file-picker-overlay" onClick=${() => setShowFilePicker(false)}>
        <div class="file-picker-panel" onClick=${e => e.stopPropagation()}>
          <div class="file-picker-header">
            <strong>Attach from Files</strong>
            <button type="button" class="btn btn-secondary btn-sm" onClick=${() => setShowFilePicker(false)}>Close</button>
          </div>
          <div class="file-picker-body">
            <${FilesPage} csrf=${csrf} pickMode=${true}
              onPickFile=${path => {
        setPendingFiles(prev => [...prev, { path, name: path.split('/').pop() }]);
        setShowFilePicker(false);
      }} />
          </div>
        </div>
      </div>
    `}

    <${ApprovalModal} request=${approval} csrf=${csrf}
      onClose=${() => setApproval(null)}
      onDecide=${() => setApproval(null)} />
  `;
}
