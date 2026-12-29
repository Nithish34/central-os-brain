import io
import json
import tarfile
import time
import uuid
import zipfile
from unittest.mock import MagicMock, patch

from app.models.document import Document, DocumentChunk
from app.models.event import CompanyEvent
from app.models.slack_connection import SlackConnection
from app.services.slack_file_processor import SlackFileProcessor, _is_trusted_slack_url
from app.services.slack_service import SLACK_SCOPES, SlackMessageReadingService


def _make_docx_bytes(text: str, cell_a: str = "Metric", cell_b: str = "42") -> bytes:
    buf = io.BytesIO()
    xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        "<w:body>"
        f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>"
        f"<w:tbl><w:tr><w:tc><w:p><w:r><w:t>{cell_a}</w:t></w:r></w:p></w:tc>"
        f"<w:tc><w:p><w:r><w:t>{cell_b}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
        "</w:body></w:document>"
    )
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("word/document.xml", xml)
    return buf.getvalue()


def _make_xlsx_bytes() -> bytes:
    buf = io.BytesIO()
    workbook = (
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<sheets><sheet name="Revenue" sheetId="1"/></sheets></workbook>'
    )
    shared = (
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        "<si><t>Quarter</t></si><si><t>ARR</t></si><si><t>Q4</t></si></sst>"
    )
    sheet = (
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
        '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>'
        '<row><c t="s"><v>2</v></c><c><v>1250000</v></c></row>'
        "</sheetData></worksheet>"
    )
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("xl/workbook.xml", workbook)
        zf.writestr("xl/sharedStrings.xml", shared)
        zf.writestr("xl/worksheets/sheet1.xml", sheet)
    return buf.getvalue()


def _make_pptx_bytes(slide_text: str) -> bytes:
    buf = io.BytesIO()
    slide = (
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        f"<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{slide_text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>"
        "</p:sld>"
    )
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("ppt/slides/slide1.xml", slide)
    return buf.getvalue()


def _make_odt_bytes(text: str) -> bytes:
    buf = io.BytesIO()
    xml = (
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
        f"<office:body><office:text><text:p>{text}</text:p></office:text></office:body>"
        "</office:document-content>"
    )
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("content.xml", xml)
    return buf.getvalue()


def test_slack_scopes_include_files_read():
    assert "files:read" in SLACK_SCOPES


def test_trusted_slack_url_validation():
    assert _is_trusted_slack_url("https://files.slack.com/files-pri/T123-F456/download/spec.pdf")
    assert _is_trusted_slack_url("https://slack.com/api/files.info")
    assert not _is_trusted_slack_url("https://evil.example.com/files.slack.com/steal")
    assert not _is_trusted_slack_url("file:///etc/passwd")


def test_extract_text_json_csv_html_svg_rtf():
    txt, method = SlackFileProcessor.extract_content(b"Hello architecture decision", "notes.txt", "text/plain")
    assert "Hello architecture decision" in txt
    assert method == "text"

    js, method = SlackFileProcessor.extract_content(b'{"service":"auth","replicas":3}', "cfg.json", "application/json")
    assert '"service": "auth"' in js
    assert method == "text"

    csv_txt, method = SlackFileProcessor.extract_content(b"name,role\nAlice,CTO\n", "team.csv", "text/csv")
    assert "Alice | CTO" in csv_txt
    assert method == "csv"

    html_txt, method = SlackFileProcessor.extract_content(
        b"<html><head><style>body{}</style></head><body><h1>Plan</h1><p>Migrate DB</p></body></html>",
        "canvas.html",
        "text/html",
    )
    assert "Plan" in html_txt and "Migrate DB" in html_txt
    assert "body{}" not in html_txt
    assert method == "html-text"

    svg_txt, method = SlackFileProcessor.extract_content(b"<svg><text>Diagram A</text></svg>", "arch.svg", "image/svg+xml")
    assert "Diagram A" in svg_txt
    assert method == "svg-xml"

    rtf_txt, method = SlackFileProcessor.extract_content(rb"{\rtf1\ansi Q4 Roadmap\par Ship v2}", "doc.rtf", "application/rtf")
    assert "Q4 Roadmap" in rtf_txt and "Ship v2" in rtf_txt
    assert method == "rtf"


def test_extract_office_and_odf_formats():
    docx_txt, m = SlackFileProcessor.extract_content(
        _make_docx_bytes("Security Policy v3", "SLA", "99.99%"),
        "policy.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    assert "Security Policy v3" in docx_txt
    assert "SLA | 99.99%" in docx_txt
    assert m == "docx-ooxml"

    xlsx_txt, m = SlackFileProcessor.extract_content(
        _make_xlsx_bytes(),
        "metrics.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )
    assert "[Sheet: Revenue]" in xlsx_txt
    assert "Quarter | ARR" in xlsx_txt
    assert "Q4 | 1250000" in xlsx_txt
    assert m == "xlsx-ooxml"

    pptx_txt, m = SlackFileProcessor.extract_content(
        _make_pptx_bytes("2026 Platform Strategy"),
        "deck.pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )
    assert "[Slide 1]" in pptx_txt
    assert "2026 Platform Strategy" in pptx_txt
    assert m == "pptx-ooxml"

    odt_txt, m = SlackFileProcessor.extract_content(
        _make_odt_bytes("Runbook update"),
        "runbook.odt",
        "application/vnd.oasis.opendocument.text",
    )
    assert "Runbook update" in odt_txt
    assert m == "odf-xml"


def test_extract_zip_and_tar_archives():
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w") as zf:
        zf.writestr("readme.md", "# Release Notes\nFixed latency.")
        zf.writestr("../escape.txt", "should be ignored")
    ztxt, m = SlackFileProcessor.extract_content(zbuf.getvalue(), "bundle.zip", "application/zip")
    assert "Fixed latency." in ztxt
    assert "should be ignored" not in ztxt
    assert m == "zip-archive"

    tbuf = io.BytesIO()
    with tarfile.open(fileobj=tbuf, mode="w:gz") as tf:
        payload = b"server=prod\nport=8080\n"
        info = tarfile.TarInfo(name="app.conf")
        info.size = len(payload)
        tf.addfile(info, io.BytesIO(payload))
    ttxt, m = SlackFileProcessor.extract_content(tbuf.getvalue(), "configs.tar.gz", "application/gzip")
    assert "server=prod" in ttxt
    assert m == "tar-archive"


def test_extract_pdf_image_audio_video_with_gemini_fallback():
    with patch(
        "app.services.slack_file_processor._extract_with_gemini_multimodal",
        side_effect=lambda data, fn, mt: f"GEMINI[{mt}]: extracted {fn}",
    ):
        pdf_txt, m = SlackFileProcessor.extract_content(b"%PDF-1.4 fake", "spec.pdf", "application/pdf")
        assert "GEMINI[application/pdf]: extracted spec.pdf" == pdf_txt
        assert m == "pdf-gemini"

        img_txt, m = SlackFileProcessor.extract_content(b"\x89PNG\r\n\x1a\n", "arch.png", "image/png")
        assert "GEMINI[image/png]" in img_txt
        assert m == "gemini-image"

        aud_txt, m = SlackFileProcessor.extract_content(b"ID3", "standup.mp3", "audio/mpeg")
        assert "GEMINI[audio/mpeg]" in aud_txt
        assert m == "gemini-audio"

        vid_txt, m = SlackFileProcessor.extract_content(b"\x00\x00\x00\x18ftypmp42", "demo.mp4", "video/mp4")
        assert "GEMINI[video/mp4]" in vid_txt
        assert m == "gemini-video"


def test_extract_unknown_binary_never_crashes():
    txt, m = SlackFileProcessor.extract_content(b"\x00\xff\xfe\x80\x01\x02", "blob.bin", "application/octet-stream")
    assert txt == ""
    assert m == "binary-metadata-only"


def test_poller_processes_file_share_and_deduplicates(user_a_employee, db):
    run_id = uuid.uuid4().hex[:6]
    ts = f"{time.time():.4f}"
    conn = SlackConnection(
        id=f"sconn-file-{run_id}",
        user_id=user_a_employee.id,
        slack_team_id=f"T_FILE_{run_id}",
        is_active=True,
    )
    conn.set_token("xoxb-file-test-token")
    db.add(conn)
    db.commit()

    file_id = f"F{run_id.upper()}"
    mock_client = MagicMock()
    mock_client.conversations_list.return_value = {
        "ok": True,
        "channels": [{"id": "C_DOCS", "name": "docs"}],
    }
    mock_client.conversations_history.return_value = {
        "ok": True,
        "messages": [
            {
                "type": "message",
                "subtype": "file_share",
                "user": "U_ALICE",
                "text": "",
                "ts": ts,
                "files": [
                    {
                        "id": file_id,
                        "name": "migration_plan.docx",
                        "title": "Database Migration Plan",
                        "mimetype": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                        "filetype": "docx",
                        "size": 1024,
                        "url_private_download": f"https://files.slack.com/files-pri/T1-{file_id}/download/migration_plan.docx",
                        "permalink": f"https://acme.slack.com/files/U_ALICE/{file_id}/migration_plan.docx",
                    },
                    {
                        "id": f"{file_id}_EXT",
                        "name": "Q4 Roadmap",
                        "title": "Q4 Roadmap (Google Doc)",
                        "mimetype": "application/vnd.google-apps.document",
                        "filetype": "gdoc",
                        "mode": "external",
                        "permalink": "https://docs.google.com/document/d/abc123",
                        "preview": "Targets: cut p99 latency by 40%.",
                    },
                ],
            }
        ],
    }

    docx_bytes = _make_docx_bytes("Switch primary DB to Postgres 16 by Q3")

    with patch("app.services.slack_service.WebClient", return_value=mock_client), patch.object(
        SlackFileProcessor, "download_slack_file", return_value=(docx_bytes, None)
    ):
        res = SlackMessageReadingService.poll_connection(conn, db)
        assert res["status"] == "success"
        assert res["messages_processed"] == 1

        docs = db.query(Document).filter(Document.source == "Slack", Document.type == "slack_file").all()
        assert len(docs) >= 2

        docx_doc = next((d for d in docs if "Database Migration Plan" in d.title), None)
        assert docx_doc is not None
        assert "Switch primary DB to Postgres 16 by Q3" in docx_doc.content

        chunks = db.query(DocumentChunk).filter(DocumentChunk.document_id == docx_doc.id).all()
        assert len(chunks) >= 1

        ext_doc = next((d for d in docs if "Q4 Roadmap" in d.title), None)
        assert ext_doc is not None
        assert "cut p99 latency by 40%" in ext_doc.content

        evt = db.query(CompanyEvent).filter(
            CompanyEvent.source == "Slack",
            CompanyEvent.type == "file.shared",
        ).first()
        assert evt is not None
        assert "migration_plan.docx" in evt.content

        # Deduplication: processing the same file again returns already_indexed
        again = SlackFileProcessor.process_single_file(
            file_obj={
                "id": file_id,
                "name": "migration_plan.docx",
                "title": "Database Migration Plan",
            },
            slack_token="xoxb-file-test-token",
            organization_id=user_a_employee.organization_id,
            channel_id="C_DOCS",
            channel_name="docs",
            sender_id="U_ALICE",
            db=db,
        )
        assert again["status"] == "already_indexed"


def test_all_scope_definitions_include_files_read():
    from pathlib import Path
    from app.integrations.connectors.slack import SlackConnector

    root = Path(__file__).resolve().parents[2]
    assert "files:read" in SLACK_SCOPES
    assert "files:read" in SlackConnector.DEFAULT_SCOPES

    svc_text = (root / "fast_api_server/app/integrations/service.py").read_text(encoding="utf-8")
    assert "files:read" in svc_text

    ui_text = (root / "frontend/src/components/views/IntegrationsView.tsx").read_text(encoding="utf-8")
    scopes_block = ui_text.split("const SCOPES", 1)[1].split("};", 1)[0]
    slack_line = next((line for line in scopes_block.splitlines() if line.strip().startswith("slack:")), "")
    assert "files:read" in slack_line


def test_verify_scopes_detects_missing_and_granted(client_a_employee, user_a_employee, db):
    from slack_sdk.errors import SlackApiError

    conn = SlackConnection(
        id=f"sconn-vscope-{uuid.uuid4().hex[:6]}",
        user_id=user_a_employee.id,
        slack_team_id="T_VSCOPE",
        is_active=True,
    )
    conn.set_token("xoxb-vscope-token")
    db.add(conn)
    db.commit()

    # Case 1: token missing files:read
    mock_client_missing = MagicMock()
    auth_resp = MagicMock()
    auth_resp.get.side_effect = lambda k, d=None: {"ok": True, "team_id": "T_VSCOPE", "user_id": "U_BOT"}.get(k, d)
    auth_resp.headers = {"x-oauth-scopes": "channels:history,channels:read,chat:write"}
    mock_client_missing.auth_test.return_value = auth_resp
    err_resp = MagicMock()
    err_resp.get.return_value = "missing_scope"
    mock_client_missing.files_list.side_effect = SlackApiError("missing_scope", err_resp)

    with patch("app.services.slack_service.WebClient", return_value=mock_client_missing):
        res = SlackMessageReadingService.verify_connection_scopes(conn)
        assert res["has_files_read"] is False
        assert res["files_api_ok"] is False
        assert res["files_api_error"] == "missing_scope"
        assert "files:read" in res["missing_scopes"]
        assert res["reauthorize_required"] is True

    # Case 2: token granted files:read via GET /api/slack/verify-scopes
    mock_client_ok = MagicMock()
    auth_ok = MagicMock()
    auth_ok.get.side_effect = lambda k, d=None: {"ok": True, "team_id": "T_VSCOPE", "user_id": "U_BOT"}.get(k, d)
    auth_ok.headers = {"x-oauth-scopes": ",".join(SLACK_SCOPES)}
    mock_client_ok.auth_test.return_value = auth_ok
    mock_client_ok.files_list.return_value = {"ok": True, "files": [{"id": "F1"}], "paging": {"total": 7}}

    with patch("app.services.slack_service.WebClient", return_value=mock_client_ok):
        resp = client_a_employee.get("/api/slack/verify-scopes")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "ok"
        assert data["has_files_read"] is True
        assert data["files_api_ok"] is True
        assert data["files_visible_count"] == 7
        assert data["reauthorize_required"] is False


def test_poller_files_list_catches_older_or_thread_files(user_a_employee, db):
    run_id = uuid.uuid4().hex[:6]
    conn = SlackConnection(
        id=f"sconn-flist-{run_id}",
        user_id=user_a_employee.id,
        slack_team_id=f"T_FLIST_{run_id}",
        is_active=True,
    )
    conn.set_token("xoxb-flist-token")
    db.add(conn)
    db.commit()

    fid = f"FLIST{run_id.upper()}"
    mock_client = MagicMock()
    mock_client.conversations_list.return_value = {"ok": True, "channels": [{"id": "C_OLD", "name": "general"}]}
    # No new messages in channel history (cursor already passed or file was in a thread/DM)
    mock_client.conversations_history.return_value = {"ok": True, "messages": []}
    mock_client.files_list.return_value = {
        "ok": True,
        "files": [
            {
                "id": fid,
                "name": "thread_notes.md",
                "title": "Thread Architecture Notes",
                "mimetype": "text/markdown",
                "filetype": "markdown",
                "user": "U_BOB",
                "channels": ["C_OLD"],
                "url_private_download": f"https://files.slack.com/files-pri/T1-{fid}/download/thread_notes.md",
            }
        ],
    }

    with patch("app.services.slack_service.WebClient", return_value=mock_client), patch.object(
        SlackFileProcessor, "download_slack_file", return_value=(b"# Thread Notes\nUse Redis Streams.", None)
    ), patch("app.services.slack_file_processor.VectorStoreService.upsert_chunk_embedding") as mock_upsert:
        res = SlackMessageReadingService.poll_connection(conn, db)
        assert res["status"] == "success"
        assert res["files_indexed"] == 1
        assert mock_upsert.call_count >= 1

        doc = db.query(Document).filter(Document.source == "Slack", Document.title.contains("Thread Architecture Notes")).first()
        assert doc is not None
        assert "Use Redis Streams." in doc.content
