"""Settings, saved in data/config.json. Created with defaults on first run."""

from __future__ import annotations

import json
import secrets
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
MODELS = ROOT / "models"
BIN = ROOT / "bin"
CONFIG_FILE = DATA / "config.json"

DEFAULTS: dict = {
    # Where the control page and API listen. Keep 127.0.0.1: ngrok reaches it locally,
    # and nothing else on the network can.
    "host": "127.0.0.1",
    "panel_port": 8998,
    # llama-server runs behind the gateway on this port, on 127.0.0.1 only.
    "llama_port": 8999,
    # The model. Files are picked from this Hugging Face repo by quant name.
    # BF16 = the original, unquantized weights (17.5 GB) + a 1.7 GB vision file.
    "repo": "unsloth/GLM-4.6V-Flash-GGUF",
    "quant": "BF16",
    "alias": "glm-4.6v-flash",
    "model_file": "",
    "model_size": 0,
    "mmproj_file": "",
    "mmproj_size": 0,
    # llama-server options.
    "ctx": 8192,          # context size in tokens
    "gpu_layers": -1,     # -1 = automatic: as many layers as fit in VRAM; 99 = all of them
    "vision": "cpu",      # off | cpu | gpu  (where the image encoder runs)
    "parallel": 1,        # requests handled at the same time (context is split between them)
    "extra_args": "",     # any other llama-server flags
    # Behaviour.
    "autostart": True,    # load the model when the host starts
    "open_browser": True, # open the control page when the host starts
    "api_key": "",        # generated on first run
    "hf_token": "",       # only needed for gated models
    "llama_server_path": "",  # use your own llama-server.exe instead of the installed one
    "llama_version": "",
}

_lock = threading.Lock()
_cfg: dict | None = None


def new_key() -> str:
    return "sk-glm-" + secrets.token_urlsafe(24)


def _write(cfg: dict) -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = CONFIG_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    tmp.replace(CONFIG_FILE)


def load() -> dict:
    """Return a copy of the settings (read from disk once)."""
    global _cfg
    with _lock:
        if _cfg is None:
            cfg = dict(DEFAULTS)
            if CONFIG_FILE.exists():
                try:
                    cfg.update(json.loads(CONFIG_FILE.read_text(encoding="utf-8")))
                except (OSError, ValueError):
                    pass
            if not cfg.get("api_key"):
                cfg["api_key"] = new_key()
            _cfg = cfg
            _write(cfg)
        return dict(_cfg)


def update(**changes: object) -> dict:
    load()
    with _lock:
        assert _cfg is not None
        _cfg.update(changes)
        _write(_cfg)
        return dict(_cfg)
