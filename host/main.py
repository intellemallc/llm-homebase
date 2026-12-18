"""The web app: control page (/ and /api, host PC only) and the OpenAI-compatible API (/v1)."""

from __future__ import annotations

import asyncio
import codecs
import json
import re
import secrets
import shutil
import time
from contextlib import asynccontextmanager
from typing import AsyncIterator

import httpx
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse
from starlette.types import Receive, Scope, Send

from . import __version__, check, config, hardware, llama, metrics, modelstore
from .jobs import Job

UI = config.ROOT / "ui"
UI_FILES = {"app.js": "text/javascript", "style.css": "text/css"}
LOGGED = {"chat/completions", "completions"}  # model calls that go in the request log
server = llama.server
install_job = Job("llama.cpp install")
download_job = Job("model download")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    cfg = config.load()
    metrics.init()
    llama.kill_stale()
    app.state.http = httpx.AsyncClient(timeout=httpx.Timeout(None, connect=10))
    if cfg["autostart"] and llama.find_server() and modelstore.local_files(cfg)[0]:
        try:
            server.start()
        except RuntimeError as e:
            server.state, server.error = "error", str(e)
    yield
    await app.state.http.aclose()
    server.stop()


app = FastAPI(title="GLM host", version=__version__, lifespan=lifespan)


class V1Cors(CORSMiddleware):
    """Let browser apps on other sites call /v1. The control page (/ and /api) gets no CORS."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"].startswith("/v1"):
            await super().__call__(scope, receive, send)
        else:
            await self.app(scope, receive, send)


app.add_middleware(V1Cors, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"], max_age=600)


# ---------- who is calling ----------

def forwarded(request: Request) -> bool:
    """True when the request came through ngrok or another proxy."""
    h = request.headers
    return "x-forwarded-for" in h or "x-forwarded-host" in h or "forwarded" in h


def is_local(request: Request) -> bool:
    """True only for a browser or app on this PC (not through ngrok)."""
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1") or forwarded(request):
        return False
    name = request.headers.get("host", "").rsplit(":", 1)[0].strip("[]").lower()
    return name in ("127.0.0.1", "localhost", "::1")


def client_ip(request: Request) -> str:
    xff = request.headers.get("x-forwarded-for", "")
    return xff.split(",")[0].strip() if xff else (request.client.host if request.client else "")


def local_only(request: Request) -> None:
    if not is_local(request):
        raise HTTPException(403, "The control page only opens on the host PC itself.")


def key_ok(request: Request) -> bool:
    if is_local(request):
        return True
    auth = request.headers.get("authorization", "")
    given = auth[7:].strip() if auth.lower().startswith("bearer ") else request.headers.get("x-api-key", "")
    return secrets.compare_digest(given.encode(), config.load()["api_key"].encode())


# ---------- control page ----------

@app.get("/", dependencies=[Depends(local_only)], include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(UI / "index.html", headers={"Cache-Control": "no-store"})


@app.get("/ui/{name}", dependencies=[Depends(local_only)], include_in_schema=False)
def ui_file(name: str) -> FileResponse:
    if name not in UI_FILES:
        raise HTTPException(404)
    return FileResponse(UI / name, media_type=UI_FILES[name], headers={"Cache-Control": "no-store"})


api = APIRouter(prefix="/api", dependencies=[Depends(local_only)])


def public_config(cfg: dict) -> dict:
    out = dict(cfg)
    out["hf_token"] = "set" if cfg.get("hf_token") else ""
    return out


@api.get("/state")
def state():
    cfg = config.load()
    model, mmproj = modelstore.local_files(cfg)
    hw = hardware.snapshot()
    hw["model_ram_mb"] = server.ram_mb()
    return {
        "config": public_config(cfg),
        "server": server.status(),
        "install": install_job.to_dict(),
        "download": download_job.to_dict(),
        "llama": {"installed": bool(llama.find_server()), "version": cfg.get("llama_version", "")},
        "model": {"downloaded": bool(model), "file": cfg["model_file"], "size": cfg["model_size"],
                  "quant": cfg["quant"], "vision_file": bool(mmproj)},
        "quants": modelstore.choices(cfg),
        "estimate": check.current_estimate(cfg, hw["gpu"]),
        "hardware": hw,
    }


@api.get("/check")
def system_check():
    return check.run()


@api.post("/llama/install")
def install_llama():
    try:
        install_job.start(llama.install)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return {"ok": True}


async def _quant_arg(request: Request) -> str:
    """The "quant" in the JSON body, or the selected one when the body has none."""
    try:
        body = await request.json()
    except ValueError:
        body = {}
    quant = str((body or {}).get("quant") or config.load()["quant"]).strip().upper() if isinstance(body, dict) else ""
    if not re.fullmatch(r"[A-Z0-9_]{2,20}", quant):
        raise HTTPException(400, "Unknown model version.")
    return quant


@api.post("/model/download")
async def model_download(request: Request):
    """Download a version of the model (body {"quant": "Q8_0"}; default: the selected one).
    When it finishes, that version is selected; Restart loads it."""
    quant = await _quant_arg(request)
    try:
        download_job.start(modelstore.download, quant)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return {"ok": True}


@api.post("/model/use")
async def model_use(request: Request):
    """Switch to a version that is already downloaded, and reload the model if it is running."""
    quant = await _quant_arg(request)
    if download_job.status == "running":
        raise HTTPException(409, "Wait for the download to finish first.")
    try:
        modelstore.use(quant)
    except RuntimeError as e:
        raise HTTPException(400, str(e))
    restarted = server.running() and server.quant != quant
    if restarted:
        await asyncio.to_thread(server.stop)
        try:
            await asyncio.to_thread(server.start)
        except RuntimeError as e:
            raise HTTPException(400, str(e))
    return {"ok": True, "quant": quant, "restarted": restarted}


@api.post("/server/start")
def server_start():
    try:
        server.start()
    except RuntimeError as e:
        raise HTTPException(400, str(e))
    return server.status()


@api.post("/server/stop")
def server_stop():
    server.stop()
    return server.status()


@api.post("/server/restart")
def server_restart():
    server.stop()
    return server_start()


@api.post("/apikey")
def regenerate_key():
    return {"api_key": config.update(api_key=config.new_key())["api_key"]}


@api.get("/metrics")
def get_metrics(limit: int = 100):
    return {"summary": metrics.summary(), "recent": metrics.recent(min(max(limit, 1), 1000))}


@api.get("/metrics.csv")
def metrics_csv():
    name = time.strftime("requests-%Y%m%d-%H%M.csv")
    return PlainTextResponse(metrics.export_csv(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{name}"'})


@api.post("/metrics/clear")
def metrics_clear():
    metrics.clear()
    return {"ok": True}


async def _ngrok_tunnel(http: httpx.AsyncClient, port: int) -> tuple[str | None, str]:
    """The public https URL of the ngrok tunnel (preferably the one to this port) and the address
    it forwards to, read from the ngrok agent on this PC."""
    try:
        r = await http.get("http://127.0.0.1:4040/api/tunnels", timeout=1.5)
        tunnels = r.json().get("tunnels", [])
        mine = [t for t in tunnels if str(t.get("config", {}).get("addr", "")).rstrip("/").endswith(":" + str(port))]
        for t in mine or tunnels:
            if str(t.get("public_url", "")).startswith("https://"):
                return t["public_url"], str(t.get("config", {}).get("addr", ""))
    except (httpx.HTTPError, ValueError, AttributeError):
        pass
    return None, ""


@api.get("/ngrok")
async def ngrok(request: Request):
    """The public ngrok URL, read from the ngrok agent running on this PC."""
    port = config.load()["panel_port"]
    url, addr = await _ngrok_tunnel(request.app.state.http, port)
    return {"installed": bool(shutil.which("ngrok")), "url": url, "addr": addr,
            "port_ok": not url or addr.rstrip("/").endswith(":" + str(port))}


TEST_PATH = re.compile(r"v1/[A-Za-z0-9_./-]*")
SHOWN_HEADERS = ("content-type", "content-length", "date", "server")


@api.post("/apitest")
async def api_test(request: Request):
    """Send one request to /v1 the way an outside app would, and report what came back.

    target "public" goes out to the ngrok URL and back in through the tunnel, so it tests
    the whole path (internet, ngrok, API key). target "local" calls this PC directly.
    """
    try:
        req = await request.json()
    except ValueError:
        raise HTTPException(400, "The request body is not valid JSON.")
    if not isinstance(req, dict):
        raise HTTPException(400, "Send a JSON object.")
    cfg = config.load()
    http: httpx.AsyncClient = request.app.state.http
    if req.get("target", "public") == "public":
        base, _ = await _ngrok_tunnel(http, cfg["panel_port"])
        if not base:
            raise HTTPException(400, f"ngrok is not running. Start it with: ngrok http {cfg['panel_port']}")
    else:
        base = f"http://127.0.0.1:{cfg['panel_port']}"
    path = str(req.get("path", "")).strip().lstrip("/")
    if not TEST_PATH.fullmatch(path) or ".." in path:
        raise HTTPException(400, "The path must start with v1/, for example v1/chat/completions.")
    method = str(req.get("method", "POST")).upper()
    if method not in ("GET", "POST"):
        raise HTTPException(400, "Method must be GET or POST.")
    headers = {"User-Agent": "glm-host-api-test", "ngrok-skip-browser-warning": "1"}
    key = str(req.get("key") or "").strip()
    if key:
        headers["Authorization"] = "Bearer " + key
    body = req.get("body") if method == "POST" else None
    if body:
        headers["Content-Type"] = "application/json"
    url = f"{base}/{path}"
    t0 = time.time()
    try:
        r = await http.request(method, url, content=str(body).encode() if body else None, headers=headers,
                               timeout=httpx.Timeout(600, connect=15))
    except httpx.HTTPError as e:
        return {"url": url, "status": None, "ms": int((time.time() - t0) * 1000),
                "error": f"{type(e).__name__}: {e}" if str(e) else type(e).__name__}
    return {"url": url, "status": r.status_code, "ms": int((time.time() - t0) * 1000),
            "headers": {k: v for k, v in r.headers.items() if k.lower() in SHOWN_HEADERS},
            "body": r.text[:200_000]}


app.include_router(api)


# ---------- OpenAI-compatible API ----------

def _error(status: int, message: str, code: str) -> JSONResponse:
    return JSONResponse({"error": {"message": message, "type": code, "code": code}}, status_code=status)


class MemoryWatch:
    """Samples GPU memory and the model process's RAM twice a second while one request runs."""

    def __init__(self) -> None:
        self.base_vram, self.base_ram = hardware.vram_used_mb(), server.ram_mb()
        self.peak_vram, self.peak_ram = self.base_vram, self.base_ram
        self._task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        while True:
            await asyncio.sleep(0.5)
            self.sample()

    def sample(self) -> None:
        v, r = hardware.vram_used_mb(), server.ram_mb()
        if v is not None:
            self.peak_vram = max(v, self.peak_vram or 0)
        if r is not None:
            self.peak_ram = max(r, self.peak_ram or 0)

    def stop(self) -> dict:
        self._task.cancel()
        self.sample()
        delta = lambda peak, base: peak - base if peak is not None and base is not None else None  # noqa: E731
        return {"vram_mb": self.peak_vram, "vram_delta_mb": delta(self.peak_vram, self.base_vram),
                "ram_mb": self.peak_ram, "ram_delta_mb": delta(self.peak_ram, self.base_ram)}


def _log(rec: dict, status: int, usage: dict | None = None, timings: dict | None = None, error: str = "",
         watch: MemoryWatch | None = None) -> None:
    usage, timings = usage or {}, timings or {}
    ms = int((time.time() - rec["ts"]) * 1000)
    out_tokens = usage.get("completion_tokens") or timings.get("predicted_n")
    tps = timings.get("predicted_per_second") or (out_tokens / (ms / 1000) if out_tokens and ms else None)
    memory = watch.stop() if watch else {"vram_mb": hardware.vram_used_mb(), "ram_mb": server.ram_mb()}
    metrics.record({**rec, **memory, "status": status, "duration_ms": ms,
                    "prompt_tokens": usage.get("prompt_tokens") or timings.get("prompt_n"),
                    "completion_tokens": out_tokens,
                    "tps": round(tps, 1) if tps else None,
                    "error": error[:500]})


async def _relay(resp: httpx.Response, rec: dict, logged: bool, watch: MemoryWatch | None) -> AsyncIterator[bytes]:
    """Pass the stream through and pick token counts out of it for the log."""
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    buf, usage, timings, error = "", {}, {}, ""
    try:
        async for chunk in resp.aiter_bytes():
            yield chunk
            if not logged:
                continue
            buf += decoder.decode(chunk)
            *lines, buf = buf.split("\n")
            for line in lines:
                if not line.startswith("data:") or "{" not in line:
                    continue
                try:
                    obj = json.loads(line[5:].strip())
                except ValueError:
                    continue
                if isinstance(obj, dict):
                    usage = obj.get("usage") or usage
                    timings = obj.get("timings") or timings
                    if obj.get("error"):
                        error = str(obj["error"].get("message", obj["error"]) if isinstance(obj["error"], dict) else obj["error"])
    finally:
        await resp.aclose()
        if logged:
            _log(rec, 500 if error else 200, usage, timings, error, watch)


# ---------- remote start / stop (same API key, so they work through ngrok) ----------
# GET works too, so a plain link in any browser can press the button:
#   https://<ngrok-url>/v1/stop-model?key=<api key>

def _control_auth(request: Request) -> JSONResponse | None:
    if key_ok(request):
        return None
    given = request.query_params.get("key", "")
    if given and secrets.compare_digest(given.encode(), config.load()["api_key"].encode()):
        return None
    return _error(401, "Invalid or missing API key. Add ?key=<key> to the URL, or send Authorization: Bearer <key>",
                  "invalid_api_key")


def _control_reply(message: str) -> dict:
    s = server.status()
    return {"ok": True, "message": message, "state": s["state"], "error": s["error"], "model": config.load()["alias"]}


@app.api_route("/v1/model-status", methods=["GET", "POST"])
def remote_status(request: Request):
    if (denied := _control_auth(request)):
        return denied
    return _control_reply(f"The model is {server.state}.")


@app.api_route("/v1/start-model", methods=["GET", "POST"])
def remote_start(request: Request):
    if (denied := _control_auth(request)):
        return denied
    if server.running():
        return _control_reply(f"The model is already {server.state}.")
    try:
        server.start()
    except RuntimeError as e:
        return _error(400, str(e), "start_failed")
    return _control_reply("Loading the model. It takes 10-60 seconds; check /v1/model-status until state is ready.")


@app.api_route("/v1/stop-model", methods=["GET", "POST"])
def remote_stop(request: Request):
    if (denied := _control_auth(request)):
        return denied
    server.stop()
    return _control_reply("Model stopped.")


@app.api_route("/v1/restart-model", methods=["GET", "POST"])
def remote_restart(request: Request):
    if (denied := _control_auth(request)):
        return denied
    server.stop()
    try:
        server.start()
    except RuntimeError as e:
        return _error(400, str(e), "start_failed")
    return _control_reply("Restarting. The model loads again in 10-60 seconds; check /v1/model-status until state is ready.")


@app.api_route("/v1/{path:path}", methods=["GET", "POST"])
async def v1(path: str, request: Request):
    if not key_ok(request):
        return _error(401, "Invalid or missing API key. Send it as the header: Authorization: Bearer <key>",
                      "invalid_api_key")
    cfg = config.load()
    if path == "models":
        return {"object": "list", "data": [{"id": cfg["alias"], "object": "model", "created": 0,
                                            "owned_by": "local", "ready": server.state == "ready"}]}
    if server.state != "ready":
        return _error(503, "The model is not loaded right now. Start it from the control page on the host PC, "
                      "or call /v1/start-model with the API key.",
                      "model_not_ready")

    body = await request.body()
    stream = False
    if body and request.method == "POST":
        try:
            payload = json.loads(body)
        except ValueError:
            return _error(400, "The request body is not valid JSON.", "invalid_request")
        if isinstance(payload, dict):
            stream = bool(payload.get("stream"))
            if stream and path in LOGGED:  # ask for token counts in the stream
                opts = payload.get("stream_options")
                payload["stream_options"] = {**(opts if isinstance(opts, dict) else {}), "include_usage": True}
                body = json.dumps(payload).encode()

    logged = path in LOGGED
    rec = {"ts": time.time(), "path": "/v1/" + path, "ip": client_ip(request),
           "source": "remote" if forwarded(request) else "local", "stream": int(stream)}
    url = f"http://127.0.0.1:{cfg['llama_port']}/v1/{path}"
    if request.url.query:
        url += "?" + request.url.query
    http: httpx.AsyncClient = request.app.state.http
    watch = MemoryWatch() if logged else None
    upstream = http.build_request(request.method, url, content=body,
                                  headers={"content-type": request.headers.get("content-type", "application/json")})
    try:
        resp = await http.send(upstream, stream=True)
    except httpx.HTTPError as e:
        if logged:
            _log(rec, 502, error=str(e), watch=watch)
        return _error(502, f"Could not reach the model server: {e}", "upstream_error")

    if stream and resp.status_code == 200:
        return StreamingResponse(_relay(resp, rec, logged, watch), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    data = await resp.aread()
    await resp.aclose()
    if logged:
        usage, timings, error = {}, {}, ""
        try:
            obj = json.loads(data)
            usage, timings = obj.get("usage") or {}, obj.get("timings") or {}
            if resp.status_code >= 400:
                err = obj.get("error")
                error = str(err.get("message", err) if isinstance(err, dict) else err)
        except (ValueError, AttributeError):
            error = data[:300].decode("utf-8", "replace") if resp.status_code >= 400 else ""
        _log(rec, resp.status_code, usage, timings, error, watch)
    return Response(data, status_code=resp.status_code,
                    media_type=resp.headers.get("content-type", "application/json"))
