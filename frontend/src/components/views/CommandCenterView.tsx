import './CommandCenterView.view.css';
import React, { useState, useEffect, useRef } from 'react';
import {
  Send, Plus, Search, Trash2, Copy, Check,
  BookOpen, Edit2, Flag, Sparkles, Paperclip, Mic,
  Compass, Zap, HelpCircle, Gift, MoreHorizontal, ArrowUpRight,
  Cpu, CheckCircle2, AlertTriangle, RotateCcw, X
} from 'lucide-react';
import { apiService } from '../../services/api';
import { isConvexEnabled } from '../../lib/backendMode';
import { convexClient } from '../../lib/convexClient';
import { trackEvent } from '../../lib/posthog';
import { convexApi as api } from '../../lib/convexApi';
import { ChatMessage, ChatSession, ChatCitation } from '../../types';
import { useToast } from '../ui/ToastContainer';

interface CommandCenterViewProps {
  onNavigateInbox: () => void;
  onRefreshAll: () => void;
  organizationId?: string;
  userId?: string;
}

const SCRIPT_ACTION_CARDS = [
  {
    icon: '🚨',
    colorClass: 'amber',
    label: 'Triage open knowledge conflicts',
    query: 'Show all open conflicts and rank them by severity and business risk.',
  },
  {
    icon: '🪄',
    colorClass: 'blue',
    label: 'Query API & tech specs',
    query: 'What were the latest API changes, endpoints, or auth migrations across Slack and GitHub?',
  },
  {
    icon: '🐙',
    colorClass: 'green',
    label: 'Inspect connected GitHub repos',
    query: 'Which GitHub repositories are currently connected and monitored?',
  },
  {
    icon: '⚡',
    colorClass: 'pink',
    label: 'Compare docs vs. live Slack reality',
    query: 'Compare the old official documentation with live Slack operational reality.',
  },
];

const QUICK_PROMPTS = [
  'Show all open conflicts',
  'Explain the first conflict in detail',
  'What was the latest message from Slack?',
  'Which GitHub repos are connected?',
  'Approve the first conflict',
  'Give me a live system health overview',
];

export const CommandCenterView: React.FC<CommandCenterViewProps> = ({
  onNavigateInbox,
  onRefreshAll,
  organizationId = 'org-default',
  userId = 'default-user',
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputVal, setInputVal] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingPhase, setLoadingPhase] = useState<'thinking' | 'retrieving'>('thinking');
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => localStorage.getItem('cbos_active_session') || null
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editTitleVal, setEditTitleVal] = useState('');
  const [expandedCitationIdx, setExpandedCitationIdx] = useState<string | null>(null);
  const [showPromptDrawer, setShowPromptDrawer] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { showToast } = useToast();

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    if (messages.length > 0) scrollToBottom();
  }, [messages, loading]);

  useEffect(() => {
    loadSessions();
  }, []);

  useEffect(() => {
    if (activeSessionId) loadSessionHistory(activeSessionId);
  }, [activeSessionId]);

  useEffect(() => {
    if (!loading) return;
    setLoadingPhase('thinking');
    const timer = setTimeout(() => setLoadingPhase('retrieving'), 900);
    return () => clearTimeout(timer);
  }, [loading]);

  const loadSessions = async () => {
    try {
      if (isConvexEnabled() && convexClient) {
        const list = await convexClient.query(api.chatSessions.listSessions, { organizationId, userId });
        setSessions((list || []).map((s: any) => { const iso = new Date(s.updatedAt).toISOString(); return { session_id: s._id, title: s.title, message_count: 0, last_active: iso, created_at: iso, updated_at: iso }; }));
      } else {
        const data = await apiService.getChatSessions();
        setSessions(data.sessions || []);
      }
    } catch {
      // silent fallback
    }
  };

  const loadSessionHistory = async (sessionId: string) => {
    try {
      if (isConvexEnabled() && convexClient) {
        const msgs = await convexClient.query(api.chatSessions.getSessionMessages, { sessionId: sessionId as any });
        setMessages((msgs || []).map((m: any) => ({
          id: m._id,
          role: m.role === 'assistant' ? 'bot' : 'user',
          text: m.content,
          timestamp: new Date(m.createdAt).toISOString(),
          sources: m.citationsJson ? JSON.parse(m.citationsJson) : [],
        })));
        return;
      }
      const data = await apiService.getChatSession(sessionId);
      if (data?.history) {
        setMessages(
          data.history.map((m: any) => ({
            id: m.id,
            role: m.role,
            text: m.text,
            timestamp: m.timestamp,
            engine: m.engine,
            sources: m.sources,
          }))
        );
      }
    } catch (err) {
      console.error('Failed to load session history:', err);
    }
  };

  const handleSend = async (textToSend?: string) => {
    const query = (textToSend ?? inputVal).trim();
    if (!query || loading) return;

    setShowPromptDrawer(false);
    const nowIso = new Date().toISOString();
    const userMsg: ChatMessage = { role: 'user', text: query, timestamp: nowIso };
    const initialBotMsg: ChatMessage = { role: 'bot', text: '', timestamp: nowIso, isStreaming: true };

    setMessages((prev) => [...prev, userMsg, initialBotMsg]);
    if (!textToSend) setInputVal('');
    setLoading(true);

    try {
      if (isConvexEnabled() && convexClient) {
        let sid = activeSessionId;
        if (!sid) {
          sid = await convexClient.mutation(api.chatSessions.createSession, {
            organizationId,
            userId,
            title: query.slice(0, 48),
          });
          if (sid) {
            setActiveSessionId(sid);
            localStorage.setItem('cbos_active_session', sid);
          }
        }
        const res = await convexClient.action(api.chat.sendMessage, {
          organizationId,
          userId,
          message: query,
          sessionId: sid as any,
        });
        setMessages((prev) => {
          const updated = [...prev];
          const lastIdx = updated.length - 1;
          if (lastIdx >= 0 && updated[lastIdx].role === 'bot') {
            updated[lastIdx] = {
              ...updated[lastIdx],
              text: res.answer,
              engine: 'convex-gemini',
              sources: (res.citations || []) as any,
              isStreaming: false,
            };
          }
          return updated;
        });
        trackEvent('chat_query', {
          backend: 'convex',
          surface: 'command_center',
          citations: res.citations?.length || 0,
        });
        loadSessions();
        setLoading(false);
        return;
      }
      await apiService.streamChatMessage(
        { message: query, session_id: activeSessionId },
        (chunkText: string) => {
          setMessages((prev) => {
            const updated = [...prev];
            const lastIdx = updated.length - 1;
            if (lastIdx >= 0 && updated[lastIdx].role === 'bot') {
              updated[lastIdx] = {
                ...updated[lastIdx],
                text: updated[lastIdx].text + chunkText,
                isStreaming: true,
              };
            }
            return updated;
          });
        },
        (data) => {
          setMessages((prev) => {
            const updated = [...prev];
            const lastIdx = updated.length - 1;
            if (lastIdx >= 0 && updated[lastIdx].role === 'bot') {
              updated[lastIdx] = {
                ...updated[lastIdx],
                text: data.full_text || updated[lastIdx].text,
                engine: data.engine,
                sources: Array.isArray(data.sources) ? data.sources : [],
                isStreaming: false,
              };
            }
            return updated;
          });

          if (data.session_id && data.session_id !== activeSessionId) {
            setActiveSessionId(data.session_id);
            localStorage.setItem('cbos_active_session', data.session_id);
          }
          trackEvent('chat_query', {
            backend: 'fastapi',
            surface: 'command_center',
            engine: data.engine,
            citations: Array.isArray(data.sources) ? data.sources.length : 0,
          });
          loadSessions();

          if (['approve', 'reject', 'reopen', 'reset', 'assign', 'owner', 'severity', 'risk'].some((kw) => query.toLowerCase().includes(kw))) {
            onRefreshAll();
          }
          setLoading(false);
        },
        (err) => {
          setMessages((prev) => {
            const updated = [...prev];
            const lastIdx = updated.length - 1;
            if (lastIdx >= 0 && updated[lastIdx].role === 'bot') {
              updated[lastIdx] = {
                ...updated[lastIdx],
                text: `⚠️ Something went wrong: ${err.message}`,
                isStreaming: false,
              };
            }
            return updated;
          });
          setLoading(false);
        }
      );
    } catch {
      setMessages((prev) => [
        ...prev,
        { role: 'bot', text: '⚠️ Could not reach the server. Please try again.', timestamp: new Date().toISOString() },
      ]);
      setLoading(false);
    }
  };

  const handleCopy = (text: string, index: number) => {
    navigator.clipboard.writeText(text);
    setCopiedIndex(index);
    showToast('Response copied to clipboard', 'info');
    setTimeout(() => setCopiedIndex(null), 2000);
  };

  const handleFlagConflict = (_msgText: string) => {
    showToast('⚑ Opened Conflict Inbox for review', 'warning');
    onNavigateInbox();
  };

  const handleNewChat = async () => {
    try {
      const res =
        isConvexEnabled() && convexClient
          ? { session_id: await convexClient.mutation(api.chatSessions.createSession, { organizationId, userId, title: 'New Conversation' }) }
          : await apiService.createChatSession('New Conversation');
      setActiveSessionId(res.session_id);
      localStorage.setItem('cbos_active_session', res.session_id);
      setMessages([]);
      loadSessions();
      showToast('Started a new conversation', 'info');
    } catch {
      setActiveSessionId(null);
      localStorage.removeItem('cbos_active_session');
      setMessages([]);
    }
    setTimeout(() => inputRef.current?.focus(), 50);
  };

  const handleRenameSession = async (sid: string) => {
    const clean = editTitleVal.trim();
    if (!clean) {
      setEditingSessionId(null);
      return;
    }
    try {
      if ((apiService as any).renameChatSession) {
        await (apiService as any).renameChatSession(sid, clean);
      }
      setSessions((prev) => prev.map((s) => (s.session_id === sid ? { ...s, title: clean } : s)));
      showToast('Conversation renamed', 'info');
    } catch {
      showToast('Could not rename conversation', 'error');
    }
    setEditingSessionId(null);
  };

  const handleDeleteSession = async (e: React.MouseEvent, sid: string) => {
    e.stopPropagation();
    try {
      if (isConvexEnabled() && convexClient) {
        await convexClient.mutation(api.chatSessions.deleteSession, { sessionId: sid as any });
      } else {
        await apiService.deleteChatSession(sid);
      }
      if (activeSessionId === sid) {
        setActiveSessionId(null);
        localStorage.removeItem('cbos_active_session');
        setMessages([]);
      }
      loadSessions();
      showToast('Conversation deleted', 'info');
    } catch {
      showToast('Failed to delete conversation', 'error');
    }
  };

  // Safe inline HTML formatter supporting bold, italic, code, and links
  const formatInline = (str: string) => {
    const escaped = str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    return escaped
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer" class="cc-md-link">$1 ↗</a>')
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.*?)\*/g, '<em>$1</em>')
      .replace(/`([^`]+)`/g, '<code class="cc-md-code">$1</code>');
  };

  // Full Markdown block renderer (supports GFM tables, fenced code blocks, lists, blockquotes, headers)
  const renderMarkdown = (text: string) => {
    if (!text) return null;
    const lines = text.split('\n');
    const elements: React.ReactNode[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // 1. Fenced code block (```)
      if (line.trim().startsWith('```')) {
        const lang = line.trim().slice(3).trim();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          codeLines.push(lines[i]);
          i++;
        }
        i++; // skip closing ```
        elements.push(
          <pre key={`code-${i}`} className="cc-md-pre">
            {lang && <div className="cc-md-code-lang">{lang}</div>}
            <code>{codeLines.join('\n')}</code>
          </pre>
        );
        continue;
      }

      // 2. Markdown Table (| Col 1 | Col 2 |)
      if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
        const tableLines: string[] = [];
        while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
          tableLines.push(lines[i].trim());
          i++;
        }
        if (tableLines.length >= 2) {
          const parseRow = (r: string) =>
            r
              .slice(1, -1)
              .split('|')
              .map((c) => c.trim());
          const headers = parseRow(tableLines[0]);
          const bodyRows = tableLines
            .slice(1)
            .filter((r) => !/^\|?[\s:-]+\|[\s|:-]*$/.test(r))
            .map(parseRow);

          elements.push(
            <div key={`tbl-${i}`} className="cc-md-table-wrap">
              <table className="cc-md-table">
                <thead>
                  <tr>
                    {headers.map((h, hIdx) => (
                      <th key={hIdx} dangerouslySetInnerHTML={{ __html: formatInline(h) }} />
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {bodyRows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx} dangerouslySetInnerHTML={{ __html: formatInline(cell) }} />
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
          continue;
        }
      }

      // 3. Headings
      if (line.startsWith('### ')) {
        elements.push(
          <h4 key={i} className="cc-md-h3" dangerouslySetInnerHTML={{ __html: formatInline(line.slice(4)) }} />
        );
        i++;
        continue;
      }
      if (line.startsWith('## ')) {
        elements.push(
          <h3 key={i} className="cc-md-h2" dangerouslySetInnerHTML={{ __html: formatInline(line.slice(3)) }} />
        );
        i++;
        continue;
      }
      if (line.startsWith('# ')) {
        elements.push(
          <h2 key={i} className="cc-md-h1" dangerouslySetInnerHTML={{ __html: formatInline(line.slice(2)) }} />
        );
        i++;
        continue;
      }

      // 4. Unordered Bullet Lists (•, -, *)
      if (/^\s*[-•*]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-•*]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-•*]\s+/, ''));
          i++;
        }
        elements.push(
          <ul key={`ul-${i}`} className="cc-md-ul">
            {items.map((item, idx) => (
              <li key={idx} className="cc-md-li" dangerouslySetInnerHTML={{ __html: formatInline(item) }} />
            ))}
          </ul>
        );
        continue;
      }

      // 5. Ordered Numbered Lists (1., 2.)
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
          i++;
        }
        elements.push(
          <ol key={`ol-${i}`} className="cc-md-ol">
            {items.map((item, idx) => (
              <li key={idx} className="cc-md-li" dangerouslySetInnerHTML={{ __html: formatInline(item) }} />
            ))}
          </ol>
        );
        continue;
      }

      // 6. Blockquotes
      if (line.startsWith('> ')) {
        elements.push(
          <blockquote key={i} className="cc-md-quote" dangerouslySetInnerHTML={{ __html: formatInline(line.slice(2)) }} />
        );
        i++;
        continue;
      }

      // 7. Horizontal Rule
      if (line.trim() === '---') {
        elements.push(<hr key={i} className="cc-md-hr" />);
        i++;
        continue;
      }

      // 8. Empty Line Gap
      if (!line.trim()) {
        elements.push(<div key={i} className="cc-md-gap" />);
        i++;
        continue;
      }

      // 9. Standard Paragraph
      elements.push(
        <p key={i} className="cc-md-p" dangerouslySetInnerHTML={{ __html: formatInline(line) }} />
      );
      i++;
    }

    return elements;
  };

  // Extracts quoted actionable commands (e.g. 'Approve this conflict', "Show all open conflicts")
  const extractSuggestedActions = (text: string): string[] => {
    if (!text) return [];
    const matches = new Set<string>();
    const regex = /['"]((?:Approve|Reject|Reopen|Explain|Show|What|Compare|Draft|Which)[^'"]{5,65})['"]/gi;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const candidate = m[1].trim();
      if (!candidate.includes('[') && !candidate.includes('{')) {
        matches.add(candidate);
      }
      if (matches.size >= 3) break;
    }
    return Array.from(matches);
  };

  const buildInlineAttribution = (cit: ChatCitation): string => {
    const source = cit.source || 'Knowledge Base';
    const owner = cit.owner;
    if (owner) return `${source} · ${owner}`;
    return source;
  };

  const formatEngineLabel = (engine?: string) => {
    if (!engine) return 'Gemini Grounded';
    if (engine.includes('gemini')) return 'Gemini 3.1 Flash Lite';
    if (engine.includes('cognitive')) return 'Cognitive Reasoner';
    return engine;
  };

  const filteredSessions = sessions.filter((s) =>
    (s.title || '').toLowerCase().includes(searchQuery.toLowerCase())
  );

  const isEmpty = messages.length === 0 && !loading;

  return (
    <div className="view-container cc-view">
      {/* ── Top Header ── */}
      <header className="cc-top-header">
        <div className="cc-header-left">
          <h1 className="cc-header-title">AI Chat</h1>
          <span className="cc-engine-pill">
            <Sparkles size={11} />
            <span>Conflict-Aware RAG v3.0</span>
          </span>
        </div>
        <div className="cc-header-right">
          <button className="cc-upgrade-btn" onClick={() => showToast('Enterprise Pro Plan active', 'info')}>
            <Zap size={13} />
            <span>Upgrade</span>
          </button>
          <button className="cc-icon-btn" title="Help" onClick={() => showToast('Ask anything about conflicts, Slack events, or GitHub PRs', 'info')}>
            <HelpCircle size={15} />
          </button>
          <button className="cc-icon-btn" title="System Capabilities" onClick={() => handleSend('What can you do and how does the 5-layer architecture work?')}>
            <Gift size={15} />
          </button>
        </div>
      </header>

      {/* ── Layout Grid: Center Chat Canvas + Right Projects Rail ── */}
      <div className="cc-layout-grid">
        {/* Main Chat Canvas */}
        <div className="cc-chat-canvas">
          <div className="cc-chat-scroll-area">
            {isEmpty ? (
              /* ── Empty State Hero + 2x2 Action Cards ── */
              <div className="cc-hero-wrap anim-fade-in">
                <div className="cc-hero-badge">
                  <Sparkles size={13} />
                  <span>Grounded on Live Slack, GitHub & Canonical Docs</span>
                </div>
                <h2 className="cc-hero-title">Welcome to Axiom</h2>
                <p className="cc-hero-sub">
                  Ask questions across your engineering knowledge graph, inspect documentation drift, or execute Layer 0 approvals directly from chat.
                </p>

                <div className="cc-action-cards-grid">
                  {SCRIPT_ACTION_CARDS.map((card) => (
                    <button
                      key={card.label}
                      className="cc-action-card"
                      onClick={() => handleSend(card.query)}
                    >
                      <div className="cc-action-card-left">
                        <span className={`cc-action-chip-icon ${card.colorClass}`}>
                          {card.icon}
                        </span>
                        <span className="cc-action-card-label">{card.label}</span>
                      </div>
                      <span className="cc-action-plus">
                        <ArrowUpRight size={14} />
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              /* ── Messages Thread ── */
              messages.map((msg, idx) => {
                const isBot = msg.role === 'bot';
                const isWaitingFirstToken = isBot && msg.isStreaming && !msg.text;
                const validSources = Array.isArray(msg.sources)
                  ? msg.sources.filter((s): s is ChatCitation => typeof s === 'object' && s !== null && ('title' in s || 'source' in s))
                  : [];
                const suggestedActions = isBot && !msg.isStreaming ? extractSuggestedActions(msg.text) : [];

                return (
                  <div key={idx} className={`chat-bubble-wrap ${msg.role}`}>
                    <div className="chat-avatar-icon">
                      {msg.role === 'user' ? '👤' : '✦'}
                    </div>
                    <div className="chat-bubble">
                      {isWaitingFirstToken ? (
                        <div className="cc-inline-thinking">
                          <span className="cc-loading-dot-pulse" />
                          <span className="cc-loading-phase-text">
                            {loadingPhase === 'thinking'
                              ? 'Analyzing knowledge graph & active conflicts…'
                              : 'Synthesizing grounded response…'}
                          </span>
                        </div>
                      ) : (
                        <div className="cc-markdown-body">
                          {renderMarkdown(msg.text)}
                          {msg.isStreaming && <span className="cc-streaming-cursor" />}
                        </div>
                      )}

                      {/* One-Click Suggested Follow-Up / Action Chips */}
                      {suggestedActions.length > 0 && (
                        <div className="cc-suggested-actions-row">
                          {suggestedActions.map((act, aIdx) => (
                            <button
                              key={aIdx}
                              className="cc-suggested-action-chip"
                              onClick={() => handleSend(act)}
                              disabled={loading}
                            >
                              <Sparkles size={11} />
                              <span>{act}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Collapsible RAG Citation Pills */}
                      {isBot && !msg.isStreaming && validSources.length > 0 && (
                        <div className="chat-citations-box">
                          <div className="rag-citations-label">
                            <BookOpen size={12} />
                            <span>Verified Sources ({validSources.length})</span>
                          </div>
                          <div className="rag-citations-list">
                            {validSources.map((cit: ChatCitation, citIdx: number) => {
                              const citKey = `${idx}-${citIdx}`;
                              const isExpanded = expandedCitationIdx === citKey;
                              return (
                                <div
                                  key={citIdx}
                                  className={`rag-citation-chip ${isExpanded ? 'expanded' : ''}`}
                                  onClick={() => setExpandedCitationIdx(isExpanded ? null : citKey)}
                                >
                                  <div className="rag-citation-head">
                                    <span className="rag-citation-attribution">
                                      {buildInlineAttribution(cit)}
                                    </span>
                                    <span className="rag-citation-expand-hint">
                                      {isExpanded ? 'Hide' : 'Inspect'}
                                    </span>
                                  </div>
                                  {isExpanded && (
                                    <div className="rag-citation-detail anim-fade-in">
                                      <div className="rag-citation-detail-title">{cit.title || 'Canonical Record'}</div>
                                      {cit.snippet && (
                                        <div className="rag-citation-snippet">"{cit.snippet}"</div>
                                      )}
                                      <div className="rag-citation-score-row">
                                        Match Confidence: <strong>{Math.round((cit.score || 0.88) * 100)}%</strong>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Message Footer Meta Bar */}
                      {!isWaitingFirstToken && (
                        <div className="chat-meta-bar">
                          <div className="chat-meta-left">
                            <span>
                              {new Date(msg.timestamp || Date.now()).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </span>
                            {isBot && !msg.isStreaming && (
                              <span className="chat-engine-tag">
                                <Cpu size={10} />
                                {formatEngineLabel(msg.engine)}
                              </span>
                            )}
                          </div>

                          <div className="chat-meta-actions">
                            {isBot && !msg.isStreaming && (
                              <>
                                <button
                                  className={`chat-copy-btn ${copiedIndex === idx ? 'copied' : ''}`}
                                  onClick={() => handleCopy(msg.text, idx)}
                                  title="Copy response"
                                >
                                  {copiedIndex === idx ? <Check size={12} /> : <Copy size={12} />}
                                  <span>{copiedIndex === idx ? 'Copied' : 'Copy'}</span>
                                </button>

                                <button
                                  className="chat-flag-btn"
                                  onClick={() => handleFlagConflict(msg.text)}
                                  title="Open Conflict Inbox to review discrepancies"
                                >
                                  <Flag size={12} />
                                  <span>Review Inbox</span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* ── Contained Floating Input Area ── */}
          <div className="cc-input-container">
            {/* Quick Prompt Drawer */}
            {showPromptDrawer && (
              <div className="cc-prompt-drawer anim-fade-in">
                <div className="cc-prompt-drawer-head">
                  <span>Suggested Enterprise Commands</span>
                  <button className="cc-prompt-close" onClick={() => setShowPromptDrawer(false)}>
                    <X size={13} />
                  </button>
                </div>
                <div className="cc-prompt-drawer-grid">
                  {QUICK_PROMPTS.map((qp) => (
                    <button
                      key={qp}
                      className="cc-prompt-drawer-item"
                      onClick={() => handleSend(qp)}
                    >
                      <Sparkles size={11} />
                      <span>{qp}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="cc-floating-input-box">
              <div className="cc-input-main-row">
                <input
                  ref={inputRef}
                  type="text"
                  className="cc-chat-input"
                  placeholder="Ask about conflicts, Slack decisions, GitHub repos, or say 'Approve CONF-001'..."
                  value={inputVal}
                  onChange={(e) => setInputVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                />
                <button
                  className={`cc-send-action-btn ${inputVal.trim() ? 'active' : ''}`}
                  onClick={() => handleSend()}
                  disabled={!inputVal.trim() || loading}
                  title="Send message"
                >
                  <Send size={15} />
                </button>
              </div>

              {/* Sub-actions toolbar row */}
              <div className="cc-input-toolbar-row">
                <div className="cc-toolbar-left">
                  <button
                    className="cc-toolbar-btn"
                    onClick={() => showToast('Document ingestion available in Connections', 'info')}
                  >
                    <Paperclip size={13} />
                    <span>Attach</span>
                  </button>
                  <button
                    className="cc-toolbar-btn"
                    onClick={() => showToast('Voice input ready', 'info')}
                  >
                    <Mic size={13} />
                    <span>Voice Message</span>
                  </button>
                  <button
                    className={`cc-toolbar-btn ${showPromptDrawer ? 'active' : ''}`}
                    onClick={() => setShowPromptDrawer((prev) => !prev)}
                  >
                    <Compass size={13} />
                    <span>Browse Prompts</span>
                  </button>
                </div>
                <div className="cc-toolbar-right">
                  <span className="cc-char-counter">{inputVal.length} / 3,000</span>
                </div>
              </div>
            </div>

            <p className="cc-disclaimer-text">
              Grounded on live organizational state · Model: Google Gemini 3.1 Flash Lite + Zero-Key Cognitive Fallback
            </p>
          </div>
        </div>

        {/* ── Right Projects / History Rail ── */}
        <aside className="cc-projects-rail">
          <div className="cc-projects-header">
            <span className="cc-projects-title">Conversations ({sessions.length})</span>
            <div style={{ display: 'flex', gap: '4px' }}>
              <button
                className="cc-icon-btn"
                onClick={handleNewChat}
                title="New Conversation"
                style={{ width: '26px', height: '26px' }}
              >
                <Plus size={13} />
              </button>
            </div>
          </div>

          {/* Session Search Filter */}
          {sessions.length > 2 && (
            <div className="cc-projects-search-wrap">
              <Search size={12} className="cc-projects-search-icon" />
              <input
                type="text"
                className="cc-projects-search-input"
                placeholder="Filter chats..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
          )}

          <div className="cc-projects-list">
            {filteredSessions.length > 0 ? (
              filteredSessions.map((s) => {
                const isEditing = editingSessionId === s.session_id;
                return (
                  <div
                    key={s.session_id}
                    className={`cc-project-card ${activeSessionId === s.session_id ? 'active' : ''}`}
                    onClick={() => {
                      if (!isEditing) {
                        setActiveSessionId(s.session_id);
                        localStorage.setItem('cbos_active_session', s.session_id);
                      }
                    }}
                  >
                    <div className="cc-project-card-info">
                      {isEditing ? (
                        <input
                          type="text"
                          className="cc-project-rename-input"
                          value={editTitleVal}
                          autoFocus
                          onChange={(e) => setEditTitleVal(e.target.value)}
                          onBlur={() => handleRenameSession(s.session_id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleRenameSession(s.session_id);
                            if (e.key === 'Escape') setEditingSessionId(null);
                          }}
                          onClick={(e) => e.stopPropagation()}
                        />
                      ) : (
                        <span className="cc-project-card-title">{s.title || 'New Conversation'}</span>
                      )}
                      <span className="cc-project-card-sub">{s.message_count || 1} messages</span>
                    </div>

                    <div className="cc-project-card-actions">
                      <button
                        className="cc-item-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingSessionId(s.session_id);
                          setEditTitleVal(s.title || '');
                        }}
                        title="Rename"
                      >
                        <Edit2 size={11} />
                      </button>
                      <button
                        className="cc-item-btn delete"
                        onClick={(e) => handleDeleteSession(e, s.session_id)}
                        title="Delete"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            ) : (
              <div style={{ padding: '24px 12px', textAlign: 'center', color: 'var(--text-dim)', fontSize: '12px' }}>
                No matching conversations.
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
};
export default CommandCenterView;