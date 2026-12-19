"""Run with python3 macos/menubar/test_menu.py on a Mac."""
import json
import os
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(self.server.code)
        self.end_headers()
        self.wfile.write(self.server.body)

    def log_message(self, *args):
        pass


class Menu(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.binary = tmp.name + "/status"
        source = Path(__file__).parent / "Sources/main.swift"
        subprocess.run(["swiftc", str(source), "-o", cls.binary], check=True)
        cls.server = HTTPServer(("127.0.0.1", 0), Fixture)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def dump(self, items, code=200):
        self.server.code = code
        self.server.body = json.dumps({"items": items}).encode() if items is not None else b"invalid"
        env = dict(os.environ, CKANBAN_STATUS_NO_LOGIN="1", CKANBAN_STATUS_DUMP="details",
                   CKANBAN_STATUS_URL=f"http://127.0.0.1:{self.server.server_port}")
        return subprocess.check_output([self.binary], env=env, text=True, timeout=15)

    def test_labels(self):
        when = (datetime.now(timezone.utc) - timedelta(minutes=18)).isoformat(timespec="milliseconds")
        base = dict(profile="east", profileName="East", kind="ticket", title="Check release",
                    state="working", startedAt=when, lastOutputAt=when)
        items = [dict(base, profile=p.lower(), profileName=p, state=s, id=s)
                 for s in ("working", "stuck") for p in ("East", "West")]
        items += [dict(base, state="needs_you", id=k, title="Review the updated onboarding and payment request for "+k)
                  for k in ("1", "2")]
        items += [dict(base, title="Duplicates", id=k) for k in ("a1234", "b1234")]
        items += [dict(base, profile=k, profileName="North"*20+k+"South"*20, kind="job", title="Approve 👩🏽‍💻")
                  for k in ("x", "y")]
        output = self.dump(items)
        self.assertIn("East · 18 min", output)
        self.assertIn("West · quiet 18 min", output)
        def details(result):
            return {r["path"]: r for line in result.splitlines() if line.startswith("{")
                    for r in [json.loads(line)]}
        rows = details(output)
        self.assertEqual(len({r["visible"] for r in rows.values()}), len(items))
        self.assertEqual(rows, details(self.dump(items[::-1])))
        for item in items:
            path = item["profile"] + ("/"+item["id"] if "id" in item else "")
            row = rows[path]
            self.assertEqual(row["tip"], row["label"])
            state = dict(working="Working", stuck="Looks stuck", needs_you="Needs you")[item["state"]]
            for value in [item["title"], item["profileName"], state]:
                self.assertIn(value, row["label"])
            if state != "Needs you":
                self.assertIn("18 min", row["label"])
            if state == "Needs you":
                self.assertIn("…", row["visible"])
                self.assertIn("for "+item["id"], row["visible"])
                self.assertNotIn("#", row["visible"])
            if item["kind"] == "job":
                self.assertIn("Approve 👩🏽‍💻", row["visible"])
                self.assertRegex(row["visible"], r"North.*….*South")
                self.assertIn("scheduled command", row["label"])
                self.assertIn("#", row["visible"])
        self.assertNotIn("#", rows["west/working"]["visible"])
        self.assertNotEqual(rows["east/a1234"]["label"], rows["east/b1234"]["label"])

    def test_unavailable(self):
        for output in (self.dump([], 503), self.dump(None)):
            self.assertIn("Can’t reach the board", output)
            self.assertIn("dimmed true", output)


if __name__ == "__main__":
    unittest.main()
