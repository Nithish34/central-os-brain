import { createAuthClient } from 'better-auth/react';
import { organizationClient } from 'better-auth/client/plugins';
import { convexClient, crossDomainClient } from '@convex-dev/better-auth/client/plugins';

const baseURL = (import.meta.env.VITE_CONVEX_SITE_URL as string | undefined) || window.location.origin;

export const authClient = createAuthClient({
  baseURL,
  plugins: [organizationClient(), crossDomainClient(), convexClient()],
});
