import { anyApi } from 'convex/server';

// Use Convex anyApi so Cloudflare frontend builds do not require root ../node_modules
// when compiling outside the monorepo root.
export const convexApi = anyApi as any;
