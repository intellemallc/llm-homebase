"use strict";
// GLM Host control page: Dashboard, Setup, Metrics. Talks to /api (host PC only).

const $ = (id) => document.getElementById(id);
let S = null;            // last /api/state
let publicUrl = null;
let tab = "dashboard";

// ---------- helpers ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail)) : res.statusText);
  return data;
}
const gb = (mb) => (mb == null ? "-" : (mb / 1024).toFixed(1) + " GB");
const gbBytes = (b) => (b ? (b / 1024 ** 3).toFixed(1) + " GB" : "-");
const fmtNum = (n) => (n == null ? "-" : Number(n).toLocaleString());
const fmtMs = (ms) => (ms == null ? "-" : ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s");
const fmtTime = (ts) => new Date(ts * 1000).toLocaleString();
function fmtAge(sec) {
  if (!sec) return "-";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
let toastTimer = null;
function toast(msg, bad = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (bad ? " bad" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 7000 : 3500);
}
function setBar(id, used, total, warnAt = 0.85, badAt = 0.95) {
  const el = $(id);
  const f = total ? Math.min(used / total, 1) : 0;
  el.style.width = (f * 100).toFixed(1) + "%";
  el.className = "bar-fg" + (f >= badAt ? " bad" : f >= warnAt ? " warn" : "");
}
const STATE_LABEL = {
  stopped: ["Stopped", ""], starting: ["Loading model...", "warn"], ready: ["Ready", "ok"],
  stopping: ["Stopping...", "warn"], error: ["Error", "bad"],
};

// ---------- tabs ----------
document.querySelectorAll("#tabs button").forEach((b) =>
  b.addEventListener("click", () => {
    tab = b.dataset.tab;
    document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === "tab-" + tab));
    if (tab === "setup") runCheck();
    if (tab === "metrics" || tab === "dashboard") loadMetrics();
  })
);

// ---------- state polling ----------
async function refresh() {
  try {
    S = await api("/api/state");
  } catch (e) {
    $("h-state").textContent = "Host offline";
    $("h-state").className = "pill bad";
    return;
  }
  renderHeader();
  renderDashboard();
  renderSetup();
  renderApi();
}

function renderHeader() {
  const [label, cls] = STATE_LABEL[S.server.state] || [S.server.state, ""];
  $("h-state").textContent = "Model: " + label;
  $("h-state").className = "pill " + cls;
  $("h-model").textContent = S.config.alias;
  const p = $("h-public");
  p.hidden = !publicUrl;
  if (publicUrl) { p.textContent = "Public: " + publicUrl.replace("https://", ""); p.className = "pill ok"; }
}

function renderDashboard() {
  const sv = S.server, cfg = S.config, hw = S.hardware;
  const [label] = STATE_LABEL[sv.state] || [sv.state];
  $("d-state").textContent = label;
  $("d-file").textContent = S.model.downloaded ? `${S.model.file} (${gbBytes(S.model.size)})` : "not downloaded";
  $("d-ctx").textContent = fmtNum(cfg.ctx) + " tokens";
  const e = S.estimate;
  $("d-layers").textContent = (e.full_gpu ? `all ${e.total_layers}` : `${e.gpu_layers} of ${e.total_layers} (rest on CPU)`) +
    (e.auto ? " · automatic" : "") + (sv.gpu_layers == null ? " · planned" : "");
  $("d-vision").textContent = cfg.vision === "off" ? "Off" : !S.model.vision_file ? "No vision file" : cfg.vision === "cpu" ? "On (CPU)" : "On (GPU)";
  $("d-uptime").textContent = sv.state === "ready" && sv.ready_at ? fmtAge(Date.now() / 1000 - sv.started_at) : "-";
  $("d-error").hidden = !sv.error;
  $("d-error").textContent = sv.error || "";
  const busy = ["starting", "ready", "stopping"].includes(sv.state);
  $("btn-start").disabled = busy;
  $("btn-stop").disabled = !busy;
  $("btn-restart").disabled = !busy;

  const g = hw.gpu;
  if (g && !g.error) {
    $("m-vram").textContent = `${gb(g.vram_used_mb)} / ${gb(g.vram_total_mb)}`;
    setBar("b-vram", g.vram_used_mb, g.vram_total_mb);
    $("m-gpu").textContent = `${g.name} (driver ${g.driver})`;
    $("m-gpuload").textContent = `${g.util ?? "-"}% / ${g.temp ?? "-"} °C / ${g.power_w ?? "-"} W`;
  } else {
    $("m-vram").textContent = "no NVIDIA GPU found";
    $("m-gpu").textContent = (g && g.error) || "-";
    $("m-gpuload").textContent = "-";
  }
  $("m-ram").textContent = `${gb(hw.ram.used_mb)} / ${gb(hw.ram.total_mb)}`;
  setBar("b-ram", hw.ram.used_mb, hw.ram.total_mb);
  const usedDisk = hw.disk.total_mb - hw.disk.free_mb;
  $("m-disk").textContent = `${gb(hw.disk.free_mb)} free of ${gb(hw.disk.total_mb)}`;
  setBar("b-disk", usedDisk, hw.disk.total_mb, 0.9, 0.97);
  $("m-cpu").textContent = `${hw.cpu.percent}% of ${hw.cpu.count} threads`;
}

$("btn-start").onclick = () => serverAction("start");
$("btn-stop").onclick = () => serverAction("stop");
$("btn-restart").onclick = () => serverAction("restart");
async function serverAction(what) {
  try {
    await api("/api/server/" + what, { method: "POST" });
    toast(what === "stop" ? "Model stopped." : "Loading the model. This takes 10-60 seconds.");
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

// ---------- setup ----------
function renderJob(job, prefix) {
  const box = $(prefix + "-progress");
  box.hidden = job.status === "idle";
  const pct = job.total ? (job.done / job.total) * 100 : 0;
  $(prefix + "-bar").style.width = (job.status === "done" ? 100 : pct).toFixed(1) + "%";
  let msg = job.message;
  if (job.status === "running" && job.total) msg += ` - ${gbBytes(job.done)} of ${gbBytes(job.total)} (${pct.toFixed(0)}%)`;
  $(prefix + "-msg").textContent = msg;
  $(prefix + "-msg").className = job.status === "error" ? "status fail" : "";
}

let lastJobs = "";
function renderSetup() {
  $("llama-status").textContent = S.llama.installed
    ? `Installed: llama.cpp ${S.llama.version || ""}`
    : "Not installed. Click the button to download the Windows CUDA build (about 500 MB).";
  $("btn-install").textContent = S.llama.installed ? "Reinstall / update llama.cpp" : "Install llama.cpp";
  $("btn-install").disabled = S.install.status === "running";
  renderJob(S.install, "install");

  $("repo-name").textContent = S.config.repo;
  $("m-quant").textContent = S.config.quant;
  $("model-status").textContent = S.model.downloaded
    ? `Downloaded: ${S.model.file} (${gbBytes(S.model.size)})${S.model.vision_file ? " + vision file" : ""}`
    : "Not downloaded yet.";
  $("btn-download").disabled = S.download.status === "running";
  $("btn-download").textContent = S.model.downloaded ? "Download again / check" : `Download ${S.config.quant}`;
  renderJob(S.download, "download");

  const e = S.estimate;
  $("estimate-note").textContent =
    `With these settings: ${e.full_gpu ? "all" : e.gpu_layers + " of"} ${e.total_layers} layers on the GPU, ` +
    `about ${gb(e.vram_mb)} of VRAM and ${gb(e.ram_mb)} of RAM` +
    (e.exact ? "." : " (rough guess until the model is downloaded).") + " Live use is on the Dashboard.";

  // re-run the check when a job finishes
  const jobs = S.install.status + S.download.status;
  if (lastJobs && jobs !== lastJobs && tab === "setup") runCheck();
  lastJobs = jobs;
}

async function runCheck() {
  try {
    const r = await api("/api/check");
    const icon = { ok: "✓ OK", warn: "! Check", fail: "✗ Missing" };
    $("check-table").innerHTML = "<tbody>" + r.items.map((i) =>
      `<tr><td>${esc(i.name)}</td><td class="status ${i.status}">${icon[i.status]}</td><td class="wrap">${esc(i.detail)}</td></tr>`
    ).join("") + "</tbody>";
    const bad = r.items.filter((i) => i.status === "fail").length;
    $("check-note").textContent = bad ? `${bad} item(s) need attention before the model can run.` : "Everything needed is in place.";
  } catch (e) {
    $("check-table").innerHTML = `<tbody><tr><td class="status fail">${esc(e.message)}</td></tr></tbody>`;
  }
}
$("btn-check").onclick = runCheck;

$("btn-install").onclick = async () => {
  try { await api("/api/llama/install", { method: "POST" }); refresh(); }
  catch (e) { toast(e.message, true); }
};

$("btn-download").onclick = async () => {
  try { await api("/api/model/download", { method: "POST" }); refresh(); }
  catch (e) { toast(e.message, true); }
};

// ---------- metrics ----------
function tile(label, value) {
  return `<div class="tile"><div class="label muted">${label}</div><div class="value">${value}</div></div>`;
}
async function loadMetrics() {
  let r;
  try { r = await api("/api/metrics?limit=200"); } catch { return; }
  const s = r.summary;
  $("d-tiles").innerHTML =
    tile("Requests today", fmtNum(s.today)) + tile("Last hour", fmtNum(s.last_hour)) +
    tile("Avg response time (24h)", fmtMs(s.avg_ms_24h)) + tile("Avg speed (24h)", s.avg_tps_24h ? s.avg_tps_24h + " tok/s" : "-");
  $("m-tiles").innerHTML =
    tile("Total requests", fmtNum(s.total)) + tile("Today", fmtNum(s.today)) + tile("Last hour", fmtNum(s.last_hour)) +
    tile("Errors (24h)", fmtNum(s.errors_24h)) + tile("Avg response time (24h)", fmtMs(s.avg_ms_24h)) +
    tile("Avg speed (24h)", s.avg_tps_24h ? s.avg_tps_24h + " tok/s" : "-") + tile("Tokens today", fmtNum(s.tokens_today));
  drawChart(s.hourly);
  $("req-table").querySelector("tbody").innerHTML = r.recent.length
    ? r.recent.map((x) => `<tr>
        <td>${esc(fmtTime(x.ts))}</td>
        <td>${esc(x.source === "remote" ? "internet " + (x.ip || "") : "this PC")}</td>
        <td class="status ${x.status < 400 ? "ok" : "fail"}" title="${esc(x.error || "")}">${x.status < 400 ? "✓ " : "✗ "}${x.status}</td>
        <td class="num">${fmtNum(x.prompt_tokens)}</td>
        <td class="num">${fmtNum(x.completion_tokens)}</td>
        <td class="num">${fmtMs(x.duration_ms)}</td>
        <td class="num">${x.tps ? x.tps + " tok/s" : "-"}</td>
        <td class="num">${gb(x.vram_mb)}</td></tr>`).join("")
    : `<tr><td colspan="8" class="muted">No requests yet.</td></tr>`;
}

function drawChart(hourly) {
  const max = Math.max(1, ...hourly.map((h) => h.count));
  const hh = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  $("chart").innerHTML =
    `<div class="gridline"></div><span class="ymax">${max}</span>` +
    hourly.map((h, i) => {
      const tip = `${hh(h.start)}–${hh(h.start + 3600)}: ${h.count} request${h.count === 1 ? "" : "s"}` +
        (h.errors ? ` (${h.errors} failed)` : "");
      const height = h.count ? Math.max((h.count / max) * 100, 2) : 0;
      return `<div class="col" data-tip="${esc(tip)}"><div class="b" style="height:${height}%"></div></div>`;
    }).join("");
  $("chart-axis").innerHTML = hourly.map((h, i) => `<span>${i % 4 === 0 || i === 23 ? (i === 23 ? "now" : hh(h.start)) : ""}</span>`).join("");
}
$("chart").addEventListener("mousemove", (ev) => {
  const col = ev.target.closest(".col");
  const tt = $("tooltip");
  if (!col) { tt.hidden = true; return; }
  tt.textContent = col.dataset.tip;
  tt.hidden = false;
  tt.style.left = Math.min(ev.clientX + 12, window.innerWidth - tt.offsetWidth - 8) + "px";
  tt.style.top = ev.clientY - 36 + "px";
});
$("chart").addEventListener("mouseleave", () => ($("tooltip").hidden = true));

$("btn-clear").onclick = async () => {
  if (!confirm("Delete every logged request? This cannot be undone.")) return;
  await api("/api/metrics/clear", { method: "POST" }).catch((e) => toast(e.message, true));
  loadMetrics();
};

// ---------- API card (Dashboard) ----------
async function loadNgrok() {
  try {
    const r = await api("/api/ngrok");
    publicUrl = r.url;
  } catch { publicUrl = null; }
  if (S) renderHeader();
  if (S) renderApi();
}
function renderApi() {
  if (!S) return;
  const c = S.config;
  const local = `http://127.0.0.1:${c.panel_port}/v1`;
  const base = publicUrl ? publicUrl + "/v1" : "";
  $("c-model").textContent = c.alias;
  $("c-local").textContent = local;
  $("c-public").innerHTML = publicUrl ? `<code>${esc(base)}</code>` : `<span class="muted">ngrok is not running (ngrok http ${c.panel_port})</span>`;
  $("c-key").textContent = c.api_key;
}
$("btn-copykey").onclick = () => navigator.clipboard.writeText(S.config.api_key).then(() => toast("API key copied."));
$("btn-newkey").onclick = async () => {
  if (!confirm("Make a new API key? Apps using the old key will stop working.")) return;
  await api("/api/apikey", { method: "POST" });
  await refresh();
  toast("New API key saved.");
};

// ---------- boot ----------
refresh().then(() => { loadMetrics(); loadNgrok(); });
setInterval(refresh, 2000);
setInterval(() => { if (tab === "dashboard" || tab === "metrics") loadMetrics(); }, 5000);
setInterval(loadNgrok, 8000);
