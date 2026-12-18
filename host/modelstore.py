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
UNQUANTIZED = ("BF16", "F16", "F32")
# The versions offered on the Setup page. Any other quant in the repo still works through
# "quant" in data/config.json. GGUF has no FP8: Q8_0 is its 8-bit format.
CHOICES = [
    {"quant": "BF16", "label": "BF16, original", "note": "Unquantized. Best quality, slowest on an 8 GB GPU.", "gb": 17.5},
    {"quant": "Q8_0", "label": "Q8_0, 8-bit", "note": "Almost the same quality as BF16, about 2-3x faster.", "gb": 9.3},
    {"quant": "Q6_K", "label": "Q6_K, 6-bit", "note": "Very close to Q8_0, smaller.", "gb": 7.7},
    {"quant": "Q4_K_M", "label": "Q4_K_M, 4-bit", "note": "Fits fully on an 8 GB GPU. Fastest, a little lower quality.", "gb": 5.7},
]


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
    return main, _pick_mmproj([f for f in files if f["mmproj"]], quant)


def _mmproj_order(quant: str) -> list[str]:
    # Unquantized model: unquantized vision file. Otherwise the smallest good one.
    return ["BF16", "F16", "Q8_0", "F32"] if quant.upper() in UNQUANTIZED else ["Q8_0", "F16", "BF16", "F32"]


def _pick_mmproj(projs: list[dict], quant: str, have: set[str] = frozenset()) -> dict | None:
    """The vision file to use. One already on disk (names in have) wins, so switching
    versions does not download a second, near-identical vision file."""
    order = _mmproj_order(quant)

    def rank(f: dict) -> tuple[int, int]:
        q = quant_of(f["name"])
        return (0 if Path(f["name"]).name in have else 1, order.index(q) if q in order else len(order))

    usable = [f for f in projs if quant_of(f["name"]) != "F32"] or projs
    return min(usable, key=rank) if usable else None


def local_files(cfg: dict) -> tuple[Path | None, Path | None]:
    """Paths of the downloaded model and vision file (None if missing)."""
    d = model_dir(cfg["repo"])
    model = d / cfg["model_file"] if cfg.get("model_file") else None
    mmproj = d / cfg["mmproj_file"] if cfg.get("mmproj_file") else None
    return (model if model and model.is_file() else None,
            mmproj if mmproj and mmproj.is_file() else None)


def _on_disk(repo: str) -> list[dict]:
    d = model_dir(repo)
    if not d.is_dir():
        return []
    return [{"name": f.name, "size": f.stat().st_size, "mmproj": "mmproj" in f.name.lower()}
            for f in d.glob("*.gguf") if f.is_file()]


def local_set(repo: str, quant: str) -> tuple[dict | None, dict | None]:
    """The downloaded model file for this quant and the vision file to use with it."""
    files = _on_disk(repo)
    main = next((f for f in files if not f["mmproj"] and quant_of(f["name"]) == quant.upper()), None)
    return main, _pick_mmproj([f for f in files if f["mmproj"]], quant)


def choices(cfg: dict) -> list[dict]:
    """The versions for the Setup page, with which are downloaded and which is selected."""
    offered = list(CHOICES)
    if not any(c["quant"] == cfg["quant"].upper() for c in offered):
        offered.append({"quant": cfg["quant"].upper(), "label": cfg["quant"].upper(), "note": "Set in config.json.", "gb": 0})
    out = []
    for c in offered:
        main, _ = local_set(cfg["repo"], c["quant"])
        out.append({**c, "downloaded": bool(main), "size": main["size"] if main else int(c["gb"] * 1024 ** 3),
                    "file": main["name"] if main else "", "selected": c["quant"] == cfg["quant"].upper()})
    return out


def use(quant: str) -> dict:
    """Switch to a version that is already downloaded. Returns the new settings."""
    repo = config.load()["repo"]
    main, mmproj = local_set(repo, quant)
    if not main:
        raise RuntimeError(f"{quant.upper()} is not downloaded yet. Download it first.")
    return config.update(quant=quant.upper(), model_file=main["name"], model_size=main["size"],
                         mmproj_file=mmproj["name"] if mmproj else "", mmproj_size=mmproj["size"] if mmproj else 0)


def download(job: Job, quant: str) -> None:
    repo = config.load()["repo"]
    job.message = "Reading the file list from Hugging Face..."
    files = list_ggufs(repo)
    main, _ = pick(files, quant)
    have = {f["name"] for f in _on_disk(repo)}
    mmproj = _pick_mmproj([f for f in files if f["mmproj"]], quant, have)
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
