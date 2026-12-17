"""How much of the model fits on the GPU, and how much memory it needs.

GLM-4.6V-Flash has 40 text layers. The unquantized BF16 file is 17.5 GB, so on an 8 GB card
only part of it fits: llama.cpp puts that many layers on the GPU and runs the rest on the CPU.
"""

from __future__ import annotations

GB = 1024 ** 3
MB = 1024 ** 2
LAYERS = 40
KV_BYTES_PER_TOKEN = 40 * 1024  # 40 layers x 2 KV heads x 128 dims x (K+V) x 2 bytes
LAYER_SHARE = 0.86              # part of the file that is the 40 layers (the rest: embeddings + output)
RESERVE_MB = 500                # head-room left free on the GPU
COMPUTE_MB = 600                # llama.cpp work buffers on the GPU
UNQUANTIZED = {"BF16", "F16", "F32"}
GUESS = {"BF16": 17.5, "F16": 17.5, "Q8_0": 9.3, "Q6_K": 7.7, "Q5_K_M": 6.6, "Q4_K_M": 5.7}


def sizes(cfg: dict) -> tuple[float, float, bool]:
    """(model bytes, vision-file bytes, exact?). Guessed from the quant until downloaded."""
    quant = str(cfg.get("quant", "")).upper()
    model = cfg.get("model_size") or GUESS.get(quant, 6.0) * GB
    mmproj = cfg.get("mmproj_size") or (1.7 if quant in UNQUANTIZED else 0.9) * GB
    return float(model), float(mmproj if cfg.get("vision") != "off" else 0), bool(cfg.get("model_size"))


def auto_layers(cfg: dict, vram_total_mb: int, vram_used_mb: int) -> int:
    """As many layers as fit in the VRAM that is free right now (99 = all of them)."""
    model, mmproj, _ = sizes(cfg)
    budget = (vram_total_mb - vram_used_mb - RESERVE_MB - COMPUTE_MB) * MB
    budget -= int(cfg["ctx"]) * KV_BYTES_PER_TOKEN
    if cfg.get("vision") == "gpu":
        budget -= mmproj
    if budget >= model * 0.95:
        return 99
    per_layer = model * LAYER_SHARE / LAYERS
    return max(0, min(LAYERS, int(budget // per_layer)))


def layers(cfg: dict, gpu: dict | None) -> int:
    """The -ngl value: the setting, or the automatic one when the setting is -1."""
    if int(cfg["gpu_layers"]) >= 0:
        return int(cfg["gpu_layers"])
    if not gpu or "error" in gpu:
        return 0
    return auto_layers(cfg, gpu["vram_total_mb"], gpu["vram_used_mb"])


def estimate(cfg: dict, gpu: dict | None, running_layers: int | None = None) -> dict:
    """Memory needed with these settings, in MB. Real use is shown live on the Dashboard."""
    model, mmproj, exact = sizes(cfg)
    n = running_layers if running_layers is not None else layers(cfg, gpu)
    on_gpu = min(n, LAYERS) / LAYERS
    full = n >= LAYERS
    gpu_bytes = model * LAYER_SHARE * on_gpu + (model * 0.07 if full else 0)
    vram = gpu_bytes + int(cfg["ctx"]) * KV_BYTES_PER_TOKEN + COMPUTE_MB * MB \
        + (mmproj if cfg.get("vision") == "gpu" else 0)
    ram = 1.5 * GB + (model - gpu_bytes) + (mmproj if cfg.get("vision") == "cpu" else 0)
    return {"vram_mb": round(vram / MB), "ram_mb": round(ram / MB),
            "download_mb": round((model + mmproj) / MB), "exact": exact,
            "gpu_layers": min(n, LAYERS), "total_layers": LAYERS, "full_gpu": full,
            "auto": int(cfg["gpu_layers"]) < 0}
