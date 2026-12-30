const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/$/, "");

export default {
  providers: [
    {
      domain: process.env.CONVEX_SITE_URL ?? "http://127.0.0.1:3211",
      applicationID: "convex",
    },
    ...(supabaseUrl
      ? [
          {
            type: "customJwt" as const,
            issuer: `${supabaseUrl}/auth/v1`,
            applicationID: "authenticated",
            jwks: `${supabaseUrl}/auth/v1/.well-known/jwks.json`,
            algorithm: "ES256" as const,
          },
        ]
      : []),
  ],
};
