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
            domain: `${supabaseUrl}/auth/v1`,
            applicationID: "authenticated",
          },
        ]
      : []),
  ],
};
