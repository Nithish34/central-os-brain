// Step 3 (Supabase OAuth 2.1):
// After setting SUPABASE_URL on your Convex deployment:
//   npx convex env set SUPABASE_URL "https://<PROJECT_REF>.supabase.co"
// uncomment the Supabase provider below so Convex trusts Supabase Auth / OAuth 2.1 JWTs.
// (Convex refuses to run codegen/dev if auth.config.ts reads an unset env var.)
//
// const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/$/, "");

export default {
  providers: [
    {
      domain: process.env.CONVEX_SITE_URL ?? "http://127.0.0.1:3211",
      applicationID: "convex",
    },
    // ...(supabaseUrl
    //   ? [
    //       {
    //         domain: `${supabaseUrl}/auth/v1`,
    //         applicationID: "authenticated",
    //       },
    //     ]
    //   : []),
  ],
};
