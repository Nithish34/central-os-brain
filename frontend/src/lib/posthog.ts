import posthog from 'posthog-js';

let initialized = false;
let warnedMissingKey = false;
let lastIdentifiedUserId: string | null = null;
let lastTrackedView: string | null = null;

export function initPostHog(): void {
  if (initialized) return;
  const key = import.meta.env.VITE_POSTHOG_KEY;
  const host = import.meta.env.VITE_POSTHOG_HOST || 'https://us.i.posthog.com';
  if (!key) {
    if (import.meta.env.DEV && !warnedMissingKey) {
      warnedMissingKey = true;
      console.warn('[PostHog] VITE_POSTHOG_KEY is not set in frontend/.env; analytics disabled.');
    }
    return;
  }

  posthog.init(key, {
    api_host: host.replace(/\/$/, ''),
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

export function trackViewChange(view: string): void {
  if (!initialized || !view || view === lastTrackedView) return;
  lastTrackedView = view;
  posthog.capture('view_changed', { view });
}

export function identifyUser(user: {
  id: string;
  email?: string;
  full_name?: string;
  organization_id?: string;
  role?: string;
}): void {
  if (!initialized || !user?.id || user.id === lastIdentifiedUserId) return;
  lastIdentifiedUserId = user.id;
  posthog.identify(user.id, {
    email: user.email,
    name: user.full_name,
    organization_id: user.organization_id,
    role: user.role,
  });
}

export function resetAnalytics(): void {
  lastIdentifiedUserId = null;
  lastTrackedView = null;
  if (!initialized) return;
  posthog.reset();
}
