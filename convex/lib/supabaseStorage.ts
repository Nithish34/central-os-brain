import { createClient } from "@supabase/supabase-js";

function getSupabaseAdmin() {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return null;
  return createClient(url, serviceKey, { auth: { persistSession: false } });
}

export async function uploadDocumentArtifact(
  bucket: "documents" | "audit-exports",
  path: string,
  content: string,
  contentType = "text/markdown",
): Promise<string | null> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const { error } = await supabase.storage
    .from(bucket)
    .upload(path, new Blob([content], { type: contentType }), { upsert: true });

  if (error) {
    console.warn(`[SupabaseStorage] Upload to ${bucket}/${path} failed:`, error.message);
    return null;
  }
  return `${bucket}/${path}`;
}

export async function createSignedDownloadUrl(
  bucket: "documents" | "audit-exports",
  path: string,
  expiresInSeconds = 3600,
): Promise<string | null> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(path, expiresInSeconds);

  if (error) return null;
  return data.signedUrl;
}
