/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as chat from "../chat.js";
import type * as chatSessions from "../chatSessions.js";
import type * as conflicts from "../conflicts.js";
import type * as crons from "../crons.js";
import type * as dashboard from "../dashboard.js";
import type * as documents from "../documents.js";
import type * as execution from "../execution.js";
import type * as http from "../http.js";
import type * as ingestion from "../ingestion.js";
import type * as integrations from "../integrations.js";
import type * as lib_crypto from "../lib/crypto.js";
import type * as lib_gemini from "../lib/gemini.js";
import type * as lib_identity from "../lib/identity.js";
import type * as lib_posthog from "../lib/posthog.js";
import type * as lib_supabaseStorage from "../lib/supabaseStorage.js";
import type * as rag from "../rag.js";
import type * as retrieval from "../retrieval.js";
import type * as seed from "../seed.js";
import type * as slackFilesNode from "../slackFilesNode.js";
import type * as workflows from "../workflows.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  chat: typeof chat;
  chatSessions: typeof chatSessions;
  conflicts: typeof conflicts;
  crons: typeof crons;
  dashboard: typeof dashboard;
  documents: typeof documents;
  execution: typeof execution;
  http: typeof http;
  ingestion: typeof ingestion;
  integrations: typeof integrations;
  "lib/crypto": typeof lib_crypto;
  "lib/gemini": typeof lib_gemini;
  "lib/identity": typeof lib_identity;
  "lib/posthog": typeof lib_posthog;
  "lib/supabaseStorage": typeof lib_supabaseStorage;
  rag: typeof rag;
  retrieval: typeof retrieval;
  seed: typeof seed;
  slackFilesNode: typeof slackFilesNode;
  workflows: typeof workflows;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  betterAuth: import("@convex-dev/better-auth/_generated/component.js").ComponentApi<"betterAuth">;
};
