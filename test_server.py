"""Tests for server.py. All sessions and transcripts here are synthetic."""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path

import server

NOW = time.time()


def stamp(offset):
    return datetime.fromtimestamp(NOW + offset, timezone.utc).isoformat().replace("+00:00", "Z")


def dead_pid():
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    return proc.pid


class VillageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "sessions").mkdir()
        (self.root / "projects").mkdir()
        server._cache.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def add_session(self, name, cwd, status, records, pid=None, session_id=None, **fields):
        session_id = session_id or "sess-" + name
        (self.root / "sessions" / "{}.json".format(name)).write_text(json.dumps({
            "pid": pid or os.getpid(), "sessionId": session_id, "cwd": cwd, "name": name,
            "status": status, "startedAt": int((NOW - 3600) * 1000), "kind": "interactive", "entrypoint": "cli"} | fields))
        folder = self.root / "projects" / server.slug(cwd)
        folder.mkdir(exist_ok=True)
        path = folder / (session_id + ".jsonl")
        path.write_text("".join(json.dumps(r) + "\n" for r in records))
        return path

    def villager(self, name):
        return next(v for v in server.snapshot(self.root, NOW)["villagers"] if v["name"] == name)

    def tool_use(self, offset, name="Edit", tool_id="t1", **args):
        return {"type": "assistant", "cwd": "/home/test/work/demo", "gitBranch": "main", "timestamp": stamp(offset),
                "message": {"content": [{"type": "tool_use", "id": tool_id, "name": name, "input": args}]}}

    def tool_result(self, offset, tool_id="t1"):
        return {"type": "user", "timestamp": stamp(offset),
                "message": {"content": [{"type": "tool_result", "tool_use_id": tool_id}]}}

    def text(self, offset, words):
        return {"type": "assistant", "timestamp": stamp(offset), "message": {"content": [{"type": "text", "text": words}]}}

    def test_working_session_shows_tool_and_title(self):
        self.add_session("demo-1", "/home/test/work/demo", "busy", [
            {"type": "ai-title", "aiTitle": "Add a pixel village"},
            self.tool_use(-5, file_path="/home/test/work/demo/app.py"),
        ])
        v = self.villager("demo-1")
        self.assertEqual(v["state"], "working")
        self.assertEqual((v["tool"], v["tool_detail"]), ("Edit", "app.py"))
        self.assertEqual(v["title"], "Add a pixel village")
        self.assertEqual(v["branch"], "main")
        self.assertEqual(v["neighborhood"], "work")  # outside $HOME it falls back to the parent folder

    def test_long_open_tool_call_counts_as_waiting(self):
        self.add_session("demo-2", "/home/test/work/demo", "busy", [self.tool_use(-120, name="Bash", description="Run tests")])
        v = self.villager("demo-2")
        self.assertEqual(v["state"], "waiting")
        self.assertIn("Bash", v["reason"])

    def test_subagent_calls_never_count_as_waiting(self):
        self.add_session("demo-3", "/home/test/work/demo", "busy", [self.tool_use(-600, name="Agent")])
        self.assertEqual(self.villager("demo-3")["state"], "working")

    def test_finished_tool_call_is_not_waiting(self):
        self.add_session("demo-4", "/home/test/work/demo", "busy", [self.tool_use(-120), self.tool_result(-110)])
        self.assertEqual(self.villager("demo-4")["state"], "working")

    def test_idle_session_that_asked_a_question(self):
        self.add_session("demo-5", "/home/test/work/demo", "idle", [self.text(-30, "Done. Should I also add tests?")])
        self.assertEqual(self.villager("demo-5")["state"], "asking")

    def test_new_prompt_clears_question(self):
        self.add_session("demo-6", "/home/test/work/demo", "idle", [
            self.text(-60, "Want me to continue?"),
            {"type": "user", "timestamp": stamp(-50), "message": {"content": "yes please"}},
            self.text(-40, "All done."),
        ])
        self.assertEqual(self.villager("demo-6")["state"], "idle")

    def test_registry_waiting_status_wins(self):
        self.add_session("demo-7", "/home/test/work/demo", "waiting_for_permission", [])
        self.assertEqual(self.villager("demo-7")["state"], "waiting")

    def test_dead_sessions_are_skipped_and_key_files_ignored(self):
        self.add_session("gone", "/home/test/work/demo", "idle", [], pid=dead_pid())
        (self.root / "sessions" / "123.abcdef.key").write_text("not json, and never read")
        names = [v["name"] for v in server.snapshot(self.root, NOW)["villagers"]]
        self.assertNotIn("gone", names)

    def test_impossible_pids_are_never_alive(self):
        for pid in (0, -1, True, "123", None):
            self.assertFalse(server.alive(pid), pid)
        self.assertTrue(server.alive(os.getpid()))

    def test_malformed_fields_do_not_break_the_village(self):
        path = self.add_session("odd", "/home/test/work/demo", 5, [
            {"type": "assistant", "timestamp": stamp(-60), "message": {"content": [
                {"type": "tool_use", "id": ["x"], "name": ["Edit"], "input": {}},
                {"type": "text", "text": ["not", "a", "string"]}]}},
            {"type": "user", "timestamp": stamp(-50), "message": {"content": [{"type": "tool_result", "tool_use_id": {"a": 1}}]}},
        ], kind=7)
        with open(path, "a") as f:
            f.write("[" * 100000 + "]" * 100000 + "\n")  # nested deeper than json.loads can recurse
        self.add_session("fine", "/home/test/work/demo", "busy", [self.tool_use(-5)])
        villagers = {v["id"]: v for v in server.snapshot(self.root, NOW)["villagers"]}
        self.assertEqual(villagers["sess-fine"]["state"], "working")
        odd = villagers["sess-odd"]
        self.assertEqual((odd["state"], odd["raw_status"], odd["kind"], odd["tool"]), ("idle", "", "", ""))

    def test_non_finite_timestamps_are_dropped(self):
        self.add_session("nan", "/home/test/work/demo", "idle", [], startedAt=float("nan"), statusUpdatedAt=float("inf"))
        v = self.villager("nan")
        self.assertEqual((v["started_at"], v["last_active"]), (None, None))
        json.dumps(server.snapshot(self.root, NOW), allow_nan=False)  # raises if NaN/Infinity reach the API

    def test_active_subagents_become_helpers(self):
        path = self.add_session("demo-8", "/home/test/work/demo", "busy", [self.tool_use(-5, name="Agent")])
        helpers = path.with_suffix("") / "subagents"
        helpers.mkdir(parents=True)
        (helpers / "agent-a.jsonl").write_text("{}\n")
        old = helpers / "agent-b.jsonl"
        old.write_text("{}\n")
        os.utime(old, (NOW - 3600, NOW - 3600))
        self.assertEqual(self.villager("demo-8")["helpers"], 1)

    def test_recent_projects_get_houses_even_when_empty(self):
        self.add_session("gone", "/home/test/hobby/garden", "idle",
                         [self.text(-60, "bye") | {"cwd": "/home/test/hobby/garden"}], pid=dead_pid())
        houses = {h["path"] for h in server.snapshot(self.root, NOW)["houses"]}
        self.assertIn("/home/test/hobby/garden", houses)


class HostCheckTest(unittest.TestCase):
    def setUp(self):
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def get(self, host):
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1])
        conn.request("GET", "/style.css", headers={"Host": host})
        status = conn.getresponse().status
        conn.close()
        return status

    def test_rejects_foreign_host_header(self):
        self.assertEqual(self.get("evil.example:4777"), 403)

    def test_serves_localhost(self):
        self.assertEqual(self.get("127.0.0.1:4777"), 200)


if __name__ == "__main__":
    unittest.main()
