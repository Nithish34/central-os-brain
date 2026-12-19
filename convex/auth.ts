import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex, crossDomain } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import authConfig from "./auth.config";

export const authComponent = createClient<DataModel>(components.betterAuth);

const siteUrl = process.env.SITE_URL ?? "http://localhost:5173";

export const createAuth = (
  ctx: GenericCtx<DataModel>,
  { optionsOnly } = { optionsOnly: false },
) => {
  return betterAuth({
    logger: { disabled: optionsOnly },
    baseURL: siteUrl,
    trustedOrigins: [
      "https://central-os-brain.nithishramesh634.workers.dev",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      ...(process.env.SITE_URL ? [process.env.SITE_URL] : []),
    ],
    database: authComponent.adapter(ctx),
    emailAndPassword: { enabled: true },
    socialProviders:
      process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: process.env.GOOGLE_CLIENT_ID,
              clientSecret: process.env.GOOGLE_CLIENT_SECRET,
            },
          }
        : undefined,
    plugins: [
      organization(),
      crossDomain({ siteUrl }),
      convex({ authConfig }),
    ],
  });
};
