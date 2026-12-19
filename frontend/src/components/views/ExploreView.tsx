/**
 * ExploreView — "What We Know"
 *
 * The Answer-Layer simplified view of organisational knowledge for
 * non-technical users.  Shows a search bar, recent/relevant topics with
 * plain-language freshness indicators, and a knowledge-health summary.
 *
 * Technical internals (vector-store metrics, agent grid, token consumption,
 * embedding latency, chunk counts, memory clusters) are NOT shown here.
 * They remain available in IntelligenceView, accessible only through the
 * System / Engine Room nav group for Admin / Engineer roles.
 */

import './ExploreView.view.css';
import React, { useState, useMemo } from 'react';
import { Search, BookOpen, Clock, CheckCircle, AlertCircle, ChevronRight } from 'lucide-react';
import { MemoryData, IntelStats } from '../../types';

interface ExploreViewProps {
  memory: MemoryData | null;
  intelStats: IntelStats | null;
  openConflictsCount?: number;
}

/** Returns a plain-language freshness label given an ISO timestamp string and optional status */
function freshnessLabel(iso?: string, status?: string): { text: string; stale: boolean } {
  const statusStale = status === 'stale' || status === 'review_required';

  if (iso) {
    const ts = Date.parse(iso);
    if (!isNaN(ts)) {
      const ageMs = Date.now() - ts;
      const ageDays = Math.max(0, Math.floor(ageMs / 86_400_000));
      if (ageDays === 0) return { text: statusStale ? 'Updated today — needs review' : 'Updated today', stale: statusStale };
      if (ageDays === 1) return { text: statusStale ? 'Updated yesterday — needs review' : 'Updated yesterday', stale: statusStale };
      if (ageDays < 7) return { text: `Updated ${ageDays} days ago${statusStale ? ' — may be stale' : ''}`, stale: statusStale };
      if (ageDays < 14) return { text: `Updated last week${statusStale ? ' — may be stale' : ''}`, stale: statusStale };
      const weeks = Math.floor(ageDays / 7);
      const stale = statusStale || weeks >= 3;
      return { text: `From ${weeks} week${weeks > 1 ? 's' : ''} ago${stale ? ' — may be stale' : ''}`, stale };
    }
  }

  if (statusStale) return { text: 'Needs review', stale: true };
  return { text: 'Freshness unknown', stale: false };
}

interface TopicEntry {
  id: string;
  key: string;
  value: string;
  authority: string;
  source?: string;
  status?: string;
  timestamp?: string;
}

export const ExploreView: React.FC<ExploreViewProps> = ({ memory, intelStats, openConflictsCount }) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const sourceTopics: TopicEntry[] = useMemo(() => {
    const items: TopicEntry[] = [];

    if (memory?.long_term && memory.long_term.length > 0) {
      for (const d of memory.long_term) {
        items.push({
          id: `doc-${d.id}`,
          key: d.title,
          value: d.content,
          authority: d.owner || d.source,
          source: d.source,
          status: d.status,
          timestamp: d.timestamp,
        });
      }
    }

    if (memory?.short_term && memory.short_term.length > 0) {
      for (const e of memory.short_term) {
        items.push({
          id: `evt-${e.id}`,
          key: e.title,
          value: e.content,
          authority: e.owner || e.source,
          source: e.source,
          timestamp: e.timestamp,
        });
      }
    }

    if (items.length === 0 && memory?.company_context && memory.company_context.length > 0) {
      for (const c of memory.company_context) {
        items.push({
          id: `ctx-${c.key}`,
          key: c.key,
          value: c.value,
          authority: c.authority,
        });
      }
    }

    return items;
  }, [memory]);

  const filtered = useMemo(() => {
    if (!searchQuery.trim()) return sourceTopics;
    const q = searchQuery.toLowerCase();
    return sourceTopics.filter(
      (t) =>
        t.key.toLowerCase().includes(q) ||
        t.value.toLowerCase().includes(q) ||
        t.authority.toLowerCase().includes(q) ||
        (t.source || '').toLowerCase().includes(q)
    );
  }, [sourceTopics, searchQuery]);

  const conflictsFound = openConflictsCount ?? intelStats?.conflict_detection?.conflicts_found ?? 0;

  return (
    <div className="view-container explore-view">
      {/* ── Page Header ── */}
      <header className="explore-header">
        <div className="explore-header-copy">
          <h1 className="explore-title">What We Know</h1>
          <p className="explore-subtitle">
            Search your organisation's verified knowledge — policies, decisions, and facts from
            across Slack, Notion, GitHub, Jira, and more.
          </p>
        </div>

        {/* Lightweight health pill — plain language only */}
        <div className="explore-health-pill">
          {conflictsFound > 0 ? (
            <>
              <AlertCircle size={14} className="explore-health-icon warn" />
              <span>
                {conflictsFound} item{conflictsFound > 1 ? 's' : ''} need review
              </span>
            </>
          ) : (
            <>
              <CheckCircle size={14} className="explore-health-icon ok" />
              <span>Knowledge up to date</span>
            </>
          )}
        </div>
      </header>

      {/* ── Search Bar ── */}
      <div className="explore-search-wrap">
        <Search size={16} className="explore-search-icon" />
        <input
          type="text"
          className="explore-search-input"
          placeholder="Search policies, decisions, facts… e.g. 'refund policy' or 'API migration'"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          autoFocus
        />
        {searchQuery && (
          <button
            className="explore-search-clear"
            onClick={() => setSearchQuery('')}
            aria-label="Clear search"
          >
            ✕
          </button>
        )}
      </div>

      {/* ── Topic List ── */}
      <div className="explore-topics-section">
        <div className="explore-section-label">
          {searchQuery
            ? `${filtered.length} result${filtered.length !== 1 ? 's' : ''} for "${searchQuery}"`
            : 'Recent & Relevant Topics'}
        </div>

        {filtered.length === 0 ? (
          <div className="explore-empty">
            <BookOpen size={28} className="explore-empty-icon" />
            <p>
              {sourceTopics.length === 0
                ? 'No knowledge items indexed yet. Connect integrations or ingest documents to populate this view.'
                : 'No matching topics found. Try different words or ask via the Ask view.'}
            </p>
          </div>
        ) : (
          <div className="explore-topic-list">
            {filtered.map((topic) => {
              const freshness = freshnessLabel(topic.timestamp, topic.status);
              const isExpanded = expandedId === topic.id;

              return (
                <div
                  key={topic.id}
                  className={`explore-topic-card ${isExpanded ? 'expanded' : ''} ${freshness.stale ? 'stale' : ''}`}
                  onClick={() => setExpandedId(isExpanded ? null : topic.id)}
                >
                  <div className="explore-topic-main">
                    <div className="explore-topic-content">
                      <span className="explore-topic-key">{topic.key}</span>
                      <p className="explore-topic-value">{topic.value}</p>
                    </div>

                    <div className="explore-topic-meta">
                      <span className={`explore-freshness-label ${freshness.stale ? 'stale' : 'fresh'}`}>
                        <Clock size={11} />
                        {freshness.text}
                      </span>
                      <ChevronRight size={14} className={`explore-chevron ${isExpanded ? 'rotated' : ''}`} />
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="explore-topic-expanded anim-fade-in">
                      <div className="explore-verified-by">
                        <CheckCircle size={12} className="explore-verified-icon" />
                        <span>
                          {topic.source ? (
                            <>
                              Source: <strong>{topic.source}</strong> · Verified by <strong>{topic.authority}</strong>
                            </>
                          ) : (
                            <>
                              Verified by <strong>{topic.authority}</strong>
                            </>
                          )}
                        </span>
                      </div>
                      {freshness.stale && (
                        <div className="explore-stale-notice">
                          <AlertCircle size={12} />
                          <span>
                            This information may be outdated or flagged for review. Check with the
                            team before relying on it.
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
