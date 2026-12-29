import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";

export interface AuthenticatedUser {
  /** Canonical stable identity key (`identity.tokenIdentifier`). */
  userId: string;
  /** Raw provider subject (e.g. Supabase Auth `sub` UUID). */
  subject: string;
  issuer: string;
  email: string | null;
  name: string | null;
}

type AuthCtx = QueryCtx | MutationCtx | ActionCtx;

export async function getOptionalIdentity(ctx: AuthCtx): Promise<AuthenticatedUser | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return null;
  return {
    userId: identity.tokenIdentifier,
    subject: identity.subject,
    issuer: identity.issuer,
    email: typeof identity.email === "string" ? identity.email : null,
    name: typeof identity.name === "string" ? identity.name : null,
  };
}

export async function requireIdentity(ctx: AuthCtx): Promise<AuthenticatedUser> {
  const user = await getOptionalIdentity(ctx);
  if (!user) {
    throw new Error("Unauthorized: sign in is required.");
  }
  return user;
}
