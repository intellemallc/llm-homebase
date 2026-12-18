"""Install llama.cpp (Windows CUDA build) and run llama-server for the one model."""

from __future__ import annotations

import os
import re
import shlex
import shutil
import socket
import subprocess
import threading
import time
import zipfile
from pathlib import Path

import httpx
import psutil

from . import config, hardware, modelstore, sizing
from .jobs import Job, fetch

RELEASE_API = "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest"
LLAMA_DIR = config.BIN / "llama"
PID_FILE = config.DATA / "llama-server.pid"
LOG_FILE = config.DATA / "llama-server.log"


# ---------- install ----------

def find_server() -> Path | None:
    own = config.load().get("llama_server_path")
    if own and Path(own).is_file():
        return Path(own)
    if LLAMA_DIR.exists():
        for name in ("llama-server.exe", "llama-server"):
            for p in LLAMA_DIR.rglob(name):
                return p
    return None


def _pick_assets(assets: list[dict]) -> tuple[dict, dict | None, str]:
    """The Windows CUDA zip (CUDA 12 preferred: works with more drivers) and its runtime DLLs."""
    found = []
    for a in assets:
        m = re.match(r"^llama-b\d+-bin-win-cuda-(\d+)\.(\d+)-x64\.zip$", a.get("name", ""))
        if m:
            major, minor = int(m.group(1)), int(m.group(2))
            found.append(((major == 12, major, minor), f"{major}.{minor}", a))
    if not found:
        raise RuntimeError("The latest llama.cpp release has no Windows CUDA build. "
                           "Download one from github.com/ggml-org/llama.cpp/releases by hand "
                           "and set llama_server_path in data/config.json.")
    found.sort(key=lambda x: x[0], reverse=True)
    _, ver, main = found[0]
    cudart = next((a for a in assets if a.get("name") == f"cudart-llama-bin-win-cuda-{ver}-x64.zip"), None)
    return main, cudart, ver


def install(job: Job) -> None:
    if server.running():
        raise RuntimeError("Stop the model before reinstalling llama.cpp.")
    job.message = "Looking up the latest llama.cpp release..."
    r = httpx.get(RELEASE_API, headers={"Accept": "application/vnd.github+json", "User-Agent": "glm-host"},
                  timeout=30, follow_redirects=True)
    r.raise_for_status()
    release = r.json()
    main, cudart, cuda = _pick_assets(release.get("assets", []))
    files = [main] + ([cudart] if cudart else [])
    tmp = config.BIN / "_download"
    for i, a in enumerate(files, 1):
        job.message = f"Downloading {a['name']} ({i} of {len(files)})"
        fetch(a["browser_download_url"], tmp / a["name"], job)
    job.message = "Unpacking..."
    if LLAMA_DIR.exists():
        shutil.rmtree(LLAMA_DIR)
    LLAMA_DIR.mkdir(parents=True)
    for a in files:
        with zipfile.ZipFile(tmp / a["name"]) as z:
            z.extractall(LLAMA_DIR)
    shutil.rmtree(tmp, ignore_errors=True)
    if not find_server():
        raise RuntimeError("llama-server.exe was not found in the downloaded zip.")
    tag = release.get("tag_name", "")
    config.update(llama_version=f"{tag} (CUDA {cuda})")
    job.message = f"Installed llama.cpp {tag} (CUDA {cuda})."


# ---------- failures in plain English ----------

HINTS = [
    (r"out of memory|cudaMalloc failed|failed to allocate|unable to allocate",
     "Not enough GPU memory (VRAM). Close games and other GPU apps, then Restart. If it still fails, "
     "in data/config.json set gpu_layers a few below the number shown on the Dashboard, or lower ctx to 4096."),
    (r"no CUDA-capable device|ggml_cuda_init: failed|driver version is insufficient",
     "CUDA could not start. Update the NVIDIA driver to the latest version and restart the PC."),
    (r"unknown model architecture|unknown architecture",
     "This llama.cpp version is too old for the model. Click Reinstall / update llama.cpp in Setup."),
    (r"failed to load (?:multimodal|mmproj|clip|vision)|clip_init: failed|mtmd_init.*fail",
     "The vision file (mmproj) failed to load. Set \"vision\": \"off\" in data/config.json and restart the host."),
    (r"couldn't bind|address already in use|bind failed|error while attempting to bind",
     "The model port is already used by another program. Close it or change llama_port in data/config.json."),
    (r"failed to load model|error loading model|invalid magic",
     "The model file could not be loaded. It may be incomplete: delete it from the models folder and download again."),
]
EXIT_CODES = {
    3221225781: "A DLL is missing (0xC0000135). Click Reinstall llama.cpp; if it still fails, "
                "install the Microsoft Visual C++ Redistributable (x64) and update the NVIDIA driver.",
    3221225501: "This CPU does not support an instruction llama.cpp needs (0xC000001D).",
}


def tail(n: int = 200) -> list[str]:
    try:
        with open(LOG_FILE, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 256 * 1024))
            data = f.read().decode("utf-8", "replace")
    except OSError:
        return []
    return data.splitlines()[-n:]


def explain(lines: list[str], code: int | None) -> str:
    if code in EXIT_CODES:
        return EXIT_CODES[code]
    lines = [l for l in lines if not l.startswith("$ ")]  # skip the command line we wrote
    text = "\n".join(lines[-300:])
    for pattern, hint in HINTS:
        if re.search(pattern, text, re.I):
            return hint
    last = next((l.strip() for l in reversed(lines) if l.strip()), "")
    return f"llama-server stopped (exit code {code}). Last log line: {last[:300]}" if last else \
           f"llama-server stopped (exit code {code}). See the Logs tab."


# ---------- did the model really go on the GPU? ----------

OFFLOAD_RE = re.compile(r"offloaded (\d+)/(\d+) layers to GPU")
CUDA_OK_RE = re.compile(r"ggml_cuda_init: found [1-9]|using device CUDA\d|loaded CUDA backend", re.I)
CUDA_BAD_RE = re.compile(r"no usable GPU found|ggml_cuda_init: failed|failed to initialize CUDA|"
                         r"CUDA driver version is insufficient|no CUDA-capable device", re.I)


def gpu_report(lines: list[str], planned: int) -> dict:
    """What llama.cpp itself says about the GPU once the model is loaded.

    llama.cpp does not stop when CUDA fails: it quietly runs everything on the CPU, so the
    only sign is in its log. This turns that into a plain warning for the Dashboard.
    """
    text = "\n".join(lines)
    found = OFFLOAD_RE.findall(text)
    offloaded = [int(found[-1][0]), int(found[-1][1])] if found else None
    cuda_ok = bool(CUDA_OK_RE.search(text))
    bad = CUDA_BAD_RE.search(text)
    warning = ""
    if bad or (not cuda_ok and planned > 0):
        warning = ("llama.cpp could not use the NVIDIA GPU, so the whole model runs on the CPU from RAM "
                   "(that is why RAM is high and VRAM is almost empty). Fix: update the NVIDIA driver and restart "
                   "the PC, then Setup → Reinstall llama.cpp, then Restart the model."
                   + (f" llama.cpp said: \"{bad.group(0)}\"." if bad else ""))
    elif offloaded and offloaded[0] == 0:
        warning = ("No layers went to the GPU, so the whole model runs on the CPU from RAM. "
                   + ("The GPU did not have enough free VRAM when the model started: close games and other GPU apps "
                      "and click Restart. If it stays at 0, set \"gpu_layers\": 14 in data\\config.json."
                      if planned == 0 else "Check data\\llama-server.log for the reason."))
    return {"offloaded": offloaded, "cuda": cuda_ok, "warning": warning}


# ---------- the server process ----------

def _port_busy(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def kill_stale() -> None:
    """Kill a llama-server left behind when the host window was closed."""
    try:
        pid = int(PID_FILE.read_text().strip())
    except (OSError, ValueError):
        return
    try:
        p = psutil.Process(pid)
        if "llama-server" in p.name().lower():
            p.kill()
            p.wait(5)
    except psutil.Error:
        pass
    PID_FILE.unlink(missing_ok=True)


def build_args(cfg: dict) -> tuple[list[str], int]:
    """The llama-server command line, and the GPU layers it uses."""
    exe = find_server()
    if not exe:
        raise RuntimeError("llama.cpp is not installed yet. Go to Setup and click Install llama.cpp.")
    model, mmproj = modelstore.local_files(cfg)
    if not model:
        raise RuntimeError("The model is not downloaded yet. Go to Setup and click Download.")
    ngl = sizing.layers(cfg, hardware.gpu())  # -1 in the settings = as many as fit right now
    args = [str(exe), "-m", str(model), "--alias", cfg["alias"],
            "--host", "127.0.0.1", "--port", str(cfg["llama_port"]),
            "-c", str(cfg["ctx"]), "-ngl", str(ngl),
            "--parallel", str(cfg["parallel"]), "--jinja"]
    if mmproj and cfg["vision"] != "off":
        args += ["--mmproj", str(mmproj)]
        if cfg["vision"] == "cpu":
            args.append("--no-mmproj-offload")
    if cfg.get("extra_args", "").strip():
        args += shlex.split(cfg["extra_args"], posix=False)
    return args, ngl


class Server:
    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.state = "stopped"  # stopped | starting | ready | stopping | error
        self.error = ""
        self.started_at = 0.0
        self.ready_at = 0.0
        self.command = ""
        self.gpu_layers: int | None = None
        self.gpu: dict = {}  # gpu_report() once the model is loaded
        self.quant = ""      # the version (BF16, Q8_0, ...) the running process loaded
        self._ps: psutil.Process | None = None
        self._lock = threading.Lock()

    def running(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def ram_mb(self) -> int | None:
        """RAM used by llama-server right now (its working set), or None when it isn't running."""
        proc = self.proc
        if proc is None or proc.poll() is not None:
            return None
        try:
            if self._ps is None or self._ps.pid != proc.pid:
                self._ps = psutil.Process(proc.pid)
            return self._ps.memory_info().rss // (1024 * 1024)
        except psutil.Error:
            return None

    def status(self) -> dict:
        return {"state": self.state, "error": self.error, "pid": self.proc.pid if self.running() else None,
                "started_at": self.started_at, "ready_at": self.ready_at, "command": self.command,
                "gpu_layers": self.gpu_layers if self.running() else None,
                "quant": self.quant if self.running() else "",
                "offloaded": self.gpu.get("offloaded") if self.running() else None,
                "gpu_warning": self.gpu.get("warning", "") if self.running() else ""}

    def start(self) -> None:
        with self._lock:
            if self.running():
                return
            cfg = config.load()
            kill_stale()
            args, ngl = build_args(cfg)  # after kill_stale, so free VRAM is measured correctly
            if _port_busy(cfg["llama_port"]):
                raise RuntimeError(f"Port {cfg['llama_port']} is already in use by another program. "
                                   "Close it or change llama_port in data/config.json.")
            config.DATA.mkdir(parents=True, exist_ok=True)
            if LOG_FILE.exists():
                LOG_FILE.replace(LOG_FILE.with_suffix(".prev.log"))
            flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            with open(LOG_FILE, "wb") as log:
                log.write(("$ " + subprocess.list2cmdline(args) + "\n\n").encode())
                log.flush()
                self.proc = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT,
                                             stdin=subprocess.DEVNULL, cwd=str(Path(args[0]).parent),
                                             creationflags=flags)
            PID_FILE.write_text(str(self.proc.pid))
            self.state, self.error, self.gpu = "starting", "", {}
            self.started_at, self.ready_at = time.time(), 0.0
            self.command = subprocess.list2cmdline(args)
            self.gpu_layers = ngl
            self.quant = str(cfg["quant"]).upper()
            threading.Thread(target=self._watch, args=(self.proc, cfg["llama_port"]), daemon=True).start()

    def _watch(self, proc: subprocess.Popen, port: int) -> None:
        url = f"http://127.0.0.1:{port}/health"
        while proc.poll() is None:
            if self.state == "starting":
                try:
                    if httpx.get(url, timeout=2).status_code == 200:
                        self.gpu = gpu_report(tail(3000), self.gpu_layers or 0)
                        self.state, self.ready_at = "ready", time.time()
                except httpx.HTTPError:
                    pass
            time.sleep(1)
        if self.proc is proc and self.state in ("starting", "ready"):
            self.state = "error"
            self.error = explain(tail(300), proc.returncode)
            PID_FILE.unlink(missing_ok=True)

    def stop(self) -> None:
        with self._lock:
            proc = self.proc
            if proc is None:
                self.state, self.error = "stopped", ""
                return
            self.state = "stopping"
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(5)
            self.proc = None
            self.state, self.error = "stopped", ""
            PID_FILE.unlink(missing_ok=True)


server = Server()
