"""Local video editor server. Run: python3 server.py  (then open the printed link)

Uses only the Python standard library plus OpenCV and ffmpeg (see editor.py).
Folders:
  videos/<id>/   the uploaded original, its info and its saved settings
  exports/       finished videos
"""

import json
import mimetypes
import re
import secrets
import shutil
import sys
import threading
import time
import traceback
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import editor

ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "web"
VIDEOS_DIR = ROOT / "videos"
EXPORTS_DIR = ROOT / "exports"
PORT = 8765
CHUNK = 1024 * 1024

jobs: dict[str, dict] = {}
settings_lock = threading.Lock()


# ---------- video library ----------

def _slug(name: str) -> str:
    stem = Path(name).stem
    stem = re.sub(r"[^A-Za-z0-9]+", "-", stem).strip("-").lower()[:40] or "video"
    return f"{stem}-{secrets.token_hex(3)}"


def _video_dir(video_id: str) -> Path:
    if not re.fullmatch(r"[a-z0-9-]+", video_id or ""):
        raise ValueError("bad video id")
    return VIDEOS_DIR / video_id


def load_meta(video_id: str) -> dict:
    return json.loads((_video_dir(video_id) / "meta.json").read_text())


def save_meta(meta: dict) -> None:
    (_video_dir(meta["id"]) / "meta.json").write_text(json.dumps(meta, indent=2))


def list_videos() -> list[dict]:
    metas = []
    for meta_file in VIDEOS_DIR.glob("*/meta.json"):
        try:
            metas.append(json.loads(meta_file.read_text()))
        except (OSError, json.JSONDecodeError):
            continue
    return sorted(metas, key=lambda m: m.get("added", 0), reverse=True)


def add_video(original: Path, display_name: str) -> dict:
    """Register a file already saved in its folder: read its info, make a preview if needed."""
    info = editor.probe(str(original))
    meta = {
        "id": original.parent.name,
        "name": display_name,
        "file": original.name,
        "added": time.time(),
        **info,
        "preview": None,
        "ready": True,
    }
    if not editor.browser_can_play(info):
        meta["ready"] = False
        save_meta(meta)  # saved before the job starts, so the job can update it
        start_job(_make_preview_job, meta)
        return meta
    save_meta(meta)
    return meta


def _make_preview_job(job: dict, meta: dict) -> None:
    folder = _video_dir(meta["id"])
    editor.make_preview(str(folder / meta["file"]), str(folder / "preview.mp4"))
    meta = load_meta(meta["id"])
    meta.update(preview="preview.mp4", ready=True)
    save_meta(meta)


def media_url(meta: dict) -> str:
    return f"/media/videos/{meta['id']}/{meta['preview'] or meta['file']}"


def public_meta(meta: dict) -> dict:
    return {**meta, "url": media_url(meta)}


# ---------- jobs ----------

def start_job(target, *args) -> str:
    job_id = secrets.token_hex(6)
    job = {"id": job_id, "status": "running", "progress": 0.0, "error": None, "output": None}
    jobs[job_id] = job

    def run():
        try:
            target(job, *args)
            job["status"] = "done"
            job["progress"] = 1.0
        except Exception as err:  # report any failure to the UI
            traceback.print_exc()
            job["status"] = "error"
            job["error"] = str(err)

    threading.Thread(target=run, daemon=True).start()
    return job_id


def _export_job(job: dict, meta: dict, settings: dict) -> None:
    src = _video_dir(meta["id"]) / meta["file"]
    stamp = time.strftime("%Y%m%d-%H%M%S")
    out_name = f"{Path(meta['name']).stem}-edited-{stamp}.mp4"
    out_name = re.sub(r"[^A-Za-z0-9._-]+", "-", out_name)
    dst = EXPORTS_DIR / out_name

    def progress(p: float) -> None:
        job["progress"] = round(p, 4)

    editor.render(str(src), str(dst), settings, progress)
    job["output"] = {"name": out_name, "url": f"/media/exports/{out_name}", "path": str(dst)}


# ---------- HTTP ----------

class Handler(BaseHTTPRequestHandler):
    server_version = "VideoEditor/1.0"

    def log_message(self, format, *args):
        if not self.path.startswith(("/api/jobs", "/media")):
            sys.stderr.write("%s\n" % (format % args))

    # --- helpers ---

    def send_json(self, data, status=HTTPStatus.OK):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, message, status=HTTPStatus.BAD_REQUEST):
        self.send_json({"error": message}, status)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(length) or b"{}")

    def send_file(self, path: Path):
        """Serve a file with HTTP Range support, so the browser can seek in videos."""
        if not path.is_file():
            return self.send_error_json("not found", HTTPStatus.NOT_FOUND)
        size = path.stat().st_size
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if path.suffix.lower() == ".mov":
            ctype = "video/mp4"  # Chrome plays H.264 .mov files only with this type

        start, end = 0, size - 1
        match = re.match(r"bytes=(\d*)-(\d*)", self.headers.get("Range", ""))
        if match and (match[1] or match[2]):
            if match[1]:
                start = int(match[1])
                end = int(match[2]) if match[2] else size - 1
            else:
                start = max(0, size - int(match[2]))
            end = min(end, size - 1)
            if start > end:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            self.send_response(HTTPStatus.PARTIAL_CONTENT)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(HTTPStatus.OK)

        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if self.command == "HEAD":
            return

        try:
            with path.open("rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(CHUNK, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the browser stopped reading, normal while seeking

    # --- routes ---

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        url = urlparse(self.path)
        path = unquote(url.path)

        if path in ("/", "/index.html"):
            return self.send_file(WEB_DIR / "index.html")
        if path.startswith("/static/"):
            return self.send_file(self._safe(WEB_DIR, path[len("/static/"):]))
        if path.startswith("/media/videos/"):
            return self.send_file(self._safe(VIDEOS_DIR, path[len("/media/videos/"):]))
        if path.startswith("/media/exports/"):
            return self.send_file(self._safe(EXPORTS_DIR, path[len("/media/exports/"):]))

        if path == "/api/videos":
            return self.send_json([public_meta(m) for m in list_videos()])
        if m := re.fullmatch(r"/api/videos/([a-z0-9-]+)", path):
            try:
                return self.send_json(public_meta(load_meta(m[1])))
            except (OSError, ValueError):
                return self.send_error_json("video not found", HTTPStatus.NOT_FOUND)
        if m := re.fullmatch(r"/api/videos/([a-z0-9-]+)/settings", path):
            file = _video_dir(m[1]) / "settings.json"
            return self.send_json(json.loads(file.read_text()) if file.exists() else None)
        if m := re.fullmatch(r"/api/jobs/([a-f0-9]+)", path):
            job = jobs.get(m[1])
            return self.send_json(job) if job else self.send_error_json("job not found", HTTPStatus.NOT_FOUND)

        self.send_error_json("not found", HTTPStatus.NOT_FOUND)

    def do_PUT(self):
        url = urlparse(self.path)
        if url.path != "/api/upload":
            return self.send_error_json("not found", HTTPStatus.NOT_FOUND)

        name = (parse_qs(url.query).get("name") or ["video.mp4"])[0]
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return self.send_error_json("empty upload")

        folder = VIDEOS_DIR / _slug(name)
        folder.mkdir(parents=True)
        suffix = Path(name).suffix.lower() or ".mp4"
        original = folder / f"original{suffix}"
        try:
            with original.open("wb") as f:
                left = length
                while left > 0:
                    chunk = self.rfile.read(min(CHUNK, left))
                    if not chunk:
                        raise ConnectionError("upload stopped early")
                    f.write(chunk)
                    left -= len(chunk)
            meta = add_video(original, name)
        except Exception as err:
            shutil.rmtree(folder, ignore_errors=True)
            return self.send_error_json(str(err))
        self.send_json(public_meta(meta))

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            body = self.read_json()
        except json.JSONDecodeError:
            return self.send_error_json("bad JSON")

        if m := re.fullmatch(r"/api/videos/([a-z0-9-]+)/settings", path):
            return self.save_settings(m[1], body)

        if path == "/api/export":
            try:
                meta = load_meta(body["video_id"])
            except (KeyError, OSError, ValueError):
                return self.send_error_json("video not found", HTTPStatus.NOT_FOUND)
            job_id = start_job(_export_job, meta, body.get("settings") or {})
            return self.send_json({"job_id": job_id})

        self.send_error_json("not found", HTTPStatus.NOT_FOUND)

    def do_DELETE(self):
        path = urlparse(self.path).path
        if m := re.fullmatch(r"/api/videos/([a-z0-9-]+)", path):
            shutil.rmtree(_video_dir(m[1]), ignore_errors=True)
            return self.send_json({"ok": True})
        self.send_error_json("not found", HTTPStatus.NOT_FOUND)

    def save_settings(self, video_id: str, body: dict):
        """Save only if the page had the latest version. Stops an old tab from
        overwriting changes made in another tab."""
        file = _video_dir(video_id) / "settings.json"
        with settings_lock:
            current = json.loads(file.read_text()) if file.exists() else None
            current_rev = (current or {}).get("_rev", 0)
            if body.get("_rev", 0) != current_rev:
                return self.send_json({"error": "changed in another tab", "settings": current}, HTTPStatus.CONFLICT)
            body["_rev"] = current_rev + 1
            file.write_text(json.dumps(body, indent=2))
        return self.send_json({"ok": True, "rev": body["_rev"]})

    @staticmethod
    def _safe(base: Path, rel: str) -> Path:
        """Keep file paths inside their folder."""
        target = (base / rel).resolve()
        return target if target.is_relative_to(base.resolve()) else base / "__missing__"


def main() -> None:
    VIDEOS_DIR.mkdir(exist_ok=True)
    EXPORTS_DIR.mkdir(exist_ok=True)

    port = PORT
    while True:
        try:
            server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            port += 1

    server.daemon_threads = True
    url = f"http://127.0.0.1:{port}"
    print(f"Video editor running at {url}  (Ctrl + C to stop)")
    if "--no-browser" not in sys.argv:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
