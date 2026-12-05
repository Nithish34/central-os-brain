import posthog from 'posthog-js';

let initialized = false;

export function initPostHog(): void {
  if (initialized) return;
  const key = import.meta.env.VITE_POSTHOG_KEY as string | undefined;
  const host = (import.meta.env.VITE_POSTHOG_HOST as string | undefined) || 'https://us.i.posthog.com';
  if (!key) return;

  posthog.init(key, {
    api_host: host,
    capture_pageview: true,
    capture_pageleave: true,
    person_profiles: 'identified_only',
  });
  initialized = true;
}

export function trackEvent(eventName: string, properties?: Record<string, unknown>): void {
  if (!initialized) return;
  posthog.capture(eventName, properties);
}

export function identifyUser(user: { id: string; email?: string; full_name?: string; organization_id?: string; role?: string }): void {
  if (!initialized || !user?.id) return;
  posthog.identify(user.id, {
    email: user.email,
    name: user.full_name,
    organization_id: user.organization_id,
    role: user.role,
  });
}

export function resetAnalytics(): void {
  if (!initialized) return;
  posthog.reset();
}
