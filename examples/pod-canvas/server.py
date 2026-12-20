"""Loopback-only adapter for the native example. No network-accessible PTY."""

import io
import json
import os
import secrets
import sys
import time
from collections import OrderedDict
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
DIST = HERE / "dist"
sys.path.insert(
    0, os.getenv("POD_CLIENT", str(HERE.parents[3] / "hotty-blitz/hotty-0.13/examples/pod_canvas"))
)
import canvas
import native
from hotty import encode, set_text


class Console:
    """A small in-memory line editor. Never evaluate text supplied by HTTP."""

    def __init__(self, box):
        self.resize(box)
        self.log = ["Browser demo console · try echo, date, clear or stty size"]
        self.line = ""
        self.queue = b""

    def resize(self, box):
        self.size = box[3], box[2]

    def lines(self):
        for c in self.queue.decode(errors="ignore"):
            if c in "\r\n":
                self.log.append("$ " + self.line)
                if self.line == "clear":
                    self.log.clear()
                elif self.line == "date":
                    self.log.append(time.ctime())
                elif self.line == "stty size":
                    self.log.append("%d %d" % self.size)
                elif self.line.startswith("echo "):
                    self.log.append(self.line[5:])
                elif self.line:
                    self.log.append("Demo commands only · echo, date, clear, stty size")
                self.log = self.log[-200:]
                self.line = ""
            elif c in "\b\x7f":
                self.line = self.line[:-1]
            elif c.isprintable():
                self.line = (self.line + c)[:256]
        self.queue = b""
        return [
            ("38;2;169;203;252", line) for line in (self.log + ["$ " + self.line + "▏"])[-self.size[0] :]
        ]

    def paint(self, box):
        return native.grid(box, self.lines())


native.Shell = Console
native.status_line = lambda width: (
    "38;2;140;207;176",
    "● Native cells   " + time.strftime("%H:%M:%S") + "    Shell · demo",
)
canvas.prefs = Path(os.devnull)
initial_tree = canvas.data["tree"]
initial_order = {k: tuple(canvas.kids(k)) for k in canvas.pods}


def visit(v):
    key, preview = v["key"], v.get("preview", "")
    if key not in canvas.pods or preview and preview not in canvas.kids(key):
        raise ValueError("invalid visit")
    return canvas.Visit(key, preview, tuple(v.get("camera", [])), v.get("peer", 0))


class Browser(canvas.Canvas):
    def __init__(self):
        self.tree = initial_tree
        self.children = {k: list(ids) for k, ids in initial_order.items()}
        self.activate_fixture()
        super().__init__(io.StringIO(), SimpleNamespace(cell_css=(9, 18), has=lambda feature: True))

    def save(self):
        pass  # the page persists pin and split preferences

    def source(self, name, w, h, markup):
        return super().source(name, w, h, markup.replace("Live PTY", "Demo console"))

    def perform(self, op, detail=None):
        self.op = op
        if op in ("back", "forward", "close"):
            return  # the browser will supply the actual destination
        if op == "pin" and not self.pinned and self.visit.preview:
            self.pref["pin"] = True
            self.op = "consume"
            return
        super().perform(op, detail)
        if op.startswith("sort."):
            self.tree = canvas.data["tree"]

    def activate_fixture(self):
        # The fixture module holds the ordering. Swap in this tab's lists
        # while handling its request (single-threaded HTTPServer).
        canvas.data["tree"] = self.tree
        for key, ids in self.children.items():
            canvas.pods[key]["children"] = ids

    def respond(self, req):
        self.activate_fixture()
        self.tty = io.StringIO()
        if not self.rev:
            self.pref = req.get("pref", {})
            self.selected.update(
                {
                    k: v
                    for k, v in req.get("selected", {}).items()
                    if k in canvas.pods and v in canvas.kids(k)
                }
            )
            self.tty.write("\033[?1049h" + encode({"a": "doc", "s": "scene"}, "<body>Pod canvas</body>"))
        self.cell = req["cell"]
        self.size = os.terminal_size(req["size"])
        self.w, self.h = [int(n * c) for n, c in zip(self.size, self.cell)]
        if not (200 <= self.w <= 7680 and 150 <= self.h <= 4320 and all(1 <= n <= 1200 for n in self.size)):
            raise ValueError("invalid grid")
        if not self.rev:
            self.split["api"] = "Build log" if (self.tall or self.w >= 1080) and self.h >= 580 else ""
        # Only enough context to pre-render a reverse route. The renderer
        # cannot walk the browser's history or reconstruct it from parents.
        if "restore" in req and self.focus:
            self.last_focus[self.visit.key] = self.focus
        entry = req["entry"]
        self.history = [visit(v) for v in (entry.get("previous"), entry["visit"]) if v]
        start = self.step = len(self.history) - 1
        if self.visit.preview:
            self.selected[self.visit.key] = self.visit.preview
        if self.visit.camera:
            self.last_camera[self.visit.key] = self.visit.camera
        self.op = ""
        if "action" in req:
            self.perform(req["action"], req["detail"])
        elif "key" in req:
            try:
                self.key(req["key"].encode())
            except KeyboardInterrupt:
                pass
            if self.shell and self.shell.queue:
                self.tty.write(self.cell_text())
        elif "tick" in req:
            if self.box and not self.shell:
                self.tty.write(native.grid([*self.box[:3], 1], [native.status_line(self.box[2])]))
            if self.visit.camera:
                for k in self.running_cards():
                    self.tty.write(set_text("card-" + k, "tick", "● " + time.strftime("%H:%M:%S")))
        elif "camera" in req:
            self.camera_changed({"rev": self.rev, "camera": req["camera"]})
        else:
            if "restore" in req:
                self.focus = self.last_focus.get(self.visit.key, "")
            self.send(req.get("ack", ""), 300 if self.rev and "restore" in req else 0)
        return dict(
            wire=self.tty.getvalue(),
            visit=asdict(self.visit),
            push=self.step > start,
            op=self.op,
            rev=self.rev,
            pref=self.pref,
            selected=self.selected,
        )


sessions = OrderedDict()
files = {
    "/": ("index.html", "text/html"),
    "/page.js": ("page.js", "text/javascript"),
    "/page.css": ("page.css", "text/css"),
    "/wasm_exec.js": ("wasm_exec.js", "text/javascript"),
    "/visits.wasm": ("visits.wasm", "application/wasm"),
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.headers.get("Host") != host or self.path not in files:
            return self.send_error(404)
        name, mime = files[self.path]
        self.reply((DIST / name).read_bytes(), mime)

    def do_POST(self):
        if (
            self.path != "/render"
            or self.headers.get("Host") != host
            or self.headers.get("Origin") != "http://" + host
            or self.headers.get("Content-Type") != "application/json"
        ):
            return self.send_error(403)
        try:
            n = int(self.headers["Content-Length"])
            if not 0 < n <= 65536:
                raise ValueError()
            req = json.loads(self.rfile.read(n))
            sid = req.get("session")
            if not sid:
                sid = secrets.token_hex(16)
                if len(sessions) >= 16:
                    sessions.popitem(last=False)
                sessions[sid] = Browser()
            sessions.move_to_end(sid)
            response = sessions[sid].respond(req)
            self.reply(json.dumps(dict(session=sid, **response)).encode(), "application/json")
        except (ValueError, KeyError, TypeError, IndexError, AttributeError):
            self.send_error(400)


if __name__ == "__main__":
    port = int(os.getenv("POD_PORT", 8773))
    host = f"127.0.0.1:{port}"
    with HTTPServer(("127.0.0.1", port), Handler) as server:
        print("Pod canvas at http://" + host + "/", flush=True)
        server.serve_forever()
