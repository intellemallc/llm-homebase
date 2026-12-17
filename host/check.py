"""System check: what the model needs vs what this PC has."""

from __future__ import annotations

import platform
import shutil

from . import config, hardware, llama, modelstore, sizing

MIN_DRIVER = (551, 61)  # needed by the CUDA 12.4 build


def _gb(mb: float) -> str:
    return f"{mb / 1024:.1f} GB"


def current_estimate(cfg: dict, gpu: dict | None) -> dict:
    """Estimate for the settings; while the model runs, use the layers it really got."""
    running = llama.server.gpu_layers if llama.server.running() else None
    return sizing.estimate(cfg, gpu, running)


def run() -> dict:
    cfg = config.load()
    g = hardware.gpu()
    need = current_estimate(cfg, g)
    items: list[dict] = []

    def add(name: str, status: str, detail: str) -> None:
        items.append({"name": name, "status": status, "detail": detail})

    system = f"{platform.system()} {platform.release()} ({platform.machine()})"
    add("Operating system", "ok" if platform.system() == "Windows" else "warn",
        system if platform.system() == "Windows" else f"{system}. This host is made for Windows.")

    if not g or "error" in g:
        add("NVIDIA GPU", "fail", "No NVIDIA GPU or driver found: " + ((g or {}).get("error") or hardware.gpu_error()))
    else:
        add("NVIDIA GPU", "ok", g["name"])
        try:
            drv = tuple(int(x) for x in g["driver"].split(".")[:2])
        except ValueError:
            drv = (0, 0)
        add("NVIDIA driver", "ok" if drv >= MIN_DRIVER else "warn",
            f"{g['driver']}" + ("" if drv >= MIN_DRIVER else " - update to the latest driver from nvidia.com"))
        total = g["vram_total_mb"]
        split = (f"all {need['total_layers']} layers on the GPU" if need["full_gpu"] else
                 f"{need['gpu_layers']} of {need['total_layers']} layers on the GPU, the rest on the CPU")
        detail = f"needs about {_gb(need['vram_mb'])} of {_gb(total)} ({split})"
        if need["vram_mb"] > total:
            add("GPU memory (VRAM)", "fail", detail + '. Set "gpu_layers": -1 (automatic) in data/config.json.')
        elif not need["full_gpu"]:
            add("GPU memory (VRAM)", "warn", detail + ". The model is bigger than the GPU, so answers are slower.")
        elif need["vram_mb"] > total - 700:
            add("GPU memory (VRAM)", "warn", detail + ". Tight: close other GPU apps.")
        else:
            add("GPU memory (VRAM)", "ok", detail)

    r = hardware.ram()
    add("System memory (RAM)", "ok" if r["total_mb"] >= need["ram_mb"] + 4096 else
        "warn" if r["total_mb"] >= need["ram_mb"] else "fail",
        f"needs about {_gb(need['ram_mb'])}, this PC has {_gb(r['total_mb'])}")

    model, mmproj = modelstore.local_files(cfg)
    left = 0 if model else need["download_mb"]
    left += 0 if llama.find_server() else 600
    free = hardware.disk()["free_mb"]
    add("Free disk space", "ok" if free >= left + 2048 else "fail",
        f"{_gb(free)} free" + (f", {_gb(left)} still to download" if left else ""))

    exe = llama.find_server()
    add("llama.cpp", "ok" if exe else "fail",
        f"installed {cfg.get('llama_version') or ''}".strip() if exe else "not installed - click Install llama.cpp")

    if model:
        detail = f"{cfg['model_file']} ({_gb(cfg['model_size'] / sizing.MB)})"
        if cfg["vision"] != "off":
            detail += " + vision file" if mmproj else " (no vision file: images will not work)"
        add("Model files", "ok", detail)
    else:
        add("Model files", "fail", "not downloaded - click Download")

    st = llama.server.state
    busy = llama._port_busy(cfg["llama_port"])
    if busy and st not in ("ready", "starting"):
        add("Model port", "fail", f"port {cfg['llama_port']} is used by another program")
    else:
        add("Model port", "ok", f"port {cfg['llama_port']}" + (" (used by the model)" if busy else " is free"))

    add("ngrok", "ok" if shutil.which("ngrok") else "warn",
        "installed" if shutil.which("ngrok") else "not found - needed only for access from the internet")

    return {"items": items, "estimate": need}
