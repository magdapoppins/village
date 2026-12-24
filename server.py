#!/usr/bin/env python3
"""Agent Village: a read-only local view of your Claude Code sessions.

Reads Claude Code's live session registry (~/.claude/sessions/*.json) and the tail of
each session's transcript. It never opens the *.key files next to the registry, never
writes inside ~/.claude, and only answers requests addressed to 127.0.0.1/localhost.
"""
import argparse
import errno
import json
import math
import os
import re
import time
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

CLAUDE_DIR = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")))
STATIC_DIR = Path(__file__).resolve().parent / "static"
STATIC_FILES = {
    "/": ("index.html", "text/html"),
    "/village.js": ("village.js", "text/javascript"),
    "/style.css": ("style.css", "text/css"),
}
TAIL_BYTES = 256 * 1024
WAITING_AFTER = 30  # seconds a tool call may stay open before we guess it is waiting on a permission prompt
HELPER_ACTIVE = 90  # a subagent transcript written to within this many seconds counts as an active helper
HOUSE_DAYS = 7  # projects with sessions in the last week get a house, even with nobody home
LONG_TOOLS = {"Agent", "Task", "Monitor", "Workflow"}  # tool calls that legitimately stay open for minutes
SESSION_ID = re.compile(r"[0-9A-Za-z-]{8,64}")

_cache = {}


def slug(path):
    return re.sub(r"[^A-Za-z0-9]", "-", path)


def string(value):
    """Claude Code's files are an internal format: treat any field that isn't a string as missing."""
    return value if isinstance(value, str) else ""


def alive(pid):
    # pid 0 and negative pids would signal a whole process group, so they never count as alive.
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except (OSError, TypeError, ValueError, OverflowError):
        return False
    return True


def parse_time(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def seconds(value):
    """Registry timestamps are epoch milliseconds."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return None  # NaN or Infinity would make the API response invalid JSON
    return value / 1000 if value > 1e11 else float(value)


def tail_records(path, limit=TAIL_BYTES):
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        size = f.tell()
        f.seek(max(0, size - limit))
        data = f.read()
    lines = data.split(b"\n")
    if size > limit:
        lines = lines[1:]  # the first line was probably cut in half
    records = []
    for line in lines:
        try:
            record = json.loads(line)
        except (ValueError, RecursionError):  # deeply nested JSON raises RecursionError
            continue
        if isinstance(record, dict):
            records.append(record)
    return records


def tool_detail(args):
    """A short, low-risk hint about a tool call: a file name or the tool's own description."""
    if not isinstance(args, dict):
        return ""
    for key in ("file_path", "notebook_path", "path"):
        if isinstance(args.get(key), str) and args[key]:
            return Path(args[key]).name
    if isinstance(args.get("description"), str):
        return args["description"][:80]
    return ""


def read_transcript(path):
    summary = {"title": "", "branch": "", "cwd": "", "tool": "", "tool_detail": "",
               "open_tool": "", "open_since": None, "last_active": None, "asked": False}
    open_calls = {}
    for record in tail_records(path):
        kind = record.get("type")
        if kind == "ai-title" and isinstance(record.get("aiTitle"), str):
            summary["title"] = record["aiTitle"][:120]
        if isinstance(record.get("gitBranch"), str) and record["gitBranch"]:
            summary["branch"] = record["gitBranch"]
        if isinstance(record.get("cwd"), str) and record["cwd"]:
            summary["cwd"] = record["cwd"]
        if kind not in ("user", "assistant") or record.get("isSidechain") or record.get("isMeta"):
            continue
        stamp = parse_time(record.get("timestamp"))
        if stamp:
            summary["last_active"] = stamp
        message = record.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str):
            summary["asked"] = False
            continue
        if not isinstance(content, list):
            continue
        for item in content:
            if not isinstance(item, dict):
                continue
            part = item.get("type")
            if kind == "assistant" and part == "tool_use":
                summary["tool"] = string(item.get("name"))
                summary["tool_detail"] = tool_detail(item.get("input"))
                summary["asked"] = False
                open_calls[string(item.get("id"))] = (summary["tool"], stamp)
            elif kind == "assistant" and part == "text":
                summary["asked"] = "?" in string(item.get("text")).rstrip()[-250:]
            elif kind == "user" and part == "tool_result":
                open_calls.pop(string(item.get("tool_use_id")), None)
            elif kind == "user" and part == "text":
                summary["asked"] = False
    pending = [call for call in open_calls.values() if call[0] not in LONG_TOOLS and call[1]]
    if pending:
        summary["open_tool"], summary["open_since"] = max(pending, key=lambda call: call[1])
    return summary


def transcript_summary(path):
    try:
        info = path.stat()
    except OSError:
        return None
    key = (info.st_mtime_ns, info.st_size)
    hit = _cache.get(path)
    if hit and hit[0] == key:
        return hit[1]
    try:
        summary = read_transcript(path)
    except OSError:
        return None
    summary["mtime"] = info.st_mtime
    _cache[path] = (key, summary)
    return summary


def find_transcript(projects, cwd, session_id):
    if not SESSION_ID.fullmatch(session_id or ""):
        return None
    direct = projects / slug(cwd) / (session_id + ".jsonl")
    if direct.is_file():
        return direct
    return next(iter(projects.glob("*/" + session_id + ".jsonl")), None)


def active_helpers(transcript, now):
    count = 0
    try:
        for path in (transcript.with_suffix("") / "subagents").glob("*.jsonl"):
            if now - path.stat().st_mtime < HELPER_ACTIVE:
                count += 1
    except OSError:
        pass
    return count


def villager_state(raw_status, summary, now):
    status = raw_status.lower()
    if any(word in status for word in ("wait", "permission", "input", "blocked")):
        return "waiting", "Claude Code reports: " + raw_status
    if status == "busy":
        if summary and summary["open_since"] and now - summary["open_since"] > WAITING_AFTER:
            return "waiting", "{} has been open for {}s, probably waiting for your approval".format(
                summary["open_tool"], int(now - summary["open_since"]))
        return "working", ""
    if summary and summary["asked"]:
        return "asking", "Its last reply ended with a question"
    return "idle", ""


def display_path(path):
    home = str(Path.home())
    return "~" + path[len(home):] if path == home or path.startswith(home + "/") else path


def neighborhood(path):
    """The first folder under your home directory: ~/work/my-app lives in "work"."""
    home = Path.home()
    p = Path(path)
    if p == home:
        return "home"
    try:
        return p.relative_to(home).parts[0]
    except ValueError:
        return p.parent.name or "/"


def house(path, last_active):
    return {"project": Path(path).name or path, "path": path, "display_path": display_path(path),
            "neighborhood": neighborhood(path), "last_active": last_active}


def recent_houses(projects, now):
    houses = {}
    try:
        folders = [f for f in projects.iterdir() if f.is_dir()]
    except OSError:
        return houses
    for folder in folders:
        newest = None
        for path in folder.glob("*.jsonl"):
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            if newest is None or mtime > newest[0]:
                newest = (mtime, path)
        if not newest or now - newest[0] > HOUSE_DAYS * 86400:
            continue
        summary = transcript_summary(newest[1])
        cwd = summary["cwd"] if summary else ""
        if cwd and newest[0] > houses.get(cwd, 0):
            houses[cwd] = newest[0]
    return houses


def snapshot(claude_dir=None, now=None):
    claude_dir = Path(claude_dir or CLAUDE_DIR)
    now = now or time.time()
    projects = claude_dir / "projects"
    villagers = []
    # Only *.json: the *.key files beside them hold session secrets and are never opened.
    for entry in sorted((claude_dir / "sessions").glob("*.json")):
        try:
            data = json.loads(entry.read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or not alive(data.get("pid")):
            continue
        cwd = data.get("cwd") if isinstance(data.get("cwd"), str) else ""
        session_id = data.get("sessionId") if isinstance(data.get("sessionId"), str) else ""
        transcript = find_transcript(projects, cwd, session_id) if cwd else None
        summary = transcript_summary(transcript) if transcript else None
        state, reason = villager_state(string(data.get("status")), summary, now)
        summary = summary or {}
        villagers.append({
            "id": session_id or entry.stem,
            "name": string(data.get("name")) or entry.stem,
            "project": Path(cwd).name or cwd or "?",
            "project_path": cwd,
            "display_path": display_path(cwd),
            "neighborhood": neighborhood(cwd) if cwd else "?",
            "state": state,
            "reason": reason,
            "raw_status": string(data.get("status")),
            "title": summary.get("title", ""),
            "branch": summary.get("branch", ""),
            "tool": summary.get("tool", ""),
            "tool_detail": summary.get("tool_detail", ""),
            "helpers": active_helpers(transcript, now) if transcript else 0,
            "last_active": summary.get("last_active") or seconds(data.get("statusUpdatedAt")),
            "started_at": seconds(data.get("startedAt")),
            "kind": string(data.get("kind")),
            "entrypoint": string(data.get("entrypoint")),
        })
    houses = recent_houses(projects, now)
    for v in villagers:
        if v["project_path"]:
            houses[v["project_path"]] = max(houses.get(v["project_path"], 0), v["last_active"] or 0)
    return {"now": now, "villagers": villagers,
            "houses": [house(path, last) for path, last in sorted(houses.items())]}


class Handler(BaseHTTPRequestHandler):
    server_version = "AgentVillage"

    def do_GET(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        if host not in ("127.0.0.1", "localhost"):
            # Blocks DNS-rebinding pages from reading your session list through the browser.
            self.send_error(403, "Open the village at http://127.0.0.1")
            return
        path = self.path.split("?", 1)[0]
        try:
            if path == "/api/village":
                body, ctype = json.dumps(snapshot()).encode(), "application/json"
            elif path in STATIC_FILES:
                name, ctype = STATIC_FILES[path]
                body, ctype = (STATIC_DIR / name).read_bytes(), ctype + "; charset=utf-8"
            else:
                self.send_error(404)
                return
        except Exception as exc:
            body, ctype = json.dumps({"error": str(exc)}).encode(), "application/json"
            self.send_response(500)
        else:
            self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass  # the page polls every 2s; request logs would drown the terminal


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--port", type=int, default=4777)
    p.add_argument("--open", action="store_true", help="open the village in your browser")
    args = p.parse_args()
    url = "http://127.0.0.1:{}/".format(args.port)
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        print("Port {} is already in use. If the village is already running, it is at {}\n"
              "Otherwise pick another port with --port.".format(args.port, url))
        if args.open:
            webbrowser.open(url)
        return
    url = "http://127.0.0.1:{}/".format(server.server_address[1])
    print("Agent Village is running at " + url)
    if args.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
