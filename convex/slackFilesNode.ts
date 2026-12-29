"use node";

import { gunzipSync, inflateRawSync } from "node:zlib";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";

const TRUSTED_SLACK_HOST_SUFFIXES = [
  "slack.com",
  "slack-files.com",
  "slack-edge.com",
  "slack-msgs.com",
];

const MAX_SLACK_FILE_BYTES = 20 * 1024 * 1024;
const MAX_GEMINI_INLINE_BYTES = 18 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 40_000;
const MAX_ZIP_ENTRIES = 60;
const MAX_ENTRY_UNCOMPRESSED = 8 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED = 20 * 1024 * 1024;

function isTrustedSlackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return TRUSTED_SLACK_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  } catch {
    return false;
  }
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function stripHtmlSimple(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<\/?(p|div|br|li|tr|h[1-6]|section|article)[^>]*>/gi, "\n")
      .replace(/<\/?(td|th)[^>]*>/gi, " | ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function isTextLikeFile(filename: string, mimetype: string): boolean {
  const mt = mimetype.toLowerCase();
  if (
    mt.startsWith("text/") ||
    mt === "application/json" ||
    mt === "application/ld+json" ||
    mt === "application/xml" ||
    mt === "application/javascript" ||
    mt === "application/x-javascript" ||
    mt === "application/typescript" ||
    mt === "application/x-yaml" ||
    mt === "application/yaml" ||
    mt === "application/toml" ||
    mt === "application/sql" ||
    mt === "image/svg+xml"
  ) {
    return true;
  }
  return /\.(txt|md|markdown|rst|log|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|xml|html?|xhtml|svg|css|scss|less|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|scala|c|cc|cpp|h|hpp|cs|php|pl|sh|bash|zsh|sql|graphql|gql|proto|tf|hcl|diff|patch|properties|gradle|r|swift|lua)$/i.test(
    filename,
  );
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

function readZipEntries(
  buf: Buffer,
  filter?: (name: string) => boolean,
  maxEntries = MAX_ZIP_ENTRIES,
): ZipEntry[] {
  const minPos = Math.max(0, buf.length - 65558);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return [];

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const results: ZipEntry[] = [];
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries && results.length < maxEntries; idx++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || name.includes("..") || name.startsWith("/")) continue;
    if (filter && !filter(name)) continue;
    if (uncompSize > MAX_ENTRY_UNCOMPRESSED) continue;
    if (totalUncompressed + uncompSize > MAX_TOTAL_UNCOMPRESSED) break;
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataStart + compSize);
    try {
      let data: Buffer;
      if (method === 0) {
        data = rawSlice;
      } else if (method === 8) {
        data = inflateRawSync(rawSlice, { maxOutputLength: MAX_ENTRY_UNCOMPRESSED });
      } else {
        continue;
      }
      totalUncompressed += data.length;
      results.push({ name, data });
    } catch {
      // skip corrupt or oversized entry
    }
  }
  return results;
}

function matchTagTexts(xml: string, re: RegExp): string[] {
  const out: string[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    out.push(decodeXmlEntities(m[1]));
  }
  return out;
}

function extractDocxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (n) => n === "word/document.xml" || /^word\/(header|footer)\d*\.xml$/.test(n),
  );
  entries.sort((a, b) =>
    a.name === "word/document.xml" ? -1 : b.name === "word/document.xml" ? 1 : a.name.localeCompare(b.name),
  );

  const lines: string[] = [];
  for (const entry of entries) {
    const xml = entry.data.toString("utf8");
    // Preserve table rows with " | " between cells and keep paragraphs on separate lines
    const normalized = xml
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br[^>]*\/>/g, "\n");

    const rowParts = normalized.split(/<\/w:tr>/);
    for (const part of rowParts) {
      if (part.includes("<w:tc>") || part.includes("<w:tc ")) {
        const cellMatches = part.split(/<\/w:tc>/);
        const cells: string[] = [];
        for (const cell of cellMatches) {
          const texts = matchTagTexts(cell, /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g);
          const cellText = texts.join("").replace(/\s+/g, " ").trim();
          if (cellText) cells.push(cellText);
        }
        if (cells.length > 0) {
          lines.push(cells.join(" | "));
          continue;
        }
      }
      const paragraphs = part.split(/<\/w:p>/);
      for (const p of paragraphs) {
        const texts = matchTagTexts(p, /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g);
        const joined = texts.join("").trim();
        if (joined) lines.push(joined);
      }
    }
  }
  return lines.join("\n");
}

function extractPptxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n) || /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n),
    60,
  );
  const slideNum = (n: string) => Number((n.match(/(\d+)\.xml$/) ?? ["0", "0"])[1]);
  entries.sort((a, b) => {
    const aNote = a.name.includes("notesSlide") ? 1 : 0;
    const bNote = b.name.includes("notesSlide") ? 1 : 0;
    if (aNote !== bNote) return aNote - bNote;
    return slideNum(a.name) - slideNum(b.name);
  });

  const sections: string[] = [];
  for (const entry of entries) {
    const xml = entry.data.toString("utf8");
    const texts = matchTagTexts(xml, /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)
      .map((t) => t.trim())
      .filter(Boolean);
    if (texts.length > 0) {
      const label = entry.name.includes("notesSlide")
        ? `[Slide ${slideNum(entry.name)} Notes]`
        : `[Slide ${slideNum(entry.name)}]`;
      sections.push(`${label}\n${texts.join("\n")}`);
    }
  }
  return sections.join("\n\n");
}

function extractXlsxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (n) => n === "xl/workbook.xml" || n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n),
    30,
  );
  const byName = new Map(entries.map((e) => [e.name, e.data.toString("utf8")]));

  const sharedStrings: string[] = [];
  const ssXml = byName.get("xl/sharedStrings.xml") ?? "";
  if (ssXml) {
    for (const si of ssXml.split(/<\/si>/)) {
      const runs = matchTagTexts(si, /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g);
      if (runs.length > 0) sharedStrings.push(runs.join(""));
    }
  }

  const sheetTitles: string[] = [];
  const wbXml = byName.get("xl/workbook.xml") ?? "";
  if (wbXml) {
    const re = /<sheet[^>]*name="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(wbXml)) !== null) {
      sheetTitles.push(decodeXmlEntities(m[1]));
    }
  }

  const sheetNames = Array.from(byName.keys())
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort(
      (a, b) =>
        Number((a.match(/(\d+)\.xml$/) ?? ["0", "0"])[1]) -
        Number((b.match(/(\d+)\.xml$/) ?? ["0", "0"])[1]),
    );

  const sections: string[] = [];
  for (let i = 0; i < sheetNames.length; i++) {
    const xml = byName.get(sheetNames[i]) ?? "";
    const title = sheetTitles[i] ?? `Sheet ${i + 1}`;
    const rows: string[] = [];
    const rowRe = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null && rows.length < 400) {
      const vals: string[] = [];
      const cellRe = /<c([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1])) !== null) {
        const attrs = cm[1];
        const body = cm[2];
        const isShared = /\bt="s"/.test(attrs);
        const vMatch = body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
        const tMatch = body.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/);
        if (vMatch) {
          if (isShared) {
            const idx = Number(vMatch[1]);
            vals.push((sharedStrings[idx] ?? vMatch[1]).trim());
          } else {
            vals.push(decodeXmlEntities(vMatch[1]).trim());
          }
        } else if (tMatch) {
          vals.push(decodeXmlEntities(tMatch[1]).trim());
        }
      }
      if (vals.some(Boolean)) rows.push(vals.join(" | "));
    }
    if (rows.length > 0) sections.push(`[Sheet: ${title}]\n${rows.join("\n")}`);
  }
  return sections.join("\n\n");
}

function extractOdfText(buf: Buffer): string {
  const entries = readZipEntries(buf, (n) => n === "content.xml", 1);
  if (entries.length === 0) return "";
  return stripHtmlSimple(entries[0].data.toString("utf8"));
}

function extractEpubText(buf: Buffer): string {
  const entries = readZipEntries(buf, (n) => /\.(xhtml|html?)$/i.test(n), 25);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const chapters: string[] = [];
  for (const e of entries) {
    const text = stripHtmlSimple(e.data.toString("utf8"));
    if (text) chapters.push(text);
  }
  return chapters.join("\n\n");
}

function extractRtfText(buf: Buffer): string {
  const raw = buf.toString("utf8");
  return raw
    .replace(/\\par[d]?\b/g, "\n")
    .replace(/\\tab\b/g, "\t")
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, "")
    .replace(/[{}]/g, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

function extractZipArchiveText(buf: Buffer): string {
  const entries = readZipEntries(buf, undefined, 25);
  if (entries.length === 0) return "";
  const sections: string[] = [
    `[ZIP Archive Contents (${entries.length} files): ${entries.map((e) => e.name).join(", ")}]`,
  ];
  for (const e of entries) {
    if (isTextLikeFile(e.name, "")) {
      const text = e.data.toString("utf8").slice(0, 4000).trim();
      if (text) sections.push(`--- ${e.name} ---\n${text}`);
    }
  }
  return sections.join("\n\n");
}

function extractTarText(rawBuf: Buffer, isGzip: boolean): string {
  const tar = isGzip ? gunzipSync(rawBuf, { maxOutputLength: MAX_TOTAL_UNCOMPRESSED }) : rawBuf;
  const names: string[] = [];
  const sections: string[] = [];
  let pos = 0;

  while (pos + 512 <= tar.length && names.length < 30) {
    const header = tar.subarray(pos, pos + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "").trim();
    const sizeOctal = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = parseInt(sizeOctal || "0", 8);
    const typeFlag = String.fromCharCode(header[156]);
    pos += 512;
    const padded = Math.ceil(size / 512) * 512;

    if (name && !name.includes("..") && !name.startsWith("/") && (typeFlag === "0" || typeFlag === "\0")) {
      names.push(name);
      if (size > 0 && size <= 512 * 1024 && isTextLikeFile(name, "")) {
        const text = tar.subarray(pos, pos + size).toString("utf8").slice(0, 4000).trim();
        if (text) sections.push(`--- ${name} ---\n${text}`);
      }
    }
    pos += padded;
  }

  if (names.length === 0) return "";
  return [`[TAR Archive Contents (${names.length} files): ${names.join(", ")}]`, ...sections].join("\n\n");
}

async function extractWithGemini(buf: Buffer, filename: string, mimetype: string): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || buf.length > MAX_GEMINI_INLINE_BYTES) return null;

  const mt = mimetype || "application/octet-stream";
  const prompt = mt.startsWith("image/")
    ? `Analyze this image shared in Slack ('${filename}'). Transcribe ALL visible text verbatim (OCR), describe charts/tables/diagrams with exact values, and briefly summarize what it shows.`
    : mt.startsWith("audio/")
      ? `Transcribe this audio file shared in Slack ('${filename}') and summarize key decisions and action items.`
      : mt.startsWith("video/")
        ? `Summarize this video shared in Slack ('${filename}'), transcribing key spoken points and visible text.`
        : `Extract all readable text, tables, headings, and key facts from this file ('${filename}', mime: ${mt}). Preserve structure faithfully.`;

  const base64Data = buf.toString("base64");
  for (const model of ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-3.1-flash-lite-preview"]) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: mt, data: base64Data } },
                ],
              },
            ],
            generationConfig: { temperature: 0.1, maxOutputTokens: 4096 },
          }),
        },
      );
      if (resp.ok) {
        const body = (await resp.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = (body.candidates?.[0]?.content?.parts ?? [])
          .map((p) => (typeof p.text === "string" ? p.text : ""))
          .join("\n")
          .trim();
        if (text) return text;
      }
    } catch {
      // try next model
    }
  }
  return null;
}

export const downloadAndExtractSlackFile = internalAction({
  args: {
    url: v.string(),
    slackToken: v.string(),
    filename: v.string(),
    mimetype: v.string(),
    filetype: v.string(),
  },
  returns: v.object({
    text: v.string(),
    method: v.string(),
    downloadError: v.union(v.string(), v.null()),
    extractionError: v.union(v.string(), v.null()),
  }),
  handler: async (_ctx, args) => {
    if (!args.url) {
      return { text: "", method: "metadata-only", downloadError: "missing_url", extractionError: null };
    }
    if (!isTrustedSlackUrl(args.url)) {
      return { text: "", method: "metadata-only", downloadError: "untrusted_host", extractionError: null };
    }

    let currentUrl = args.url;
    let buf: Buffer | null = null;
    for (let hop = 0; hop < 5; hop++) {
      const headers: Record<string, string> = isTrustedSlackUrl(currentUrl)
        ? { Authorization: `Bearer ${args.slackToken}` }
        : {};
      const resp = await fetch(currentUrl, { headers, redirect: "manual" });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get("location");
        if (!loc) {
          return { text: "", method: "metadata-only", downloadError: "invalid_redirect", extractionError: null };
        }
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (resp.status === 401 || resp.status === 403) {
        return {
          text: "",
          method: "metadata-only",
          downloadError: "unauthorized_missing_files_read_scope",
          extractionError: null,
        };
      }
      if (!resp.ok) {
        return { text: "", method: "metadata-only", downloadError: `http_${resp.status}`, extractionError: null };
      }
      const contentLen = Number(resp.headers.get("content-length") ?? "0");
      if (contentLen > MAX_SLACK_FILE_BYTES) {
        return { text: "", method: "metadata-only", downloadError: "file_too_large", extractionError: null };
      }
      const raw = Buffer.from(await resp.arrayBuffer());
      if (raw.length > MAX_SLACK_FILE_BYTES) {
        return { text: "", method: "metadata-only", downloadError: "file_too_large", extractionError: null };
      }
      const ctype = (resp.headers.get("content-type") ?? "").toLowerCase();
      if (ctype.includes("text/html") && !/\.(html?|xhtml)$/i.test(args.filename)) {
        const head = raw.subarray(0, 512).toString("utf8").toLowerCase();
        if (head.includes("slack") && (head.includes("sign in") || head.includes("oauth") || head.includes("login"))) {
          return {
            text: "",
            method: "metadata-only",
            downloadError: "slack_login_redirect_missing_files_read_scope",
            extractionError: null,
          };
        }
      }
      buf = raw;
      break;
    }

    if (!buf) {
      return { text: "", method: "metadata-only", downloadError: "too_many_redirects", extractionError: null };
    }

    const mt = (args.mimetype || "").toLowerCase();
    const ft = (args.filetype || "").toLowerCase();
    const lower = args.filename.toLowerCase();

    try {
      // 1. Plain text / code / structured text / HTML / SVG
      if (isTextLikeFile(args.filename, mt)) {
        let raw = buf.toString("utf8");
        if (mt.includes("html") || /\.(html?|xhtml)$/i.test(lower) || ft === "quip" || ft === "canvas") {
          raw = stripHtmlSimple(raw);
          return {
            text: raw.slice(0, MAX_EXTRACTED_CHARS),
            method: "html-text",
            downloadError: null,
            extractionError: null,
          };
        }
        return {
          text: raw.slice(0, MAX_EXTRACTED_CHARS),
          method: "text",
          downloadError: null,
          extractionError: null,
        };
      }

      // 2. Office Open XML (.docx, .xlsx, .pptx)
      if (lower.endsWith(".docx") || ft === "docx" || mt.includes("wordprocessingml.document")) {
        const text = extractDocxText(buf);
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "docx-ooxml",
            downloadError: null,
            extractionError: null,
          };
        }
      }
      if (lower.endsWith(".xlsx") || ft === "xlsx" || mt.includes("spreadsheetml.sheet")) {
        const text = extractXlsxText(buf);
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "xlsx-ooxml",
            downloadError: null,
            extractionError: null,
          };
        }
      }
      if (lower.endsWith(".pptx") || ft === "pptx" || mt.includes("presentationml.presentation")) {
        const text = extractPptxText(buf);
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "pptx-ooxml",
            downloadError: null,
            extractionError: null,
          };
        }
      }

      // 3. OpenDocument (.odt, .ods, .odp)
      if (/\.(odt|ods|odp)$/i.test(lower) || mt.startsWith("application/vnd.oasis.opendocument.")) {
        const text = extractOdfText(buf);
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "odf-xml",
            downloadError: null,
            extractionError: null,
          };
        }
      }

      // 4. EPUB
      if (lower.endsWith(".epub") || mt === "application/epub+zip") {
        const text = extractEpubText(buf);
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "epub",
            downloadError: null,
            extractionError: null,
          };
        }
      }

      // 5. RTF
      if (lower.endsWith(".rtf") || ft === "rtf" || mt === "application/rtf" || mt === "text/rtf") {
        const text = extractRtfText(buf);
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "rtf",
            downloadError: null,
            extractionError: null,
          };
        }
      }

      // 6. Archives (.zip, .tar, .tar.gz, .tgz)
      if (lower.endsWith(".zip") || ft === "zip" || mt === "application/zip" || mt === "application/x-zip-compressed") {
        const text = extractZipArchiveText(buf);
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "zip-archive",
            downloadError: null,
            extractionError: null,
          };
        }
      }
      if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".tar")) {
        const text = extractTarText(buf, lower.endsWith(".gz") || lower.endsWith(".tgz"));
        if (text.trim()) {
          return {
            text: text.slice(0, MAX_EXTRACTED_CHARS),
            method: "tar-archive",
            downloadError: null,
            extractionError: null,
          };
        }
      }

      // 7. PDF, Images, Audio, Video -> Gemini Multimodal
      const geminiMime = mt || (ft === "pdf" ? "application/pdf" : "application/octet-stream");
      if (
        geminiMime === "application/pdf" ||
        geminiMime.startsWith("image/") ||
        geminiMime.startsWith("audio/") ||
        geminiMime.startsWith("video/")
      ) {
        const extracted = await extractWithGemini(buf, args.filename, geminiMime);
        if (extracted) {
          return {
            text: extracted.slice(0, MAX_EXTRACTED_CHARS),
            method: `gemini-${geminiMime.split("/")[0]}`,
            downloadError: null,
            extractionError: null,
          };
        }
      }

      return { text: "", method: "metadata-only", downloadError: null, extractionError: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[slackFilesNode] Extraction error for ${args.filename}:`, msg);
      return { text: "", method: "metadata-only", downloadError: null, extractionError: msg };
    }
  },
});
