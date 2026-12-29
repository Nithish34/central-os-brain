import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim();
const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim();

export const supabase: SupabaseClient | null =
  supabaseUrl && supabaseAnonKey
    ? createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          flowType: 'pkce',
        },
      })
    : null;

export function isSupabaseAuthEnabled(): boolean {
  return supabase !== null;
}

export const OAUTH_RETURN_KEY = 'cb_oauth_return';

/**
 * Only allows same-origin redirects back to `/oauth/consent?...` so login
 * redirects can never be abused as an open redirect.
 */
export function sanitizeConsentReturnPath(candidate: string | null | undefined): string | null {
  if (!candidate) return null;
  const trimmed = candidate.trim();
  if (!trimmed.startsWith('/oauth/consent')) return null;
  try {
    const parsed = new URL(trimmed, window.location.origin);
    if (parsed.origin !== window.location.origin) return null;
    if (parsed.pathname !== '/oauth/consent') return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function consumeOAuthReturnPath(): string | null {
  const fromQuery = sanitizeConsentReturnPath(
    new URLSearchParams(window.location.search).get('next'),
  );
  const fromStorage = sanitizeConsentReturnPath(sessionStorage.getItem(OAUTH_RETURN_KEY));
  sessionStorage.removeItem(OAUTH_RETURN_KEY);
  return fromQuery ?? fromStorage;
}
