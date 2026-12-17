"""Live hardware readings: NVIDIA GPU (through NVML), RAM, CPU and disk."""

from __future__ import annotations

import shutil

import psutil

from . import config

try:
    import pynvml  # from the nvidia-ml-py package
except ImportError:  # pragma: no cover
    pynvml = None

MB = 1024 * 1024
_nvml_ok: bool | None = None
_nvml_error = ""


def _init() -> bool:
    global _nvml_ok, _nvml_error
    if _nvml_ok is None:
        if pynvml is None:
            _nvml_ok, _nvml_error = False, "nvidia-ml-py is not installed"
        else:
            try:
                pynvml.nvmlInit()
                _nvml_ok = True
            except Exception as e:
                _nvml_ok, _nvml_error = False, str(e)
    return bool(_nvml_ok)


def _text(v: object) -> str:
    return v.decode() if isinstance(v, bytes) else str(v)


def gpu_error() -> str:
    _init()
    return _nvml_error


def gpu() -> dict | None:
    """First NVIDIA GPU, or None when there is no NVIDIA driver."""
    if not _init():
        return None
    try:
        h = pynvml.nvmlDeviceGetHandleByIndex(0)
        mem = pynvml.nvmlDeviceGetMemoryInfo(h)
        info = {
            "name": _text(pynvml.nvmlDeviceGetName(h)),
            "driver": _text(pynvml.nvmlSystemGetDriverVersion()),
            "vram_total_mb": mem.total // MB,
            "vram_used_mb": mem.used // MB,
            "util": None, "temp": None, "power_w": None,
        }
        try:
            info["util"] = pynvml.nvmlDeviceGetUtilizationRates(h).gpu
        except Exception:
            pass
        try:
            info["temp"] = pynvml.nvmlDeviceGetTemperature(h, pynvml.NVML_TEMPERATURE_GPU)
        except Exception:
            pass
        try:
            info["power_w"] = round(pynvml.nvmlDeviceGetPowerUsage(h) / 1000)
        except Exception:
            pass
        return info
    except Exception as e:
        return {"error": str(e)}


def vram_used_mb() -> int | None:
    """GPU memory in use right now (whole GPU), cheap enough to call several times a second."""
    if not _init():
        return None
    try:
        return pynvml.nvmlDeviceGetMemoryInfo(pynvml.nvmlDeviceGetHandleByIndex(0)).used // MB
    except Exception:
        return None


def ram() -> dict:
    vm = psutil.virtual_memory()
    return {"total_mb": vm.total // MB, "used_mb": (vm.total - vm.available) // MB}


def disk() -> dict:
    du = shutil.disk_usage(config.ROOT)
    return {"total_mb": du.total // MB, "free_mb": du.free // MB}


def snapshot() -> dict:
    return {
        "gpu": gpu(),
        "ram": ram(),
        "cpu": {"percent": psutil.cpu_percent(interval=None), "count": psutil.cpu_count()},
        "disk": disk(),
    }
