import React, { useEffect, useState } from 'react';
import { Shield, CheckCircle2, XCircle, AlertTriangle, RefreshCw, ExternalLink } from 'lucide-react';
import { OAUTH_RETURN_KEY, supabase } from '../../lib/supabaseClient';
import './OAuthConsentPage.css';

interface ConsentDetails {
  authorization_id: string;
  client: {
    name: string;
    uri?: string;
    logo_uri?: string;
  };
  scope: string;
  redirect_uri: string;
}

export const OAuthConsentPage: React.FC = () => {
  const [status, setStatus] = useState<'loading' | 'ready' | 'submitting' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [userEmail, setUserEmail] = useState<string>('');
  const [details, setDetails] = useState<ConsentDetails | null>(null);
  const [decision, setDecision] = useState<'approve' | 'deny' | null>(null);

  const authorizationId = new URLSearchParams(window.location.search).get('authorization_id')?.trim() ?? '';

  useEffect(() => {
    let active = true;

    async function load() {
      if (!supabase) {
        if (active) {
          setStatus('error');
          setErrorMessage(
            'Supabase Auth is not configured on this frontend. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to enable the OAuth 2.1 consent page.',
          );
        }
        return;
      }

      if (!authorizationId) {
        if (active) {
          setStatus('error');
          setErrorMessage('Missing authorization_id query parameter. Restart the sign-in flow from your MCP client.');
        }
        return;
      }

      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) {
        if (active) {
          setStatus('error');
          setErrorMessage(`Could not check your session: ${sessionError.message}`);
        }
        return;
      }

      if (!sessionData.session) {
        const returnTo = `${window.location.pathname}${window.location.search}`;
        sessionStorage.setItem(OAUTH_RETURN_KEY, returnTo);
        window.location.replace(`/?next=${encodeURIComponent(returnTo)}#auth`);
        return;
      }

      if (active) {
        setUserEmail(sessionData.session.user.email ?? sessionData.session.user.id);
      }

      const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
      if (!active) return;

      if (error || !data) {
        setStatus('error');
        setErrorMessage(error?.message ?? 'Authorization request could not be loaded or has expired.');
        return;
      }

      // User already consented to this client/scope set — complete redirect immediately.
      if (!('authorization_id' in data)) {
        window.location.assign(data.redirect_url);
        return;
      }

      setDetails({
        authorization_id: data.authorization_id,
        client: {
          name: data.client.name,
          uri: data.client.uri,
          logo_uri: data.client.logo_uri,
        },
        scope: data.scope,
        redirect_uri: data.redirect_uri,
      });
      setStatus('ready');
    }

    void load();
    return () => {
      active = false;
    };
  }, [authorizationId]);

  const handleDecision = async (action: 'approve' | 'deny') => {
    if (!supabase || !details || status === 'submitting') return;
    setStatus('submitting');
    setDecision(action);
    setErrorMessage('');

    const res =
      action === 'approve'
        ? await supabase.auth.oauth.approveAuthorization(details.authorization_id, {
            skipBrowserRedirect: true,
          })
        : await supabase.auth.oauth.denyAuthorization(details.authorization_id, {
            skipBrowserRedirect: true,
          });

    if (res.error || !res.data?.redirect_url) {
      setStatus('ready');
      setDecision(null);
      setErrorMessage(res.error?.message ?? `Failed to ${action} authorization request.`);
      return;
    }

    window.location.assign(res.data.redirect_url);
  };

  const redirectOrigin = (() => {
    if (!details?.redirect_uri) return '';
    try {
      return new URL(details.redirect_uri).origin;
    } catch {
      return details.redirect_uri;
    }
  })();

  const scopes = details?.scope
    ? details.scope
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return (
    <main className="consent-root">
      <section className="consent-card" aria-live="polite">
        <div className="consent-badge">
          <Shield size={14} />
          <span>OAuth 2.1 Authorization</span>
        </div>

        {status === 'loading' && (
          <>
            <h1 className="consent-title">Checking request…</h1>
            <p className="consent-subtitle">
              Verifying your session and fetching the requesting application details.
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: '#93c5fd' }}>
              <RefreshCw size={16} className="anim-spin" />
              <span style={{ fontSize: 13 }}>Loading authorization details…</span>
            </div>
          </>
        )}

        {status === 'error' && (
          <>
            <h1 className="consent-title">Unable to authorize</h1>
            <div className="consent-error" role="alert">
              <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{errorMessage}</span>
            </div>
            <div className="consent-actions">
              <button
                type="button"
                className="consent-btn consent-btn-deny"
                onClick={() => window.location.assign('/#chat')}
              >
                Back to App
              </button>
            </div>
          </>
        )}

        {(status === 'ready' || status === 'submitting') && details && (
          <>
            <h1 className="consent-title">Authorize access</h1>
            <p className="consent-subtitle">
              An external MCP client is requesting permission to query decisions using your account.
            </p>

            {errorMessage && (
              <div className="consent-error" role="alert">
                <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{errorMessage}</span>
              </div>
            )}

            <div className="consent-client-box">
              <div className="consent-client-row">
                {details.client.logo_uri && (
                  <img
                    src={details.client.logo_uri}
                    alt={`${details.client.name} logo`}
                    className="consent-client-logo"
                  />
                )}
                <div>
                  <div className="consent-client-name">{details.client.name}</div>
                  {details.client.uri && (
                    <a
                      href={details.client.uri}
                      target="_blank"
                      rel="noreferrer"
                      className="consent-client-meta"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#93c5fd' }}
                    >
                      <span>{details.client.uri}</span>
                      <ExternalLink size={11} />
                    </a>
                  )}
                </div>
              </div>
            </div>

            <div className="consent-detail-list">
              <div className="consent-detail-item">
                <span className="consent-detail-label">Signed in as</span>
                <span>{userEmail}</span>
              </div>
              <div className="consent-detail-item">
                <span className="consent-detail-label">Redirect destination</span>
                <code>{redirectOrigin}</code>
              </div>
              <div className="consent-detail-item">
                <span className="consent-detail-label">Requested scopes</span>
                <div className="consent-scopes">
                  {scopes.length > 0 ? (
                    scopes.map((scope) => (
                      <span key={scope} className="consent-scope-pill">
                        {scope}
                      </span>
                    ))
                  ) : (
                    <span className="consent-scope-pill">read:decisions (user-scoped)</span>
                  )}
                </div>
              </div>
            </div>

            <div className="consent-actions">
              <button
                type="button"
                className="consent-btn consent-btn-deny"
                disabled={status === 'submitting'}
                onClick={() => void handleDecision('deny')}
              >
                {status === 'submitting' && decision === 'deny' ? (
                  <RefreshCw size={15} className="anim-spin" />
                ) : (
                  <XCircle size={15} />
                )}
                <span>Deny</span>
              </button>
              <button
                type="button"
                className="consent-btn consent-btn-approve"
                disabled={status === 'submitting'}
                onClick={() => void handleDecision('approve')}
              >
                {status === 'submitting' && decision === 'approve' ? (
                  <RefreshCw size={15} className="anim-spin" />
                ) : (
                  <CheckCircle2 size={15} />
                )}
                <span>Approve</span>
              </button>
            </div>

            <p className="consent-footnote">
              Only approve applications you recognize. This client will only see Slack and GitHub data accessible with your own connected tokens.
            </p>
          </>
        )}
      </section>
    </main>
  );
};
