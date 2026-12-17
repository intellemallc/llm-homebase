"""Pick and download the model's GGUF files from Hugging Face."""

from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import quote

import httpx

from . import config
from .jobs import Job, fetch

HF = "https://huggingface.co"
QUANT_RE = re.compile(r"((?:UD-)?(?:IQ\d_[A-Z0-9]+|Q\d_K_(?:XL|[SML])|Q\d_K|Q\d_\d|BF16|F16|F32|MXFP4))", re.I)


def _headers() -> dict:
    token = config.load().get("hf_token")
    return {"Authorization": f"Bearer {token}"} if token else {}


def model_dir(repo: str) -> Path:
    return config.MODELS / repo.replace("/", "__")


def list_ggufs(repo: str) -> list[dict]:
    """Every .gguf file in the repo with its size in bytes."""
    r = httpx.get(f"{HF}/api/models/{repo}/tree/main", params={"recursive": "true"},
                  headers=_headers(), timeout=30, follow_redirects=True)
    if r.status_code in (401, 403):
        raise RuntimeError(f"Hugging Face refused access to {repo}. Add hf_token in data/config.json if the model is gated.")
    if r.status_code == 404:
        raise RuntimeError(f"Repo {repo} was not found on Hugging Face.")
    r.raise_for_status()
    out = []
    for f in r.json():
        name = f.get("path", "")
        if f.get("type") == "file" and name.lower().endswith(".gguf"):
            size = (f.get("lfs") or {}).get("size") or f.get("size") or 0
            out.append({"name": name, "size": size, "mmproj": "mmproj" in name.lower()})
    return out


def quant_of(name: str) -> str:
    m = QUANT_RE.search(Path(name).name)
    return m.group(1).upper() if m else Path(name).stem


def pick(files: list[dict], quant: str) -> tuple[dict, dict | None]:
    models = [f for f in files if not f["mmproj"]]
    main = next((f for f in models if quant_of(f["name"]) == quant.upper()), None)
    if main is None:
        have = ", ".join(sorted({quant_of(f["name"]) for f in models})) or "none"
        raise RuntimeError(f"No {quant} file in this repo. Available: {have}.")
    projs = [f for f in files if f["mmproj"]]
    # Unquantized model: unquantized vision file. Otherwise the smallest good one.
    if quant.upper() in ("BF16", "F16", "F32"):
        order = ["BF16", "F16", "Q8_0", "F32"]
    else:
        order = ["Q8_0", "F16", "BF16", "F32"]

    def rank(f: dict) -> int:
        q = quant_of(f["name"])
        return order.index(q) if q in order else len(order)

    return main, (min(projs, key=rank) if projs else None)


def local_files(cfg: dict) -> tuple[Path | None, Path | None]:
    """Paths of the downloaded model and vision file (None if missing)."""
    d = model_dir(cfg["repo"])
    model = d / cfg["model_file"] if cfg.get("model_file") else None
    mmproj = d / cfg["mmproj_file"] if cfg.get("mmproj_file") else None
    return (model if model and model.is_file() else None,
            mmproj if mmproj and mmproj.is_file() else None)


def download(job: Job, quant: str) -> None:
    repo = config.load()["repo"]
    job.message = "Reading the file list from Hugging Face..."
    main, mmproj = pick(list_ggufs(repo), quant)
    todo = [main] + ([mmproj] if mmproj else [])
    for i, f in enumerate(todo, 1):
        dest = model_dir(repo) / Path(f["name"]).name
        if dest.is_file() and dest.stat().st_size == f["size"]:
            continue
        job.message = f"Downloading {dest.name} ({i} of {len(todo)})"
        url = f"{HF}/{repo}/resolve/main/{quote(f['name'], safe='/')}"
        fetch(url, dest, job, _headers())
    config.update(
        quant=quant.upper(),
        model_file=Path(main["name"]).name, model_size=main["size"],
        mmproj_file=Path(mmproj["name"]).name if mmproj else "",
        mmproj_size=mmproj["size"] if mmproj else 0,
    )
    job.message = f"Downloaded {Path(main['name']).name}" + (" and the vision file" if mmproj else "") + "."
