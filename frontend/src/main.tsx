import React, { useCallback, useEffect, useMemo, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { ConvexProviderWithAuth } from 'convex/react';
import { ConvexBetterAuthProvider } from '@convex-dev/better-auth/react';
import type { Session } from '@supabase/supabase-js';
import './styles/index.css';
import App from './App';
import { initPostHog } from './lib/posthog';
import { authClient } from './lib/authClient';
import { convexClient } from './lib/convexClient';
import { isSupabaseAuthEnabled, supabase } from './lib/supabaseClient';

initPostHog();

function useSupabaseConvexAuth() {
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  useEffect(() => {
    if (!supabase) {
      setIsLoading(false);
      return;
    }
    let mounted = true;
    supabase.auth.getSession().then(({ data }) => {
      if (!mounted) return;
      setSession(data.session ?? null);
      setIsLoading(false);
    });
    const { data: subscription } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!mounted) return;
      setSession(nextSession ?? null);
      setIsLoading(false);
    });
    return () => {
      mounted = false;
      subscription.subscription.unsubscribe();
    };
  }, []);

  const fetchAccessToken = useCallback(
    async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => {
      if (!supabase) return null;
      if (forceRefreshToken) {
        const { data } = await supabase.auth.refreshSession();
        return data.session?.access_token ?? null;
      }
      const { data } = await supabase.auth.getSession();
      return data.session?.access_token ?? null;
    },
    [],
  );

  return useMemo(
    () => ({
      isLoading,
      isAuthenticated: Boolean(session?.access_token),
      fetchAccessToken,
    }),
    [isLoading, session, fetchAccessToken],
  );
}

const RootApp: React.FC = () => {
  if (!convexClient) {
    return <App />;
  }
  if (isSupabaseAuthEnabled()) {
    return (
      <ConvexProviderWithAuth client={convexClient} useAuth={useSupabaseConvexAuth}>
        <App />
      </ConvexProviderWithAuth>
    );
  }
  return (
    <ConvexBetterAuthProvider client={convexClient} authClient={authClient}>
      <App />
    </ConvexBetterAuthProvider>
  );
};

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootApp />
  </React.StrictMode>,
);
