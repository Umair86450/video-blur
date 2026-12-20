"""Video processing: probe a video and render it with the settings from the UI.

Settings shape (all coordinates are in original video pixels, times in seconds):
{
  "regions": [{"type": "blur|pixelate|black", "strength": 1-100,
               "x": 0, "y": 0, "w": 100, "h": 50, "start": 0, "end": null}],
  "crop":   {"enabled": false, "x": 0, "y": 0, "w": 0, "h": 0},
  "trim":   {"start": 0, "end": null},
  "audio":  {"mute": false},
  "output": {"fps": 30, "quality": "high"}
}
"end": null means "until the end of the video".
"""

import json
import subprocess
from typing import Callable

import cv2
import numpy as np

QUALITY_CRF = {"high": 18, "medium": 23, "small": 28}
BROWSER_CODECS = {"h264", "vp8", "vp9", "av1"}
BROWSER_PIX_FMTS = {"yuv420p", "yuvj420p"}


class RenderError(Exception):
    pass


# ---------- probing ----------

def probe(path: str) -> dict:
    """Read size, length, frame rate and codec with ffprobe."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        raise RenderError(f"Not a readable video: {out.stderr.strip()[:300]}")

    data = json.loads(out.stdout)
    video = next((s for s in data["streams"] if s["codec_type"] == "video"), None)
    if video is None:
        raise RenderError("The file has no video stream.")

    return {
        "width": int(video["width"]),
        "height": int(video["height"]),
        "duration": float(data["format"].get("duration") or video.get("duration") or 0),
        "fps": _fraction(video.get("avg_frame_rate", "0/1")),
        "codec": video.get("codec_name", ""),
        "pix_fmt": video.get("pix_fmt", ""),
        "has_audio": any(s["codec_type"] == "audio" for s in data["streams"]),
    }


def browser_can_play(info: dict) -> bool:
    return info["codec"] in BROWSER_CODECS and info["pix_fmt"] in BROWSER_PIX_FMTS


def make_preview(src: str, dst: str) -> None:
    """Small H.264 copy for the browser, used only when the original won't play there."""
    _run_ffmpeg([
        "-i", src, "-vf", "scale='min(1920,iw)':-2",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-movflags", "+faststart", dst,
    ])


def _fraction(text: str) -> float:
    num, _, den = text.partition("/")
    try:
        return float(num) / float(den or 1)
    except (ValueError, ZeroDivisionError):
        return 0.0


# ---------- effects ----------

def _clamp_box(r: dict, width: int, height: int):
    x1 = max(0, min(width, int(round(r["x"]))))
    y1 = max(0, min(height, int(round(r["y"]))))
    x2 = max(0, min(width, int(round(r["x"] + r["w"]))))
    y2 = max(0, min(height, int(round(r["y"] + r["h"]))))
    if x2 - x1 < 2 or y2 - y1 < 2:
        return None
    return x1, y1, x2, y2


def blur_sigma(strength: float) -> float:
    """Same formula as the browser preview (app.js)."""
    return max(1.0, strength * 0.5)


def pixel_block(strength: float) -> int:
    """Same formula as the browser preview (app.js)."""
    return max(2, int(strength * 0.6))


def apply_region(frame: np.ndarray, region: dict) -> None:
    height, width = frame.shape[:2]
    box = _clamp_box(region, width, height)
    if box is None:
        return
    x1, y1, x2, y2 = box
    roi = frame[y1:y2, x1:x2]
    h, w = roi.shape[:2]
    kind = region.get("type", "blur")
    strength = float(region.get("strength", 50))

    if kind == "black":
        roi[:] = 0
    elif kind == "pixelate":
        block = pixel_block(strength)
        small = cv2.resize(roi, (max(1, w // block), max(1, h // block)), interpolation=cv2.INTER_AREA)
        roi[:] = cv2.resize(small, (w, h), interpolation=cv2.INTER_NEAREST)
    else:
        # Blur a shrunk copy, then scale back up. Looks the same, runs much faster.
        sigma = blur_sigma(strength)
        factor = max(1, int(sigma // 4))
        small = cv2.resize(roi, (max(1, w // factor), max(1, h // factor)), interpolation=cv2.INTER_AREA)
        small = cv2.GaussianBlur(small, (0, 0), sigma / factor)
        roi[:] = cv2.resize(small, (w, h), interpolation=cv2.INTER_LINEAR)


def _is_active(region: dict, t: float) -> bool:
    start = region.get("start") or 0
    end = region.get("end")
    return t >= start and (end is None or t <= end)


def _crop_box(crop: dict | None, width: int, height: int):
    if not crop or not crop.get("enabled"):
        return None
    box = _clamp_box(crop, width, height)
    if box is None:
        return None
    x1, y1, x2, y2 = box
    # H.264 needs even width and height.
    x2 -= (x2 - x1) % 2
    y2 -= (y2 - y1) % 2
    return x1, y1, x2, y2


# ---------- render ----------

def render(src: str, dst: str, settings: dict, on_progress: Callable[[float], None] = lambda p: None) -> None:
    info = probe(src)
    width, height, duration = info["width"], info["height"], info["duration"]

    trim = settings.get("trim") or {}
    t_start = max(0.0, float(trim.get("start") or 0))
    t_end = float(trim["end"]) if trim.get("end") is not None else duration
    t_end = min(t_end, duration) if duration else t_end
    if t_end - t_start < 0.1:
        raise RenderError("Trim range is too short.")
    length = t_end - t_start

    crop = _crop_box(settings.get("crop") or None, width, height)
    out_w, out_h = (crop[2] - crop[0], crop[3] - crop[1]) if crop else (width - width % 2, height - height % 2)

    output = settings.get("output") or {}
    fps = float(output.get("fps") or 30)
    crf = QUALITY_CRF.get(output.get("quality", "high"), 18)
    regions = settings.get("regions") or []
    keep_audio = info["has_audio"] and not (settings.get("audio") or {}).get("mute")

    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{out_w}x{out_h}", "-r", f"{fps}", "-i", "-",
    ]
    if keep_audio:
        cmd += ["-ss", f"{t_start}", "-to", f"{t_end}", "-i", src, "-map", "0:v", "-map", "1:a", "-c:a", "aac"]
    cmd += ["-c:v", "libx264", "-preset", "medium", "-crf", str(crf), "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", "-t", f"{length}", dst]

    cap = _open_at(src, t_start)
    encoder = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    assert encoder.stdin is not None

    # Screen recordings often have a variable frame rate. Place every frame on a
    # fixed fps grid by its timestamp, so the picture stays in sync with the audio.
    out_index = 0
    last = None
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            t = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
            if t < t_start:
                continue
            if t > t_end:
                break

            for region in regions:
                if _is_active(region, t):
                    apply_region(frame, region)
            if crop:
                frame = frame[crop[1]:crop[3], crop[0]:crop[2]]
            elif frame.shape[1] != out_w or frame.shape[0] != out_h:
                frame = frame[:out_h, :out_w]
            frame = np.ascontiguousarray(frame)

            rel = t - t_start
            while out_index / fps <= rel:
                encoder.stdin.write((last if last is not None else frame).tobytes())
                out_index += 1
            last = frame
            on_progress(min(0.99, rel / length))

        # Hold the last frame until the trim end, so video and audio are equally long.
        while last is not None and out_index / fps < length:
            encoder.stdin.write(last.tobytes())
            out_index += 1
    except BrokenPipeError:
        pass
    finally:
        cap.release()
        encoder.stdin.close()
        err = encoder.stderr.read().decode() if encoder.stderr else ""
        encoder.wait()

    if encoder.returncode != 0:
        raise RenderError(f"ffmpeg failed: {err.strip()[:400]}")
    if out_index == 0:
        raise RenderError("No frames in the selected time range.")
    on_progress(1.0)


def _open_at(src: str, t_start: float) -> cv2.VideoCapture:
    """Open the video a little before t_start, so a late trim start doesn't decode everything before it."""
    cap = cv2.VideoCapture(src)
    if not cap.isOpened():
        raise RenderError("OpenCV could not open the video.")
    if t_start <= 2:
        return cap

    cap.set(cv2.CAP_PROP_POS_MSEC, (t_start - 2) * 1000)
    if cap.get(cv2.CAP_PROP_POS_MSEC) / 1000 <= t_start:
        return cap

    # The seek went past the start: read from the beginning instead.
    cap.release()
    return cv2.VideoCapture(src)


def _run_ffmpeg(args: list[str]) -> None:
    out = subprocess.run(["ffmpeg", "-y", "-v", "error", *args], capture_output=True, text=True)
    if out.returncode != 0:
        raise RenderError(f"ffmpeg failed: {out.stderr.strip()[:400]}")
