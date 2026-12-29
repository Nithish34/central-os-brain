"""
Universal Slack File Access & Extraction Service.

Downloads files shared in Slack (requiring the `files:read` OAuth scope),
extracts readable text/knowledge from every major file category, and indexes
each file as a `Document` + `DocumentChunk` records so the chatbot's Hybrid RAG
can retrieve and reason over them immediately.

Supported categories (with pure-stdlib primary extractors + Gemini multimodal fallback):
- Plain text, Markdown, logs, code, CSV/TSV, JSON, YAML, XML, HTML, Slack snippets/posts
- Microsoft Office Open XML: .docx, .xlsx, .pptx (stdlib zipfile + ElementTree)
- OpenDocument formats: .odt, .ods, .odp (stdlib zipfile + ElementTree)
- EPUB e-books: .epub (stdlib zipfile + HTML stripping)
- RTF documents: .rtf (lightweight control-word stripper)
- PDF documents: .pdf (optional pypdf/PyPDF2/pdfplumber -> Gemini multimodal fallback)
- Images: image/* (SVG as XML text; raster PNG/JPEG/GIF/WebP/etc. -> Gemini Vision)
- Audio: audio/* (MP3, WAV, M4A, OGG, FLAC, AAC -> Gemini multimodal transcription/summary)
- Video: video/* (MP4, MOV, WebM, AVI, MKV -> Gemini multimodal summary/transcript)
- Archives: .zip, .tar, .tar.gz, .tgz (safe recursive extraction with zip-bomb limits)
- Slack Canvas / Quip & external links (Google Drive, Dropbox, OneDrive metadata/preview)
- Any other binary format (metadata + SHA-256 + Slack preview so chatbot knows it exists)
"""

from __future__ import annotations

import base64
import csv
import hashlib
import html
import io
import json
import logging
import mimetypes
import os
import re
import tarfile
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.document import Document, DocumentChunk
from app.services.layer1_data.vector_store import VectorStoreService
from app.services.layer2_intelligence.rag_engine import RAGEngineService

logger = logging.getLogger(__name__)

# Safety / resource limits
MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024        # 25 MB max per Slack file download
MAX_GEMINI_INLINE_BYTES = 18 * 1024 * 1024   # ~18 MB raw (~24 MB base64) for Gemini inlineData
MAX_EXTRACTED_CHARS = 120_000                # Cap persisted text per file
MAX_ARCHIVE_ENTRIES = 30                     # Max files inspected inside a ZIP/TAR
MAX_ARCHIVE_TOTAL_BYTES = 20 * 1024 * 1024   # 20 MB uncompressed cap inside archives
MAX_ARCHIVE_DEPTH = 2                        # Prevent recursive zip bombs

TRUSTED_SLACK_HOST_SUFFIXES = (
    "slack.com",
    "slack-files.com",
    "slack-edge.com",
    "slack-msgs.com",
)

TEXT_EXTENSIONS = {
    ".txt", ".md", ".markdown", ".rst", ".log", ".csv", ".tsv", ".json", ".jsonl",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env", ".xml", ".html",
    ".htm", ".xhtml", ".svg", ".css", ".scss", ".less", ".js", ".jsx", ".ts",
    ".tsx", ".mjs", ".cjs", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".scala",
    ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".php", ".pl", ".sh", ".bash",
    ".zsh", ".fish", ".ps1", ".bat", ".sql", ".graphql", ".gql", ".proto",
    ".tf", ".hcl", ".dockerfile", ".makefile", ".gitignore", ".editorconfig",
    ".diff", ".patch", ".tex", ".bib", ".properties", ".gradle", ".r", ".swift",
    ".m", ".mm", ".lua", ".ex", ".exs", ".erl", ".clj", ".hs", ".ml", ".vim",
}

GEMINI_MEDIA_MIMES_PREFIXES = ("image/", "audio/", "video/")


class _HTMLTextExtractor(HTMLParser):
    """Lightweight stdlib HTML-to-text converter."""

    _SKIP_TAGS = {"script", "style", "noscript", "head"}

    def __init__(self) -> None:
        super().__init__()
        self._skip_depth = 0
        self._parts: List[str] = []

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        if t in self._SKIP_TAGS:
            self._skip_depth += 1
        elif t in {"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article"}:
            self._parts.append("\n")
        elif t in {"td", "th"}:
            self._parts.append(" | ")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in self._SKIP_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
        elif t in {"p", "div", "tr", "table", "ul", "ol"}:
            self._parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0:
            self._parts.append(data)

    def get_text(self) -> str:
        raw = "".join(self._parts)
        raw = html.unescape(raw)
        lines = [re.sub(r"[ \t]+", " ", line).strip() for line in raw.splitlines()]
        return "\n".join(line for line in lines if line)


def _strip_html(raw_html: str) -> str:
    parser = _HTMLTextExtractor()
    try:
        parser.feed(raw_html)
        parser.close()
        return parser.get_text()
    except Exception:
        return re.sub(r"<[^>]+>", " ", raw_html).strip()


def _decode_bytes(data: bytes) -> str:
    """Best-effort decoding for text files across UTF-8, UTF-16, and legacy encodings."""
    if not data:
        return ""
    for enc in ("utf-8-sig", "utf-8", "utf-16", "utf-16-le", "utf-16-be"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    try:
        import chardet  # type: ignore

        detected = chardet.detect(data[:65536])
        enc = detected.get("encoding")
        if enc:
            return data.decode(enc, errors="replace")
    except Exception:
        pass
    return data.decode("latin-1", errors="replace")


def _is_trusted_slack_url(url: str) -> bool:
    """Ensure we only send the Slack Bearer token to trusted Slack hosts."""
    if not url:
        return False
    try:
        parsed = urlparse(url)
    except Exception:
        return False
    if parsed.scheme not in ("https", "http"):
        return False
    host = (parsed.hostname or "").lower()
    return any(host == suffix or host.endswith("." + suffix) for suffix in TRUSTED_SLACK_HOST_SUFFIXES)


def _truncate(text: str, limit: int = MAX_EXTRACTED_CHARS) -> str:
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + f"\n\n[... truncated to {limit:,} characters ...]"


def _safe_doc_id(organization_id: str, slack_file_id: str) -> str:
    """Create a deterministic Document primary key <= 64 chars."""
    raw = f"{organization_id}:{slack_file_id}"
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return f"doc-slk-{digest}"


def _xml_local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _extract_docx(data: bytes) -> str:
    """Extract paragraphs and tables from a .docx OOXML archive using stdlib."""
    lines: List[str] = []
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        xml_names = [
            n for n in zf.namelist()
            if n == "word/document.xml"
            or re.match(r"word/(header|footer)\d*\.xml$", n)
        ]
        # Process document.xml first, then headers/footers
        xml_names.sort(key=lambda n: (0 if n == "word/document.xml" else 1, n))
        for name in xml_names:
            try:
                root = ET.fromstring(zf.read(name))
            except Exception:
                continue
            for elem in root.iter():
                local = _xml_local_name(elem.tag)
                if local == "p":
                    texts = [
                        t.text for t in elem.iter()
                        if _xml_local_name(t.tag) == "t" and t.text
                    ]
                    if texts:
                        lines.append("".join(texts).strip())
                elif local == "tr":
                    row_cells: List[str] = []
                    for tc in elem:
                        if _xml_local_name(tc.tag) == "tc":
                            cell_text = "".join(
                                t.text for t in tc.iter()
                                if _xml_local_name(t.tag) == "t" and t.text
                            ).strip()
                            row_cells.append(cell_text)
                    if any(row_cells):
                        lines.append(" | ".join(row_cells))
    return "\n".join(line for line in lines if line)


def _extract_pptx(data: bytes) -> str:
    """Extract text slide-by-slide from a .pptx OOXML archive using stdlib."""
    sections: List[str] = []
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        slide_names = [
            n for n in zf.namelist()
            if re.match(r"ppt/slides/slide\d+\.xml$", n)
        ]
        slide_names.sort(key=lambda n: int(re.findall(r"\d+", n)[-1]))
        for idx, name in enumerate(slide_names, start=1):
            try:
                root = ET.fromstring(zf.read(name))
            except Exception:
                continue
            texts: List[str] = []
            for elem in root.iter():
                if _xml_local_name(elem.tag) == "p":
                    p_text = "".join(
                        t.text for t in elem.iter()
                        if _xml_local_name(t.tag) == "t" and t.text
                    ).strip()
                    if p_text:
                        texts.append(p_text)
            if texts:
                sections.append(f"[Slide {idx}]\n" + "\n".join(texts))
        # Also include slide notes if available
        notes_names = sorted(
            n for n in zf.namelist()
            if re.match(r"ppt/notesSlides/notesSlide\d+\.xml$", n)
        )
        for name in notes_names:
            try:
                root = ET.fromstring(zf.read(name))
            except Exception:
                continue
            texts = [
                t.text.strip() for t in root.iter()
                if _xml_local_name(t.tag) == "t" and t.text and t.text.strip()
            ]
            if texts:
                slide_num = re.findall(r"\d+", name)[-1]
                sections.append(f"[Slide {slide_num} Notes]\n" + " ".join(texts))
    return "\n\n".join(sections)


def _extract_xlsx(data: bytes) -> str:
    """Extract sheet names and cell values from a .xlsx OOXML archive using stdlib."""
    sections: List[str] = []
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = set(zf.namelist())
        shared_strings: List[str] = []
        if "xl/sharedStrings.xml" in names:
            try:
                ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
                for si in ss_root:
                    if _xml_local_name(si.tag) == "si":
                        val = "".join(
                            t.text for t in si.iter()
                            if _xml_local_name(t.tag) == "t" and t.text
                        )
                        shared_strings.append(val)
            except Exception:
                pass

        sheet_titles: List[str] = []
        if "xl/workbook.xml" in names:
            try:
                wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
                for elem in wb_root.iter():
                    if _xml_local_name(elem.tag) == "sheet":
                        sheet_titles.append(elem.attrib.get("name", "Sheet"))
            except Exception:
                pass

        sheet_paths = sorted(
            (n for n in names if re.match(r"xl/worksheets/sheet\d+\.xml$", n)),
            key=lambda n: int(re.findall(r"\d+", n)[-1]),
        )
        for idx, sp in enumerate(sheet_paths):
            title = sheet_titles[idx] if idx < len(sheet_titles) else f"Sheet {idx + 1}"
            rows_out: List[str] = []
            try:
                root = ET.fromstring(zf.read(sp))
            except Exception:
                continue
            for row in root.iter():
                if _xml_local_name(row.tag) != "row":
                    continue
                row_vals: List[str] = []
                for c in row:
                    if _xml_local_name(c.tag) != "c":
                        continue
                    c_type = c.attrib.get("t", "")
                    val = ""
                    for child in c:
                        cl = _xml_local_name(child.tag)
                        if cl == "v" and child.text is not None:
                            if c_type == "s":
                                try:
                                    val = shared_strings[int(child.text)]
                                except (ValueError, IndexError):
                                    val = child.text
                            else:
                                val = child.text
                        elif cl == "is":
                            val = "".join(
                                t.text for t in child.iter()
                                if _xml_local_name(t.tag) == "t" and t.text
                            )
                    row_vals.append(val.strip())
                if any(row_vals):
                    rows_out.append(" | ".join(row_vals))
                if len(rows_out) >= 500:
                    rows_out.append("[... additional rows omitted ...]")
                    break
            if rows_out:
                sections.append(f"[Sheet: {title}]\n" + "\n".join(rows_out))
    return "\n\n".join(sections)


def _extract_odf(data: bytes) -> str:
    """Extract text from OpenDocument files (.odt, .ods, .odp) via content.xml."""
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        if "content.xml" not in zf.namelist():
            return ""
        root = ET.fromstring(zf.read("content.xml"))
    parts: List[str] = []
    for elem in root.iter():
        local = _xml_local_name(elem.tag)
        if local in {"p", "h"}:
            txt = "".join(elem.itertext()).strip()
            if txt:
                parts.append(txt)
    return "\n".join(parts)


def _extract_epub(data: bytes) -> str:
    """Extract readable text from an EPUB archive."""
    chapters: List[str] = []
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        html_files = sorted(
            n for n in zf.namelist()
            if n.lower().endswith((".xhtml", ".html", ".htm"))
        )
        for name in html_files[:40]:
            try:
                text = _strip_html(_decode_bytes(zf.read(name)))
                if text:
                    chapters.append(text)
            except Exception:
                continue
    return "\n\n".join(chapters)


def _extract_rtf(data: bytes) -> str:
    """Lightweight RTF control-word stripper."""
    text = _decode_bytes(data)
    text = re.sub(r"\\par[d]?\b", "\n", text)
    text = re.sub(r"\\tab\b", "\t", text)
    text = re.sub(r"\\'([0-9a-fA-F]{2})", lambda m: chr(int(m.group(1), 16)), text)
    text = re.sub(r"\\[a-zA-Z]+-?\d* ?", "", text)
    text = text.replace("{", "").replace("}", "")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return "\n".join(lines)


def _extract_csv(data: bytes, delimiter: str = ",") -> str:
    """Format CSV/TSV rows cleanly as readable text."""
    raw = _decode_bytes(data)
    reader = csv.reader(io.StringIO(raw), delimiter=delimiter)
    lines: List[str] = []
    for idx, row in enumerate(reader):
        if any(cell.strip() for cell in row):
            lines.append(" | ".join(cell.strip() for cell in row))
        if idx >= 500:
            lines.append("[... additional rows omitted ...]")
            break
    return "\n".join(lines)


def _extract_pdf_local(data: bytes) -> str:
    """Try optional local PDF libraries if installed."""
    # 1. pypdf
    try:
        from pypdf import PdfReader  # type: ignore

        reader = PdfReader(io.BytesIO(data))
        pages = [page.extract_text() or "" for page in reader.pages]
        return "\n\n".join(p.strip() for p in pages if p.strip())
    except ImportError:
        pass
    except Exception as exc:
        logger.debug("pypdf extraction failed: %s", exc)

    # 2. PyPDF2
    try:
        from PyPDF2 import PdfReader  # type: ignore

        reader = PdfReader(io.BytesIO(data))
        pages = [page.extract_text() or "" for page in reader.pages]
        return "\n\n".join(p.strip() for p in pages if p.strip())
    except ImportError:
        pass
    except Exception as exc:
        logger.debug("PyPDF2 extraction failed: %s", exc)

    # 3. pdfplumber
    try:
        import pdfplumber  # type: ignore

        with pdfplumber.open(io.BytesIO(data)) as pdf:
            pages = [page.extract_text() or "" for page in pdf.pages]
            return "\n\n".join(p.strip() for p in pages if p.strip())
    except ImportError:
        pass
    except Exception as exc:
        logger.debug("pdfplumber extraction failed: %s", exc)

    return ""


def _extract_with_gemini_multimodal(
    data: bytes,
    filename: str,
    mimetype: str,
) -> Optional[str]:
    """
    Use Gemini's native multimodal API to read PDFs (including scanned PDFs),
    images (OCR + visual description), audio (transcript + summary), and video.
    """
    api_key = settings.GEMINI_API_KEY
    if not api_key:
        return None
    if len(data) > MAX_GEMINI_INLINE_BYTES:
        logger.warning(
            "Skipping Gemini inline extraction for %s (%d bytes > %d cap)",
            filename,
            len(data),
            MAX_GEMINI_INLINE_BYTES,
        )
        return None

    encoded = base64.b64encode(data).decode("ascii")
    if mimetype.startswith("image/"):
        prompt = (
            f"Analyze this image shared in Slack ('{filename}'). "
            "Transcribe ALL visible text verbatim (OCR), describe charts/tables/diagrams with exact values, "
            "and briefly summarize what the image shows."
        )
    elif mimetype.startswith("audio/"):
        prompt = (
            f"Transcribe this audio file shared in Slack ('{filename}') and provide a concise summary "
            "of key decisions, action items, and topics discussed."
        )
    elif mimetype.startswith("video/"):
        prompt = (
            f"Analyze this video shared in Slack ('{filename}'). "
            "Summarize the visual content, transcribe key spoken points, and list any visible text or decisions."
        )
    elif mimetype == "application/pdf":
        prompt = (
            f"Extract all text, tables, headings, and key facts from this PDF document ('{filename}'). "
            "Preserve structure faithfully so it can be searched and cited accurately."
        )
    else:
        prompt = (
            f"Extract any readable text, structured data, and a clear summary from this file "
            f"('{filename}', mime: {mimetype})."
        )

    models_to_try = [
        "gemini-2.5-flash",
        "gemini-2.0-flash",
        "gemini-3.1-flash-lite-preview",
    ]
    payload = {
        "contents": [
            {
                "parts": [
                    {"text": prompt},
                    {
                        "inline_data": {
                            "mime_type": mimetype,
                            "data": encoded,
                        }
                    },
                ]
            }
        ],
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 4096},
    }

    for model in models_to_try:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
        try:
            with httpx.Client(timeout=60.0) as client:
                resp = client.post(url, json=payload)
                if resp.status_code == 200:
                    body = resp.json()
                    candidates = body.get("candidates") or []
                    if candidates:
                        parts = candidates[0].get("content", {}).get("parts", [])
                        text = "\n".join(p.get("text", "") for p in parts if p.get("text")).strip()
                        if text:
                            return text
                else:
                    logger.debug(
                        "Gemini multimodal %s returned HTTP %s for %s",
                        model,
                        resp.status_code,
                        filename,
                    )
        except Exception as exc:
            logger.debug("Gemini multimodal %s error for %s: %s", model, filename, exc)

    return None


def _extract_zip_archive(data: bytes, depth: int = 0) -> str:
    """Safely inspect and extract text from readable entries in a ZIP archive."""
    if depth >= MAX_ARCHIVE_DEPTH:
        return "[Nested archive depth limit reached]"
    sections: List[str] = []
    total_read = 0
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        infos = [i for i in zf.infolist() if not i.is_dir()]
        listing = ", ".join(i.filename for i in infos[:MAX_ARCHIVE_ENTRIES])
        if len(infos) > MAX_ARCHIVE_ENTRIES:
            listing += f" ... (+{len(infos) - MAX_ARCHIVE_ENTRIES} more)"
        sections.append(f"[ZIP Archive Contents ({len(infos)} files): {listing}]")

        for info in infos[:MAX_ARCHIVE_ENTRIES]:
            if ".." in info.filename or info.filename.startswith("/"):
                continue
            if info.file_size > MAX_DOWNLOAD_BYTES:
                sections.append(f"--- {info.filename} (skipped: {info.file_size:,} bytes) ---")
                continue
            if total_read + info.file_size > MAX_ARCHIVE_TOTAL_BYTES:
                sections.append("[... archive extraction byte cap reached ...]")
                break
            try:
                entry_bytes = zf.read(info)
                total_read += len(entry_bytes)
                entry_mime = mimetypes.guess_type(info.filename)[0] or "application/octet-stream"
                entry_text, _ = SlackFileProcessor.extract_content(
                    entry_bytes,
                    filename=os.path.basename(info.filename),
                    mimetype=entry_mime,
                    filetype="",
                    allow_gemini=False,
                    _archive_depth=depth + 1,
                )
                if entry_text:
                    sections.append(f"--- {info.filename} ---\n{entry_text[:8000]}")
            except Exception as exc:
                sections.append(f"--- {info.filename} (error reading: {exc}) ---")
    return "\n\n".join(sections)


def _extract_tar_archive(data: bytes, depth: int = 0) -> str:
    """Safely inspect and extract text from readable entries in a TAR / TAR.GZ archive."""
    if depth >= MAX_ARCHIVE_DEPTH:
        return "[Nested archive depth limit reached]"
    sections: List[str] = []
    total_read = 0
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tf:
        members = [m for m in tf.getmembers() if m.isfile()]
        listing = ", ".join(m.name for m in members[:MAX_ARCHIVE_ENTRIES])
        if len(members) > MAX_ARCHIVE_ENTRIES:
            listing += f" ... (+{len(members) - MAX_ARCHIVE_ENTRIES} more)"
        sections.append(f"[TAR Archive Contents ({len(members)} files): {listing}]")

        for member in members[:MAX_ARCHIVE_ENTRIES]:
            if ".." in member.name or member.name.startswith("/"):
                continue
            if member.size > MAX_DOWNLOAD_BYTES:
                continue
            if total_read + member.size > MAX_ARCHIVE_TOTAL_BYTES:
                sections.append("[... archive extraction byte cap reached ...]")
                break
            extracted = tf.extractfile(member)
            if not extracted:
                continue
            try:
                entry_bytes = extracted.read()
                total_read += len(entry_bytes)
                entry_mime = mimetypes.guess_type(member.name)[0] or "application/octet-stream"
                entry_text, _ = SlackFileProcessor.extract_content(
                    entry_bytes,
                    filename=os.path.basename(member.name),
                    mimetype=entry_mime,
                    filetype="",
                    allow_gemini=False,
                    _archive_depth=depth + 1,
                )
                if entry_text:
                    sections.append(f"--- {member.name} ---\n{entry_text[:8000]}")
            except Exception as exc:
                sections.append(f"--- {member.name} (error reading: {exc}) ---")
    return "\n\n".join(sections)


def _index_document_chunks(db: Session, doc: Document) -> int:
    """Replace DocumentChunk records for a Document so Hybrid RAG (JSON + pgvector) sees it."""
    db.query(DocumentChunk).filter(DocumentChunk.document_id == doc.id).delete()
    raw_chunks = RAGEngineService.chunk_text(doc.content)
    for idx, chunk_content in enumerate(raw_chunks):
        emb = RAGEngineService.generate_embedding(f"{doc.title} {chunk_content}")
        chunk = DocumentChunk(
            id=f"chunk-{doc.id}-{idx + 1}"[:64],
            organization_id=doc.organization_id,
            document_id=doc.id,
            chunk_index=idx,
            content=chunk_content,
            embedding_json=json.dumps(emb),
            token_count=len(chunk_content.split()),
        )
        db.add(chunk)
        db.flush()
        try:
            VectorStoreService.upsert_chunk_embedding(db, chunk, emb)
        except Exception as exc:
            logger.debug("pgvector upsert skipped for chunk %s: %s", chunk.id, exc)
    doc.chunk_count = len(raw_chunks)
    return len(raw_chunks)


class SlackFileProcessor:
    """Downloads, extracts, and indexes files shared in Slack."""

    @staticmethod
    def _guess_mime(filename: str, mimetype: str, filetype: str) -> str:
        mt = (mimetype or "").strip().lower()
        if mt and mt != "application/octet-stream":
            return mt
        guessed, _ = mimetypes.guess_type(filename)
        if guessed:
            return guessed.lower()
        ft = (filetype or "").strip().lower()
        ext_map = {
            "pdf": "application/pdf",
            "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "csv": "text/csv",
            "tsv": "text/tab-separated-values",
            "json": "application/json",
            "yaml": "application/x-yaml",
            "yml": "application/x-yaml",
            "markdown": "text/markdown",
            "md": "text/markdown",
            "text": "text/plain",
            "html": "text/html",
            "xml": "application/xml",
            "svg": "image/svg+xml",
            "png": "image/png",
            "jpg": "image/jpeg",
            "jpeg": "image/jpeg",
            "gif": "image/gif",
            "webp": "image/webp",
            "mp3": "audio/mpeg",
            "wav": "audio/wav",
            "m4a": "audio/mp4",
            "mp4": "video/mp4",
            "mov": "video/quicktime",
            "webm": "video/webm",
            "zip": "application/zip",
            "rtf": "application/rtf",
            "epub": "application/epub+zip",
        }
        return ext_map.get(ft, "application/octet-stream")

    @classmethod
    def download_slack_file(
        cls,
        url: str,
        slack_token: str,
        timeout: float = 30.0,
    ) -> Tuple[Optional[bytes], Optional[str]]:
        """
        Download a private Slack file with strict host validation and size caps.
        Returns (bytes, error_reason).
        """
        if not url:
            return None, "missing_url"
        if not _is_trusted_slack_url(url):
            return None, "untrusted_host"

        headers = {"Authorization": f"Bearer {slack_token}"}
        try:
            with httpx.Client(timeout=timeout, follow_redirects=False) as client:
                current_url = url
                resp: Optional[httpx.Response] = None
                for _ in range(5):
                    req_headers = headers if _is_trusted_slack_url(current_url) else {}
                    resp = client.get(current_url, headers=req_headers)
                    if resp.status_code in (301, 302, 303, 307, 308):
                        loc = resp.headers.get("location")
                        if not loc:
                            return None, "invalid_redirect"
                        current_url = loc
                        continue
                    break

                if resp is None:
                    return None, "no_response"
                if resp.status_code in (401, 403):
                    return None, "unauthorized_missing_files_read_scope"
                if resp.status_code >= 400:
                    return None, f"http_{resp.status_code}"

                content_length = resp.headers.get("content-length")
                if content_length:
                    try:
                        if int(content_length) > MAX_DOWNLOAD_BYTES:
                            return None, "file_too_large"
                    except ValueError:
                        pass

                data = resp.content
                if len(data) > MAX_DOWNLOAD_BYTES:
                    return None, "file_too_large"

                # Guard against Slack returning an HTML login/OAuth error page
                ctype = (resp.headers.get("content-type") or "").lower()
                if "text/html" in ctype and not url.lower().endswith((".html", ".htm")):
                    snippet = data[:512].decode("utf-8", errors="ignore").lower()
                    if "slack" in snippet and ("sign in" in snippet or "oauth" in snippet or "login" in snippet):
                        return None, "slack_login_redirect_missing_files_read_scope"

                return data, None
        except Exception as exc:
            logger.warning("Failed to download Slack file from %s: %s", url, exc)
            return None, str(exc)

    @classmethod
    def extract_content(
        cls,
        data: bytes,
        filename: str,
        mimetype: str = "",
        filetype: str = "",
        allow_gemini: bool = True,
        _archive_depth: int = 0,
    ) -> Tuple[str, str]:
        """
        Extract readable text from raw file bytes.
        Returns (extracted_text, extraction_method).
        """
        ext = os.path.splitext(filename or "")[1].lower()
        ft = (filetype or "").strip().lower()
        mt = cls._guess_mime(filename, mimetype, filetype)

        # 1. SVG (text-based vector image)
        if ext == ".svg" or mt == "image/svg+xml":
            raw = _decode_bytes(data)
            return _truncate(raw), "svg-xml"

        # 2. CSV / TSV
        if ext == ".csv" or mt == "text/csv" or ft == "csv":
            return _truncate(_extract_csv(data, ",")), "csv"
        if ext == ".tsv" or mt == "text/tab-separated-values" or ft == "tsv":
            return _truncate(_extract_csv(data, "\t")), "tsv"

        # 3. HTML / XHTML / Slack Canvas HTML
        if ext in {".html", ".htm", ".xhtml"} or mt in {"text/html", "application/xhtml+xml"} or ft in {"html", "quip", "canvas"}:
            return _truncate(_strip_html(_decode_bytes(data))), "html-text"

        # 4. JSON / YAML / XML / plain text / source code / logs
        if (
            ext in TEXT_EXTENSIONS
            or mt.startswith("text/")
            or mt in {
                "application/json",
                "application/ld+json",
                "application/xml",
                "application/javascript",
                "application/x-javascript",
                "application/typescript",
                "application/x-yaml",
                "application/yaml",
                "application/toml",
                "application/sql",
                "application/x-sh",
                "application/x-python-code",
            }
        ):
            raw = _decode_bytes(data)
            if ext == ".json" or mt == "application/json":
                try:
                    raw = json.dumps(json.loads(raw), indent=2, ensure_ascii=False)
                except Exception:
                    pass
            return _truncate(raw), "text"

        # 5. Office Open XML (.docx, .xlsx, .pptx)
        if ext == ".docx" or mt == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" or ft == "docx":
            try:
                return _truncate(_extract_docx(data)), "docx-ooxml"
            except Exception as exc:
                logger.warning("DOCX parse error for %s: %s", filename, exc)

        if ext == ".xlsx" or mt == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" or ft == "xlsx":
            try:
                return _truncate(_extract_xlsx(data)), "xlsx-ooxml"
            except Exception as exc:
                logger.warning("XLSX parse error for %s: %s", filename, exc)

        if ext == ".pptx" or mt == "application/vnd.openxmlformats-officedocument.presentationml.presentation" or ft == "pptx":
            try:
                return _truncate(_extract_pptx(data)), "pptx-ooxml"
            except Exception as exc:
                logger.warning("PPTX parse error for %s: %s", filename, exc)

        # 6. OpenDocument (.odt, .ods, .odp)
        if ext in {".odt", ".ods", ".odp"} or mt.startswith("application/vnd.oasis.opendocument."):
            try:
                return _truncate(_extract_odf(data)), "odf-xml"
            except Exception as exc:
                logger.warning("ODF parse error for %s: %s", filename, exc)

        # 7. EPUB
        if ext == ".epub" or mt == "application/epub+zip":
            try:
                return _truncate(_extract_epub(data)), "epub"
            except Exception as exc:
                logger.warning("EPUB parse error for %s: %s", filename, exc)

        # 8. RTF
        if ext == ".rtf" or mt in {"application/rtf", "text/rtf"} or ft == "rtf":
            try:
                return _truncate(_extract_rtf(data)), "rtf"
            except Exception as exc:
                logger.warning("RTF parse error for %s: %s", filename, exc)

        # 9. PDF (local library first, then Gemini multimodal)
        if ext == ".pdf" or mt == "application/pdf" or ft == "pdf":
            local_text = _extract_pdf_local(data)
            if local_text and len(local_text.strip()) >= 20:
                return _truncate(local_text), "pdf-local"
            if allow_gemini:
                gem_text = _extract_with_gemini_multimodal(data, filename, "application/pdf")
                if gem_text:
                    return _truncate(gem_text), "pdf-gemini"
            return local_text, "pdf-metadata-only"

        # 10. Archives (.zip, .tar, .tar.gz, .tgz)
        if ext == ".zip" or mt in {"application/zip", "application/x-zip-compressed"} or ft == "zip":
            try:
                return _truncate(_extract_zip_archive(data, depth=_archive_depth)), "zip-archive"
            except Exception as exc:
                logger.warning("ZIP parse error for %s: %s", filename, exc)

        if ext in {".tar", ".tgz"} or filename.lower().endswith(".tar.gz") or mt in {"application/x-tar", "application/gzip", "application/x-gzip"}:
            try:
                return _truncate(_extract_tar_archive(data, depth=_archive_depth)), "tar-archive"
            except Exception as exc:
                logger.warning("TAR parse error for %s: %s", filename, exc)

        # 11. Images, Audio, Video -> Gemini Multimodal
        if any(mt.startswith(prefix) for prefix in GEMINI_MEDIA_MIMES_PREFIXES):
            if allow_gemini:
                gem_text = _extract_with_gemini_multimodal(data, filename, mt)
                if gem_text:
                    return _truncate(gem_text), f"gemini-{mt.split('/', 1)[0]}"
            return "", f"{mt.split('/', 1)[0]}-metadata-only"

        # 12. Fallback heuristic: if bytes look mostly printable UTF-8 text, decode it
        sample = data[:4096]
        if sample and b"\x00" not in sample:
            decoded = _decode_bytes(data)
            printable = sum(1 for ch in decoded[:2048] if ch.isprintable() or ch in "\r\n\t")
            if printable / max(len(decoded[:2048]), 1) > 0.90:
                return _truncate(decoded), "text-heuristic"

        # 13. Binary fallback (optional Gemini attempt if small enough, otherwise metadata)
        return "", "binary-metadata-only"

    @classmethod
    def process_single_file(
        cls,
        file_obj: Dict[str, Any],
        slack_token: str,
        organization_id: str,
        channel_id: str,
        channel_name: str,
        sender_id: str,
        db: Session,
        allow_gemini: bool = True,
    ) -> Dict[str, Any]:
        """
        Download (when accessible), extract text, and upsert a Slack file into
        `documents` + `document_chunks`. Returns a compact summary dict.
        """
        file_id = str(file_obj.get("id") or "")
        filename = str(file_obj.get("name") or file_obj.get("title") or "slack-file")
        title = str(file_obj.get("title") or filename)
        mimetype = str(file_obj.get("mimetype") or "")
        filetype = str(file_obj.get("filetype") or "")
        size = int(file_obj.get("size") or 0)
        mode = str(file_obj.get("mode") or "")
        permalink = str(file_obj.get("permalink") or file_obj.get("url_private") or "")
        download_url = str(file_obj.get("url_private_download") or file_obj.get("url_private") or "")
        preview = str(file_obj.get("plain_text") or file_obj.get("preview") or file_obj.get("preview_plain_text") or "")

        doc_id = _safe_doc_id(organization_id, file_id or f"{channel_id}:{filename}:{size}")
        existing = db.query(Document).filter(Document.id == doc_id).first()
        if existing:
            return {
                "id": file_id,
                "name": filename,
                "title": title,
                "mimetype": mimetype,
                "filetype": filetype,
                "size": size,
                "document_id": existing.id,
                "status": "already_indexed",
                "extraction_method": "cached",
                "permalink": permalink,
            }

        extracted_text = ""
        extraction_method = "metadata-only"
        download_error: Optional[str] = None
        sha256_hex = ""

        # External files (Google Drive, Dropbox, OneDrive) usually aren't downloadable via Slack token
        if mode == "external":
            extraction_method = "external-link"
            extracted_text = preview.strip()
        elif download_url and slack_token:
            raw_bytes, download_error = cls.download_slack_file(download_url, slack_token)
            if raw_bytes is not None:
                sha256_hex = hashlib.sha256(raw_bytes).hexdigest()[:16]
                size = size or len(raw_bytes)
                extracted_text, extraction_method = cls.extract_content(
                    data=raw_bytes,
                    filename=filename,
                    mimetype=mimetype,
                    filetype=filetype,
                    allow_gemini=allow_gemini,
                )
        elif preview:
            extracted_text = preview.strip()
            extraction_method = "slack-preview"

        if not extracted_text and preview:
            extracted_text = preview.strip()
            extraction_method = f"{extraction_method}+preview"

        header_lines = [
            f"Slack File Shared in #{channel_name} ({channel_id})",
            f"Filename: {filename}",
            f"Title: {title}",
            f"Type: {mimetype or filetype or 'unknown'} ({size:,} bytes)",
            f"Uploaded by: {sender_id}",
            f"Extraction Method: {extraction_method}",
        ]
        if permalink:
            header_lines.append(f"Slack Link: {permalink}")
        if sha256_hex:
            header_lines.append(f"SHA256 (prefix): {sha256_hex}")
        if download_error:
            header_lines.append(f"Download Note: {download_error}")

        body = extracted_text.strip() if extracted_text else (
            "Binary or non-text file shared in Slack. File metadata is indexed above; "
            "no extractable text content was produced."
        )
        full_content = "\n".join(header_lines) + "\n\n---\n\n" + body
        full_content = _truncate(full_content)

        now_iso = datetime.now(timezone.utc).isoformat()
        tags = ["slack", "slack-file", channel_name]
        if filetype:
            tags.append(filetype.lower())
        if mimetype and "/" in mimetype:
            tags.append(mimetype.split("/", 1)[0].lower())

        doc = Document(
            id=doc_id,
            organization_id=organization_id,
            source="Slack",
            type="slack_file",
            title=f"Slack #{channel_name}: {title}"[:255],
            content=full_content,
            author=sender_id,
            owner="Slack User",
            timestamp=now_iso,
            authority_score=0.90,
            freshness_score=1.0,
            status="healthy",
            storage_backend="postgres",
        )
        doc.tags = list(dict.fromkeys(tags))
        db.add(doc)
        db.flush()

        chunks_created = _index_document_chunks(db, doc)
        db.commit()
        db.refresh(doc)

        return {
            "id": file_id,
            "name": filename,
            "title": title,
            "mimetype": mimetype,
            "filetype": filetype,
            "size": size,
            "document_id": doc.id,
            "chunks_created": chunks_created,
            "status": "indexed",
            "extraction_method": extraction_method,
            "download_error": download_error,
            "permalink": permalink,
            "snippet": body[:240],
        }

    @classmethod
    def process_message_files(
        cls,
        files: List[Dict[str, Any]],
        slack_token: str,
        organization_id: str,
        channel_id: str,
        channel_name: str,
        sender_id: str,
        db: Session,
        allow_gemini: bool = True,
    ) -> List[Dict[str, Any]]:
        """Process every file attached to a Slack message."""
        results: List[Dict[str, Any]] = []
        for file_obj in files or []:
            if not isinstance(file_obj, dict):
                continue
            try:
                summary = cls.process_single_file(
                    file_obj=file_obj,
                    slack_token=slack_token,
                    organization_id=organization_id,
                    channel_id=channel_id,
                    channel_name=channel_name,
                    sender_id=sender_id,
                    db=db,
                    allow_gemini=allow_gemini,
                )
                results.append(summary)
            except Exception as exc:
                logger.error("Error processing Slack file %s: %s", file_obj.get("id"), exc, exc_info=True)
                results.append(
                    {
                        "id": str(file_obj.get("id") or ""),
                        "name": str(file_obj.get("name") or "unknown"),
                        "status": "error",
                        "error": str(exc),
                    }
                )
        return results
