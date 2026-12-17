"""Background jobs (install llama.cpp, download the model) and a resumable downloader."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Callable

import httpx


class Job:
    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.status = "idle"  # idle | running | done | error
        self.message = ""
        self.done = 0
        self.total = 0

    def running(self) -> bool:
        return self.status == "running"

    def start(self, fn: Callable[..., None], *args: object) -> None:
        if self.running():
            raise RuntimeError(f"The {self.kind} is already running.")
        self.status, self.message, self.done, self.total = "running", "Starting...", 0, 0

        def wrapper() -> None:
            try:
                fn(self, *args)
                self.status = "done"
            except Exception as e:  # shown to the user as-is
                self.status = "error"
                self.message = str(e) or e.__class__.__name__

        threading.Thread(target=wrapper, daemon=True).start()

    def to_dict(self) -> dict:
        return {"status": self.status, "message": self.message,
                "done": self.done, "total": self.total}


def fetch(url: str, dest: Path, job: Job, headers: dict | None = None) -> None:
    """Download url to dest. A half-finished download (.part) is resumed."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    have = part.stat().st_size if part.exists() else 0
    h = {"User-Agent": "glm-host", **(headers or {})}
    if have:
        h["Range"] = f"bytes={have}-"
    with httpx.stream("GET", url, headers=h, follow_redirects=True,
                      timeout=httpx.Timeout(60, connect=20)) as r:
        if r.status_code == 416 and have:  # the .part file is already complete
            part.replace(dest)
            return
        if r.status_code in (401, 403):
            raise RuntimeError(f"Access denied for {url}. If the model is gated, put a Hugging Face token in data/config.json (hf_token).")
        if r.status_code == 404:
            raise RuntimeError(f"Not found: {url}")
        r.raise_for_status()
        if r.status_code == 200:  # server ignored the range: start over
            have = 0
        job.total = int(r.headers.get("content-length", 0)) + have
        job.done = have
        with open(part, "ab" if have else "wb") as f:
            for chunk in r.iter_bytes(1 << 20):
                f.write(chunk)
                job.done += len(chunk)
    part.replace(dest)
