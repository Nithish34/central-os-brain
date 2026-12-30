import React, { useState } from 'react';
import {
  Terminal,
  Copy,
  Check,
  Shield,
  Plug,
  ArrowRight,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  BookOpen,
  Code2,
} from 'lucide-react';
import { IntegrationConnector, UserProfile } from '../../types';
import { useToast } from '../ui/ToastContainer';
import './McpView.view.css';

interface McpViewProps {
  integrations: IntegrationConnector[];
  currentUser?: UserProfile | null;
  onNavigate: (view: string) => void;
}

type ClientId = 'claude-code' | 'antigravity' | 'cursor' | 'vscode' | 'codex' | 'web-connectors';

interface SnippetBlock {
  id: string;
  label: string;
  code: string;
}

interface ClientGuide {
  id: ClientId;
  name: string;
  note: string;
  snippets: SnippetBlock[];
  steps: string[];
}

const DEFAULT_MCP_URL = 'https://central-os-brain-mcp.nithishramesh634.workers.dev/mcp';

export const McpView: React.FC<McpViewProps> = ({ integrations, currentUser, onNavigate }) => {
  const mcpUrl =
    (import.meta.env.VITE_MCP_URL as string | undefined)?.trim().replace(/\/$/, '') ||
    DEFAULT_MCP_URL;
  const [activeClient, setActiveClient] = useState<ClientId>('claude-code');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const { showToast } = useToast();

  const slackConnected = integrations.some((i) => i.provider === 'slack' && i.status === 'connected');
  const githubConnected = integrations.some((i) => i.provider === 'github' && i.status === 'connected');

  const handleCopy = async (text: string, id: string, label = 'Copied to clipboard!') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      showToast(label, 'info');
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      showToast('Could not copy automatically — please select and copy the text.', 'error');
    }
  };

  const clients: ClientGuide[] = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      note: 'Recommended for CLI users. Uses Streamable HTTP with OAuth 2.1 automatic discovery.',
      snippets: [
        {
          id: 'cc-add',
          label: 'Terminal command',
          code: `claude mcp add --transport http decisions ${mcpUrl}`,
        },
      ],
      steps: [
        'Run the terminal command above once.',
        'Open Claude Code and type /mcp.',
        'Select decisions, sign in with your account, and click Approve on /oauth/consent.',
        'Ask: "Use decisions to find why we made <topic>."',
      ],
    },
    {
      id: 'antigravity',
      name: 'Antigravity IDE / App',
      note: 'Add the decisions entry alongside your existing servers in ~/.gemini/config/mcp_config.json.',
      snippets: [
        {
          id: 'agy-http',
          label: 'Option A — Direct HTTP (~/.gemini/config/mcp_config.json)',
          code: JSON.stringify(
            {
              mcpServers: {
                decisions: {
                  serverUrl: mcpUrl,
                },
              },
            },
            null,
            2,
          ),
        },
        {
          id: 'agy-bridge',
          label: 'Option B — mcp-remote bridge (if browser login times out)',
          code: JSON.stringify(
            {
              mcpServers: {
                decisions: {
                  command: 'npx',
                  args: ['-y', 'mcp-remote', mcpUrl],
                },
              },
            },
            null,
            2,
          ),
        },
        {
          id: 'agy-login',
          label: 'One-time terminal sign-in (prevents IDE EOF timeout)',
          code: `npx -y mcp-remote ${mcpUrl}`,
        },
      ],
      steps: [
        'Add one of the JSON blocks above inside your existing mcpServers object.',
        'If using Option B, run the one-time terminal sign-in command, click Approve in your browser, wait until connected, then press Ctrl+C.',
        'Reload MCP Servers (IDE: ... -> MCP Servers, App: Plugins -> Installed -> MCP Servers, CLI: /mcp).',
        'Start a new chat so find_decision and explain_why appear in the tool list.',
      ],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      note: 'Works with Cursor Settings -> MCP or ~/.cursor/mcp.json.',
      snippets: [
        {
          id: 'cursor-json',
          label: '~/.cursor/mcp.json',
          code: JSON.stringify(
            {
              mcpServers: {
                decisions: {
                  url: mcpUrl,
                },
              },
            },
            null,
            2,
          ),
        },
      ],
      steps: [
        'Add the snippet above to ~/.cursor/mcp.json (or via Cursor Settings -> MCP).',
        'Click Connect / Authenticate next to decisions.',
        'Sign in with your account and click Approve in the browser.',
      ],
    },
    {
      id: 'vscode',
      name: 'VS Code Copilot',
      note: 'Copilot only loads MCP servers registered in .vscode/mcp.json (or Command Palette -> MCP: Add Server), not from a plain terminal process.',
      snippets: [
        {
          id: 'vscode-http',
          label: '.vscode/mcp.json (HTTP)',
          code: JSON.stringify(
            {
              servers: {
                decisions: {
                  type: 'http',
                  url: mcpUrl,
                },
              },
            },
            null,
            2,
          ),
        },
        {
          id: 'vscode-stdio',
          label: '.vscode/mcp.json (mcp-remote bridge)',
          code: JSON.stringify(
            {
              servers: {
                decisions: {
                  type: 'stdio',
                  command: 'npx',
                  args: ['-y', 'mcp-remote', mcpUrl],
                },
              },
            },
            null,
            2,
          ),
        },
      ],
      steps: [
        'Create .vscode/mcp.json in your project (or run Ctrl+Shift+P -> MCP: Add Server).',
        'Start the server and complete the browser OAuth consent prompt.',
        'Switch Copilot Chat to Agent mode so find_decision and explain_why are enabled.',
      ],
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      note: 'Register the remote Streamable HTTP MCP server in ~/.codex/config.toml.',
      snippets: [
        {
          id: 'codex-toml',
          label: '~/.codex/config.toml',
          code: `[mcp_servers.decisions]\nurl = "${mcpUrl}"`,
        },
      ],
      steps: [
        'Add the TOML block above to ~/.codex/config.toml.',
        'Run codex mcp login decisions (or follow the OAuth prompt on first connection).',
        'Sign in and click Approve on /oauth/consent.',
      ],
    },
    {
      id: 'web-connectors',
      name: 'Claude & ChatGPT',
      note: 'Use the built-in custom connector settings with OAuth 2.1 dynamic client registration.',
      snippets: [
        {
          id: 'web-url',
          label: 'Remote MCP Server URL',
          code: mcpUrl,
        },
      ],
      steps: [
        'Claude: Settings -> Connectors -> Add custom connector -> paste the URL above.',
        'ChatGPT: Settings -> Connectors / Apps -> Create custom connector -> paste the URL above and select OAuth.',
        'Sign in with your own Axiom OS account and click Approve on /oauth/consent.',
      ],
    },
  ];

  const selected = clients.find((c) => c.id === activeClient) ?? clients[0];

  const verifyCurl = `curl -i -X POST ${mcpUrl} \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'`;

  const multiUserCmd = `MCP_REMOTE_CONFIG_DIR="$HOME/.mcp-auth-user-b" npx -y mcp-remote ${mcpUrl}`;

  return (
    <div className="view-container mcp-view">
      {/* Header */}
      <header className="mcp-head">
        <div className="mcp-head-copy">
          <div className="mcp-head-badges">
            <span className="layer-chip l5">MCP SERVER · OAUTH 2.1</span>
            <span className="badge ok">
              <Shield size={11} />
              Per-user isolated
            </span>
          </div>
          <h1 className="mcp-title">Connect via MCP</h1>
          <p className="mcp-sub">
            Connect Claude Code, Antigravity, Cursor, VS Code Copilot, Codex, Claude, or ChatGPT
            directly to your own Slack and GitHub decision history. Every query runs strictly under
            your signed-in identity.
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => onNavigate('integrations')}>
          <Plug size={14} />
          <span>Manage Connections</span>
        </button>
      </header>

      {/* Endpoint & User Readiness */}
      <div className="mcp-endpoint-card">
        <div className="mcp-endpoint-meta">
          <span className="mcp-eyebrow">Streamable HTTP MCP Endpoint</span>
          <code className="mcp-endpoint-url">{mcpUrl}</code>
        </div>
        <div className="mcp-status-row">
          <span className={`mcp-conn-pill ${slackConnected ? 'is-ok' : 'is-warn'}`}>
            {slackConnected ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
            Slack {slackConnected ? 'Connected' : 'Not Connected'}
          </span>
          <span className={`mcp-conn-pill ${githubConnected ? 'is-ok' : 'is-warn'}`}>
            {githubConnected ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
            GitHub {githubConnected ? 'Connected' : 'Not Connected'}
          </span>
          <button
            className="btn btn-ghost mcp-copy-btn"
            onClick={() => void handleCopy(mcpUrl, 'endpoint-url', 'MCP URL copied!')}
          >
            {copiedId === 'endpoint-url' ? <Check size={13} /> : <Copy size={13} />}
            <span>{copiedId === 'endpoint-url' ? 'Copied' : 'Copy URL'}</span>
          </button>
        </div>
      </div>

      {/* 3-Step Onboarding */}
      <section className="mcp-steps">
        <article className="mcp-step-card">
          <div className="mcp-step-num">1</div>
          <h3 className="mcp-step-title">Connect your own Slack & GitHub</h3>
          <p className="mcp-step-desc">
            Your tokens are encrypted server-side and scoped strictly to what{' '}
            {currentUser?.email ? <strong>{currentUser.email}</strong> : 'your account'} can see.
            Slack is searched live (no message copies stored).
          </p>
          <button className="mcp-step-link" onClick={() => onNavigate('integrations')}>
            Open Connections <ArrowRight size={13} />
          </button>
        </article>

        <article className="mcp-step-card">
          <div className="mcp-step-num">2</div>
          <h3 className="mcp-step-title">Add the command to your client</h3>
          <p className="mcp-step-desc">
            Pick your AI app below and copy the terminal command or config snippet. No API keys or
            shared secrets required — OAuth 2.1 auto-discovers everything.
          </p>
        </article>

        <article className="mcp-step-card">
          <div className="mcp-step-num">3</div>
          <h3 className="mcp-step-title">Sign in & Approve once</h3>
          <p className="mcp-step-desc">
            Your browser opens <code>/oauth/consent</code> showing the requesting app and scopes.
            Click <strong>Approve</strong> and start asking for decisions with cited sources.
          </p>
        </article>
      </section>

      {/* Client Setup Tabs */}
      <section className="mcp-section">
        <div className="mcp-section-head">
          <h2 className="mcp-section-title">
            <Terminal size={17} />
            Setup by Client
          </h2>
        </div>

        <div className="mcp-tabs" role="tablist" aria-label="MCP client guides">
          {clients.map((client) => (
            <button
              key={client.id}
              type="button"
              role="tab"
              aria-selected={activeClient === client.id}
              className={`mcp-tab ${activeClient === client.id ? 'active' : ''}`}
              onClick={() => setActiveClient(client.id)}
            >
              <Code2 size={13} />
              <span>{client.name}</span>
            </button>
          ))}
        </div>

        <div className="mcp-client-body">
          <p className="mcp-client-note">{selected.note}</p>

          {selected.snippets.map((snippet) => (
            <div key={snippet.id} className="mcp-snippet">
              <div className="mcp-snippet-head">
                <span className="mcp-snippet-label">{snippet.label}</span>
                <button
                  type="button"
                  className="btn btn-ghost mcp-copy-btn"
                  onClick={() => void handleCopy(snippet.code, snippet.id)}
                >
                  {copiedId === snippet.id ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedId === snippet.id ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <pre className="mcp-pre">{snippet.code}</pre>
            </div>
          ))}

          <ol className="mcp-guide-list">
            {selected.steps.map((step, idx) => (
              <li key={idx}>{step}</li>
            ))}
          </ol>
        </div>
      </section>

      {/* Available Tools */}
      <section className="mcp-section">
        <div className="mcp-section-head">
          <h2 className="mcp-section-title">
            <Sparkles size={17} />
            Available MCP Tools & Example Prompts
          </h2>
        </div>

        <div className="mcp-tools-grid">
          <div className="mcp-tool-card">
            <div className="mcp-tool-name">find_decision</div>
            <div className="mcp-tool-args">input: {'{ topic: string, repo?: "owner/repo" }'}</div>
            <p className="mcp-tool-desc">
              Runs live Slack search (nothing stored) plus your GitHub repos/PRs and indexed docs
              to explain why a decision was made, with direct citations. Pass optional{' '}
              <code>repo</code> to scope results to one repository.
            </p>
            <button
              type="button"
              className="mcp-prompt-btn"
              onClick={() =>
                void handleCopy(
                  'Use decisions to find why we migrated payment auth from JWT to OAuth2.',
                  'prompt-fd-1',
                  'Prompt copied!',
                )
              }
            >
              <span>&ldquo;Use decisions to find why we migrated payment auth from JWT to OAuth2.&rdquo;</span>
              {copiedId === 'prompt-fd-1' ? <Check size={13} /> : <Copy size={13} />}
            </button>
            <button
              type="button"
              className="mcp-prompt-btn"
              onClick={() =>
                void handleCopy(
                  'Use decisions to summarize my connected GitHub repositories and Slack workspaces.',
                  'prompt-fd-2',
                  'Prompt copied!',
                )
              }
            >
              <span>&ldquo;Use decisions to summarize my connected GitHub repositories and Slack workspaces.&rdquo;</span>
              {copiedId === 'prompt-fd-2' ? <Check size={13} /> : <Copy size={13} />}
            </button>
          </div>

          <div className="mcp-tool-card">
            <div className="mcp-tool-name">explain_why</div>
            <div className="mcp-tool-args">input: {'{ repo: "owner/repo", file: string, line: number }'}</div>
            <p className="mcp-tool-desc">
              Verifies you can access the repository with your own GitHub token, then correlates
              line blame/commits, PRs, Slack threads, and recorded decisions.
            </p>
            <button
              type="button"
              className="mcp-prompt-btn"
              onClick={() =>
                void handleCopy(
                  'Use decisions to explain why line 12 of convex/integrations.ts in owner/repo exists.',
                  'prompt-ew-1',
                  'Prompt copied!',
                )
              }
            >
              <span>&ldquo;Use decisions to explain why line 12 of convex/integrations.ts in owner/repo exists.&rdquo;</span>
              {copiedId === 'prompt-ew-1' ? <Check size={13} /> : <Copy size={13} />}
            </button>
          </div>
        </div>
      </section>

      {/* Verification & Troubleshooting */}
      <section className="mcp-section">
        <div className="mcp-section-head">
          <h2 className="mcp-section-title">
            <BookOpen size={17} />
            Verify & Troubleshoot
          </h2>
        </div>

        <div className="mcp-snippet">
          <div className="mcp-snippet-head">
            <span className="mcp-snippet-label">Verify signed-out 401 protection</span>
            <button
              type="button"
              className="btn btn-ghost mcp-copy-btn"
              onClick={() => void handleCopy(verifyCurl, 'verify-curl')}
            >
              {copiedId === 'verify-curl' ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedId === 'verify-curl' ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
          <pre className="mcp-pre">{verifyCurl}</pre>
        </div>

        <div className="mcp-snippet">
          <div className="mcp-snippet-head">
            <span className="mcp-snippet-label">Test a second account without overwriting your session</span>
            <button
              type="button"
              className="btn btn-ghost mcp-copy-btn"
              onClick={() => void handleCopy(multiUserCmd, 'multi-user')}
            >
              {copiedId === 'multi-user' ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedId === 'multi-user' ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
          <pre className="mcp-pre">{multiUserCmd}</pre>
        </div>

        <div className="mcp-faq-grid">
          <div className="mcp-faq-item">
            <div className="mcp-faq-q">Getting <code>Unauthorized</code> or <code>EOF</code> on connect?</div>
            <p className="mcp-faq-a">
              Some IDEs time out while waiting for browser login. Run{' '}
              <code>npx -y mcp-remote {mcpUrl}</code> once in a terminal, approve in your browser,
              then refresh the server inside your IDE.
            </p>
          </div>
          <div className="mcp-faq-item">
            <div className="mcp-faq-q">Tool says Slack or GitHub is not connected?</div>
            <p className="mcp-faq-a">
              Make sure you linked Slack and GitHub on the <strong>Connections</strong> page using
              the <strong>exact same account</strong> you approved on <code>/oauth/consent</code>,
              then click <strong>Sync Now</strong>.
            </p>
          </div>
          <div className="mcp-faq-item">
            <div className="mcp-faq-q">Can another user see my Slack or private repos?</div>
            <p className="mcp-faq-a">
              No. Each OAuth token resolves to its own user identity, tokens are encrypted per user
              at rest, and inaccessible private repositories return <code>accessible: false</code>.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
};
