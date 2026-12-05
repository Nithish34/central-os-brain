import React from 'react';
import ReactDOM from 'react-dom/client';
import { ConvexBetterAuthProvider } from '@convex-dev/better-auth/react';
import './styles/index.css';
import App from './App';
import { initPostHog } from './lib/posthog';
import { authClient } from './lib/authClient';
import { convexClient } from './lib/convexClient';

initPostHog();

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
