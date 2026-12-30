#!/usr/bin/env python3
"""
Reusable 3-test ACL security suite for the live `decisions` MCP server.

Tests:
  1. Private repo: User A gets accessible=True, User B gets accessible=False.
  2. Same Slack workspace, private channel: unique phrase appears for User A, NOT User B.
  3. Revoked access check: run with --expect-phrase-in-b after adding User B to the
     channel, then again without that flag after removing User B (confirming live-only
     Slack returns zero stale cached results).

Tokens are read from ~/.mcp-auth and ~/.mcp-auth-user-b (or overridden via env vars)
and passed to curl via stdin (-K -) so no token is ever printed or logged.

Example:
  python3 scripts/test_acl_suite.py \
    --private-repo owner/private-repo \
    --private-file README.md \
    --private-line 1 \
    --slack-phrase "UNIQUE-CANARY-PHRASE"
"""
import argparse
import base64
import glob
import json
import os
import subprocess
import sys

DEFAULT_WORKER_URL = "https://central-os-brain-mcp.nithishramesh634.workers.dev/mcp"


def load_session(label: str, config_dir: str):
    path = os.path.expanduser(os.path.join(config_dir, "mcp-remote-v1", "*_tokens.json"))
    matches = sorted(glob.glob(path))
    if not matches:
        raise RuntimeError(f"Missing tokens for {label} in {config_dir}/mcp-remote-v1/")
    token = json.load(open(matches[0], encoding="utf-8")).get("access_token", "")
    parts = token.split(".")
    if len(parts) != 3:
        raise RuntimeError(f"Invalid JWT format for {label}")
    padded = parts[1] + "=" * ((4 - len(parts[1]) % 4) % 4)
    payload = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
    return {"label": label, "token": token, "sub": payload.get("sub")}


def call_tool(worker_url: str, token: str, tool: str, args: dict, req_id: int = 1):
    cfg = f'header = "Authorization: Bearer {token}"\n'
    body = {
        "jsonrpc": "2.0",
        "id": req_id,
        "method": "tools/call",
        "params": {"name": tool, "arguments": args},
    }
    res = subprocess.run(
        [
            "curl",
            "-sS",
            "-K",
            "-",
            "--max-time",
            "40",
            "-X",
            "POST",
            worker_url,
            "-H",
            "Content-Type: application/json",
            "-H",
            "Accept: application/json, text/event-stream",
            "--data",
            json.dumps(body),
        ],
        input=cfg,
        capture_output=True,
        text=True,
        timeout=45,
    )
    data_line = next(
        (ln[5:].strip() for ln in res.stdout.splitlines() if ln.startswith("data:")),
        "",
    )
    if not data_line:
        raise RuntimeError(f"Unexpected MCP response: {res.stdout[:240]}")
    text = json.loads(data_line)["result"]["content"][0]["text"]
    return json.loads(text) if text.startswith("{") else {"raw": text}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--worker-url", default=DEFAULT_WORKER_URL)
    parser.add_argument("--user-a-dir", default=os.environ.get("MCP_USER_A_DIR", "~/.mcp-auth"))
    parser.add_argument("--user-b-dir", default=os.environ.get("MCP_USER_B_DIR", "~/.mcp-auth-user-b"))
    parser.add_argument("--private-repo", help="Private owner/repo accessible only to User A")
    parser.add_argument("--private-file", default="README.md")
    parser.add_argument("--private-line", type=int, default=1)
    parser.add_argument("--slack-phrase", help="Unique phrase posted in a private Slack channel")
    parser.add_argument(
        "--expect-phrase-in-b",
        action="store_true",
        help="Set during the middle step of revocation test (after adding User B to the channel)",
    )
    args = parser.parse_args()

    a = load_session("User A", args.user_a_dir)
    b = load_session("User B", args.user_b_dir)
    if a["sub"] == b["sub"]:
        print("FAIL: User A and User B have the SAME Supabase sub!")
        sys.exit(2)
    print(f"Distinct identities confirmed: A={a['sub']} | B={b['sub']}")

    failures = 0

    if args.private_repo:
        ra = call_tool(
            args.worker_url,
            a["token"],
            "explain_why",
            {"repo": args.private_repo, "file": args.private_file, "line": args.private_line},
            1,
        )
        rb = call_tool(
            args.worker_url,
            b["token"],
            "explain_why",
            {"repo": args.private_repo, "file": args.private_file, "line": args.private_line},
            2,
        )
        ok_a = ra.get("accessible") is True
        ok_b = rb.get("accessible") is False
        print(
            f"[Test 1 - Private Repo] User A accessible={ra.get('accessible')} (expect True) | "
            f"User B accessible={rb.get('accessible')} (expect False)"
        )
        if not (ok_a and ok_b):
            failures += 1

    if args.slack_phrase:
        ra = call_tool(args.worker_url, a["token"], "find_decision", {"topic": args.slack_phrase}, 3)
        rb = call_tool(args.worker_url, b["token"], "find_decision", {"topic": args.slack_phrase}, 4)
        needle = args.slack_phrase.lower()
        found_a = needle in json.dumps(ra.get("decisions", [])).lower()
        found_b = needle in json.dumps(rb.get("decisions", [])).lower()
        expect_b = bool(args.expect_phrase_in_b)
        mode = "Revocation Check (User B ADDED)" if expect_b else "Private Channel / Revoked Check"
        print(
            f"[Test 2/3 - {mode}] Phrase in User A sources={found_a} (expect True) | "
            f"Phrase in User B sources={found_b} (expect {expect_b})"
        )
        if not found_a or found_b != expect_b:
            failures += 1

    if not args.private_repo and not args.slack_phrase:
        print("Pass --private-repo and/or --slack-phrase to run assertions.")
        sys.exit(1)

    if failures:
        print(f"FAIL ({failures} check(s) failed)")
        sys.exit(1)
    print("PASS — all ACL checks succeeded!")


if __name__ == "__main__":
    main()
