import React from 'react';
import ReactDOM from 'react-dom/client';
import { ConvexReactClient } from 'convex/react';
import { ConvexBetterAuthProvider } from '@convex-dev/better-auth/react';
import './styles/index.css';
import App from './App';
import { initPostHog } from './lib/posthog';
import { authClient } from './lib/authClient';

initPostHog();

const convexUrl = import.meta.env.VITE_CONVEX_URL as string | undefined;
const convexClient = convexUrl ? new ConvexReactClient(convexUrl) : null;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {convexClient ? (
      <ConvexBetterAuthProvider client={convexClient} authClient={authClient}>
        <App />
      </ConvexBetterAuthProvider>
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
