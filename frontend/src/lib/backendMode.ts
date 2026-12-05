export type BackendMode = 'fastapi' | 'convex';

export function getBackendMode(): BackendMode {
  const explicit = (import.meta.env.VITE_BACKEND_MODE as string | undefined)?.toLowerCase();
  if (explicit === 'convex' && Boolean(import.meta.env.VITE_CONVEX_URL)) {
    return 'convex';
  }
  return 'fastapi';
}

export function isConvexEnabled(): boolean {
  return getBackendMode() === 'convex';
}
