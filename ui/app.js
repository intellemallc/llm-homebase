"use strict";
// GLM Host control page: Dashboard, Playground, API, Setup, Metrics. Talks to /api (host PC only).

const $ = (id) => document.getElementById(id);
let S = null;            // last /api/state
let publicUrl = null;
let ngrokInfo = null;    // last /api/ngrok
let tab = "dashboard";
let lastMetrics = null;  // last /api/metrics
const HIST = [];         // live memory samples for the Dashboard trace: {t, vram, vramTotal, ram, ramTotal}
const HIST_SECONDS = 300;
const SVGNS = "http://www.w3.org/2000/svg";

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
const fmtTime = (ts) => new Date(ts * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function fmtDelta(mb) {
  if (mb == null) return "";
  if (Math.abs(mb) < 1) return "no change";
  const sign = mb > 0 ? "+" : "−";
  const a = Math.abs(mb);
  return sign + (a < 1024 ? a + " MB" : (a / 1024).toFixed(1) + " GB");
}
function fmtAge(sec) {
  if (!sec) return "";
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
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 7000 : 3000);
}
function setBar(id, used, total, warnAt = 0.85, badAt = 0.95) {
  const el = $(id);
  const f = total ? Math.min(used / total, 1) : 0;
  el.style.width = (f * 100).toFixed(1) + "%";
  el.className = "bar-fg" + (f >= badAt ? " bad" : f >= warnAt ? " warn" : "");
}
function svg(tag, attrs = {}, parent) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (parent) parent.appendChild(el);
  return el;
}
function showTip(ev, html) {
  const tt = $("tooltip");
  tt.innerHTML = html;
  tt.hidden = false;
  const x = Math.min(ev.clientX + 14, window.innerWidth - tt.offsetWidth - 10);
  const y = ev.clientY - tt.offsetHeight - 12 < 8 ? ev.clientY + 16 : ev.clientY - tt.offsetHeight - 12;
  tt.style.left = x + "px";
  tt.style.top = y + "px";
}
const hideTip = () => ($("tooltip").hidden = true);
const tipRow = (color, text) => `<div class="tt-r"><span class="tt-sw" style="background:${color}"></span>${text}</div>`;
const VRAM_C = "#2DB872", RAM_C = "#5A9CF0";

const STATE_LABEL = {
  stopped: ["Stopped", ""], starting: ["Loading", "warn"], ready: ["Ready", "ok"],
  stopping: ["Stopping", "warn"], error: ["Error", "bad"],
};

// ---------- tabs ----------
function showTab(name) {
  tab = name;
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("active", x.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === "tab-" + name));
  if (tab === "setup") runCheck();
  if (tab === "metrics" || tab === "dashboard") loadMetrics();
  if (tab === "dashboard") drawSpark();
  if (tab === "apitab") loadNgrok();
  if (tab === "playground") $("pg-input").focus();
  window.scrollTo(0, 0);
}
document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
document.addEventListener("click", (ev) => {
  const link = ev.target.closest("[data-goto]");
  if (link) { ev.preventDefault(); showTab(link.dataset.goto); }
  const copy = ev.target.closest("[data-copy]");
  if (copy) {
    const text = $(copy.dataset.copy).textContent;
    navigator.clipboard.writeText(text).then(() => toast("Copied to the clipboard."), () => toast("Could not copy. Select the text and press Ctrl+C.", true));
  }
});

// ---------- state polling ----------
async function refresh() {
  try {
    S = await api("/api/state");
  } catch (e) {
    $("h-state").textContent = "Host offline";
    $("h-dot").className = "dot bad";
    return;
  }
  sampleMemory();
  renderSide();
  renderDashboard();
  renderSetup();
  renderConnect();
  renderPlayground();
  renderApiTab();
}

function sampleMemory() {
  const g = S.hardware.gpu, r = S.hardware.ram;
  HIST.push({ t: Date.now() / 1000, vram: g && !g.error ? g.vram_used_mb : null, vramTotal: g && !g.error ? g.vram_total_mb : null,
              ram: r.used_mb, ramTotal: r.total_mb });
  const cut = Date.now() / 1000 - HIST_SECONDS;
  while (HIST.length && HIST[0].t < cut) HIST.shift();
}

function renderSide() {
  const [label, cls] = STATE_LABEL[S.server.state] || [S.server.state, ""];
  $("h-state").textContent = "Model " + label.toLowerCase();
  $("h-dot").className = "dot " + cls;
  $("h-model").textContent = S.config.alias;
  $("h-public").textContent = publicUrl ? publicUrl.replace("https://", "") : "Not public (ngrok off)";
  $("h-pubdot").className = "dot " + (publicUrl ? "ok" : "");
  $("h-public-row").title = publicUrl || "";
}

// ---------- dashboard ----------
function renderDashboard() {
  const sv = S.server, cfg = S.config, hw = S.hardware;
  const [label, cls] = STATE_LABEL[sv.state] || [sv.state, ""];
  $("d-state").textContent = label;
  $("d-state").className = "core-state " + cls;
  $("d-uptime").textContent = sv.state === "ready" && sv.ready_at ? "up " + fmtAge(Date.now() / 1000 - sv.started_at)
    : sv.state === "starting" ? "this takes 10–60 s" : S.model.downloaded ? "press Start" : "see Setup";
  $("d-alias").textContent = cfg.alias;
  $("d-file").textContent = S.model.downloaded ? `${S.model.file}, ${gbBytes(S.model.size)}` : "Model not downloaded yet. Go to Setup.";
  $("d-ctx").textContent = fmtNum(cfg.ctx) + " tokens";
  const e = S.estimate;
  // Once loaded, show what llama.cpp reports (its count includes the output layer, so 41 for this model).
  $("d-layers").textContent = sv.offloaded ? `${sv.offloaded[0]} of ${sv.offloaded[1]}, per llama.cpp`
    : (e.full_gpu ? `All ${e.total_layers}` : `${e.gpu_layers} of ${e.total_layers}`) +
      (e.auto ? ", automatic" : "") + (sv.gpu_layers == null ? " (planned)" : "");
  $("d-gpuwarn").hidden = !sv.gpu_warning;
  $("d-gpuwarn").textContent = sv.gpu_warning || "";
  $("d-vision").textContent = cfg.vision === "off" ? "Off" : !S.model.vision_file ? "No vision file" : cfg.vision === "cpu" ? "On, runs on CPU" : "On, runs on GPU";
  $("d-error").hidden = !sv.error;
  $("d-error").textContent = sv.error || "";
  const busy = ["starting", "ready", "stopping"].includes(sv.state);
  $("btn-start").disabled = busy;
  $("btn-stop").disabled = !busy;
  $("btn-restart").disabled = !busy;

  const g = hw.gpu;
  const gpuOk = g && !g.error;
  $("ring-vram").style.strokeDasharray = `${gpuOk ? Math.max(0.5, (g.vram_used_mb / g.vram_total_mb) * 100) : 0} 100`;
  $("ring-ram").style.strokeDasharray = `${Math.max(0.5, (hw.ram.used_mb / hw.ram.total_mb) * 100)} 100`;
  $("m-vram").textContent = gpuOk ? `${gb(g.vram_used_mb)} of ${gb(g.vram_total_mb)}` : "No NVIDIA GPU";
  $("m-ram").textContent = `${gb(hw.ram.used_mb)} of ${gb(hw.ram.total_mb)}`;
  $("m-model-ram").textContent = hw.model_ram_mb != null ? gb(hw.model_ram_mb) : "Not running";
  if (gpuOk) {
    $("m-gpu").textContent = `${g.name}, driver ${g.driver}`;
    $("m-gpuload").textContent = g.util != null ? g.util + "%" : "-";
    $("m-gputemp").textContent = `${g.temp ?? "-"} °C, ${g.power_w ?? "-"} W`;
  } else {
    $("m-gpu").textContent = (g && g.error) || "No NVIDIA GPU found";
    $("m-gpuload").textContent = "-";
    $("m-gputemp").textContent = "-";
  }
  $("m-cpu").textContent = `${hw.cpu.percent}% of ${hw.cpu.count} threads`;
  $("m-disk").textContent = `${gb(hw.disk.free_mb)} free of ${gb(hw.disk.total_mb)}`;
  setBar("b-disk", hw.disk.total_mb - hw.disk.free_mb, hw.disk.total_mb, 0.9, 0.97);
  if (tab === "dashboard") drawSpark();
}

// Live trace of VRAM and RAM, both as % of their own capacity so they share one axis.
function drawSpark() {
  const box = $("spark");
  const W = box.clientWidth, H = box.clientHeight;
  if (!W) return;
  box.innerHTML = "";
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "VRAM and RAM use over the last 5 minutes" }, box);
  const defs = svg("defs", {}, root);
  for (const [id, c] of [["fill-vram", VRAM_C], ["fill-ram", RAM_C]]) {
    const lg = svg("linearGradient", { id, x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    svg("stop", { offset: 0, "stop-color": c, "stop-opacity": 0.22 }, lg);
    svg("stop", { offset: 1, "stop-color": c, "stop-opacity": 0 }, lg);
  }
  // The window grows with the page's age (1 to 5 minutes), so a fresh page isn't mostly empty.
  const now = Date.now() / 1000;
  const span = Math.min(HIST_SECONDS, Math.max(60, HIST.length ? now - HIST[0].t : 60));
  const t0 = now - span;
  const X = (t) => ((t - t0) / span) * W;
  const mins = Math.round(span / 60);
  $("spark-label").textContent = `Last ${mins} minute${mins === 1 ? "" : "s"}, % of capacity`;
  const Y = (pct) => H - 2 - (pct / 100) * (H - 4);
  for (const p of [0, 50, 100]) svg("line", { class: "grid", x1: 0, x2: W, y1: Y(p), y2: Y(p) }, root);
  const series = [
    ["vram", HIST.filter((h) => h.vram != null).map((h) => [h.t, (h.vram / h.vramTotal) * 100])],
    ["ram", HIST.map((h) => [h.t, (h.ram / h.ramTotal) * 100])],
  ];
  for (const [cls, pts] of series) {
    if (pts.length < 2) continue;
    const d = pts.map(([t, v], i) => `${i ? "L" : "M"}${X(t).toFixed(1)},${Y(v).toFixed(1)}`).join("");
    svg("path", { class: "ar " + cls, d: `${d}L${X(pts[pts.length - 1][0]).toFixed(1)},${H}L${X(pts[0][0]).toFixed(1)},${H}Z` }, root);
    svg("path", { class: "ln " + cls, d }, root);
  }
  const xh = svg("line", { class: "xh", y1: 0, y2: H, visibility: "hidden" }, root);
  root.addEventListener("mousemove", (ev) => {
    if (!HIST.length) return;
    const rect = root.getBoundingClientRect();
    const t = t0 + ((ev.clientX - rect.left) / rect.width) * span;
    const h = HIST.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
    xh.setAttribute("x1", X(h.t)); xh.setAttribute("x2", X(h.t)); xh.setAttribute("visibility", "visible");
    showTip(ev, `<div class="tt-h">${new Date(h.t * 1000).toLocaleTimeString()}</div>` +
      (h.vram != null ? tipRow(VRAM_C, `VRAM ${gb(h.vram)} of ${gb(h.vramTotal)}`) : "") +
      tipRow(RAM_C, `RAM ${gb(h.ram)} of ${gb(h.ramTotal)}`));
  });
  root.addEventListener("mouseleave", () => { xh.setAttribute("visibility", "hidden"); hideTip(); });
}
window.addEventListener("resize", () => { if (tab === "dashboard") drawSpark(); if (tab === "metrics" && lastMetrics) drawMemChart(lastMetrics.recent); });

$("btn-start").onclick = () => serverAction("start");
$("btn-stop").onclick = () => serverAction("stop");
$("btn-restart").onclick = () => serverAction("restart");
async function serverAction(what) {
  try {
    await api("/api/server/" + what, { method: "POST" });
    toast(what === "stop" ? "Model stopped." : "Loading the model. This takes 10–60 seconds.");
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

function renderConnect() {
  const c = S.config;
  $("c-model").textContent = c.alias;
  $("c-local").textContent = `http://127.0.0.1:${c.panel_port}/v1`;
  $("c-public").innerHTML = publicUrl ? `<code>${esc(publicUrl)}/v1</code>` : `<span class="muted">ngrok is off. Run <code>ngrok http ${c.panel_port}</code></span>`;
  $("c-key").textContent = c.api_key;
}
$("btn-newkey").onclick = async () => {
  if (!confirm("Make a new API key? Apps using the old key will stop working.")) return;
  await api("/api/apikey", { method: "POST" });
  await refresh();
  toast("New API key saved.");
};

// ---------- setup ----------
function renderJob(job, prefix) {
  const box = $(prefix + "-progress");
  box.hidden = job.status === "idle";
  const pct = job.total ? (job.done / job.total) * 100 : 0;
  $(prefix + "-bar").style.width = (job.status === "done" ? 100 : pct).toFixed(1) + "%";
  let msg = job.message;
  if (job.status === "running" && job.total) msg += `: ${gbBytes(job.done)} of ${gbBytes(job.total)} (${pct.toFixed(0)}%)`;
  $(prefix + "-msg").textContent = msg;
  $(prefix + "-msg").className = job.status === "error" ? "status fail" : "muted";
}

let lastJobs = "";
let checkOk = null;
function renderSetup() {
  $("llama-status").textContent = S.llama.installed
    ? `Installed: llama.cpp ${S.llama.version || ""}`
    : "Not installed. Click the button to download the Windows CUDA build (about 500 MB).";
  $("btn-install").textContent = S.llama.installed ? "Reinstall or update llama.cpp" : "Install llama.cpp";
  $("btn-install").className = S.llama.installed ? "" : "primary";
  $("btn-install").disabled = S.install.status === "running";
  renderJob(S.install, "install");

  $("repo-name").textContent = S.config.repo;
  $("m-quant").textContent = S.config.quant;
  $("model-status").textContent = S.model.downloaded
    ? `Downloaded: ${S.model.file} (${gbBytes(S.model.size)})${S.model.vision_file ? " plus the vision file" : ""}`
    : "Not downloaded yet.";
  $("btn-download").disabled = S.download.status === "running";
  $("btn-download").textContent = S.model.downloaded ? `Download ${S.config.quant} again or check files` : `Download ${S.config.quant}`;
  $("btn-download").className = S.model.downloaded ? "" : "primary";
  renderJob(S.download, "download");
  renderQuants();

  const e = S.estimate;
  $("estimate-note").textContent =
    `With these settings: ${e.full_gpu ? "all" : e.gpu_layers + " of"} ${e.total_layers} layers on the GPU, ` +
    `about ${gb(e.vram_mb)} of VRAM and ${gb(e.ram_mb)} of RAM` +
    (e.exact ? "." : " (a rough guess until the model is downloaded).") + " Live use is on the Dashboard.";

  const done = [checkOk === true, S.llama.installed, S.model.downloaded];
  const firstTodo = done.indexOf(false);
  ["step-check", "step-llama", "step-model"].forEach((id, i) => {
    $(id).classList.toggle("done", done[i]);
    $(id).classList.toggle("active", i === firstTodo);
    $(id).querySelector(".step-num").innerHTML = done[i] ? '<svg class="ic"><use href="#i-check"/></svg>' : String(i + 1);
  });

  const jobs = S.install.status + S.download.status;
  if (lastJobs && jobs !== lastJobs && tab === "setup") runCheck();
  lastJobs = jobs;
}

async function runCheck() {
  try {
    const r = await api("/api/check");
    const icon = { ok: "✓ OK", warn: "! Check", fail: "✗ Missing" };
    $("check-table").innerHTML = "<tbody>" + r.items.map((i) =>
      `<tr><td>${esc(i.name)}</td><td class="status ${i.status}">${icon[i.status]}</td><td class="wrap muted">${esc(i.detail)}</td></tr>`
    ).join("") + "</tbody>";
    const bad = r.items.filter((i) => i.status === "fail").length;
    checkOk = bad === 0;
    $("check-note").textContent = bad ? `${bad} item(s) need attention before the model can run.` : "Everything needed is in place.";
    if (S) renderSetup();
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

// ---------- model versions (BF16, Q8_0, ...) ----------
let quantBusy = false;
let quantHtml = "";
function quantPending() {
  // The model is running a different version than the selected one (e.g. right after a download).
  const sv = S.server;
  return sv.quant && sv.quant !== S.config.quant ? sv.quant : "";
}
function renderQuants() {
  const dl = S.download.status === "running";
  const html = (S.quants || []).map((q) => {
    const loaded = S.server.quant === q.quant;
    const status = q.selected ? (loaded ? "In use, loaded now" : "Selected") : q.downloaded ? "Downloaded" : "Not downloaded";
    const btn = q.selected ? `<button disabled>In use</button>`
      : q.downloaded ? `<button class="primary" data-quant-use="${esc(q.quant)}" ${dl || quantBusy ? "disabled" : ""}>Use this</button>`
      : `<button data-quant-get="${esc(q.quant)}" ${dl || quantBusy ? "disabled" : ""}>Download</button>`;
    return `<div class="quant ${q.selected ? "selected" : ""}"><div><b>${esc(q.label)}</b>` +
      `<span class="muted">${esc(q.note)} ${q.downloaded ? "" : "About "}${gbBytes(q.size)}. ${status}.</span></div>${btn}</div>`;
  }).join("");
  if (html !== quantHtml) { quantHtml = html; $("quant-list").innerHTML = html; }
  const old = quantPending();
  const msg = old ? `The model is still running ${old}. Restart it on the Dashboard to load ${S.config.quant}.` : "";
  for (const id of ["quant-pending", "d-quantwarn"]) { $(id).hidden = !msg; $(id).textContent = msg; }
}
$("quant-list").addEventListener("click", async (ev) => {
  const use = ev.target.closest("[data-quant-use]"), get = ev.target.closest("[data-quant-get]");
  if (!use && !get) return;
  const quant = (use || get).dataset[use ? "quantUse" : "quantGet"];
  quantBusy = true; quantHtml = ""; renderQuants();
  try {
    if (use) {
      const r = await api("/api/model/use", { method: "POST", body: { quant } });
      toast(r.restarted ? `Switched to ${quant}. Loading it now, this takes 10–60 seconds.` : `Switched to ${quant}. It loads when you start the model.`);
    } else {
      await api("/api/model/download", { method: "POST", body: { quant } });
      toast(`Downloading ${quant}. The model keeps running the current version until you restart it.`);
    }
  } catch (e) { toast(e.message, true); }
  quantBusy = false; quantHtml = "";
  refresh();
});

// ---------- metrics ----------
const stat = (label, value, unit = "", cls = "") =>
  `<div class="stat ${cls}"><div class="v">${value}${unit ? `<small>${unit}</small>` : ""}</div><div class="k">${label}</div></div>`;
const msParts = (ms) => (ms == null ? ["-", ""] : ms < 1000 ? [ms, "ms"] : [(ms / 1000).toFixed(1), "s"]);
const gbParts = (mb) => (mb == null ? ["-", ""] : [(mb / 1024).toFixed(1), "GB"]);

async function loadMetrics() {
  let r;
  try { r = await api("/api/metrics?limit=200"); } catch { return; }
  lastMetrics = r;
  const s = r.summary;
  const [avgV, avgU] = msParts(s.avg_ms_24h);
  $("d-tiles").innerHTML =
    stat("Requests today", fmtNum(s.today)) + stat("In the last hour", fmtNum(s.last_hour)) +
    stat("Average response, 24h", avgV, avgU) + stat("Average speed, 24h", s.avg_tps_24h ?? "-", s.avg_tps_24h ? "tok/s" : "");
  const [pv, pvu] = gbParts(s.peak_vram_24h), [pr, pru] = gbParts(s.peak_ram_24h);
  $("m-tiles").className = "strip eight";
  $("m-tiles").innerHTML =
    stat("Total requests", fmtNum(s.total)) + stat("Today", fmtNum(s.today)) +
    stat("Errors, 24h", fmtNum(s.errors_24h)) + stat("Average response, 24h", avgV, avgU) +
    stat("Average speed, 24h", s.avg_tps_24h ?? "-", s.avg_tps_24h ? "tok/s" : "") + stat("Tokens today", fmtNum(s.tokens_today)) +
    stat("Peak VRAM, 24h", pv, pvu, "vram") + stat("Peak model RAM, 24h", pr, pru, "ram");
  drawChart(s.hourly);
  if (tab === "metrics") drawMemChart(r.recent);
  renderRequests(r.recent);
}

function memCell(kind, mb, delta, total) {
  if (mb == null) return `<td class="muted">-</td>`;
  const pct = total ? Math.min((mb / total) * 100, 100) : 0;
  return `<td><div class="memcell"><div class="top"><span>${gb(mb)}</span><span class="d">${esc(fmtDelta(delta))}</span></div>` +
    (total ? `<div class="minibar ${kind}"><i style="width:${pct.toFixed(1)}%"></i></div>` : "") + `</div></td>`;
}

function renderRequests(recent) {
  const g = S && S.hardware.gpu, vramTotal = g && !g.error ? g.vram_total_mb : null, ramTotal = S ? S.hardware.ram.total_mb : null;
  $("req-table").querySelector("tbody").innerHTML = recent.length
    ? recent.map((x) => `<tr>
        <td>${esc(fmtTime(x.ts))}</td>
        <td><span class="src">${x.source === "remote" ? `<svg class="ic"><use href="#i-globe"/></svg>Internet ${esc(x.ip || "")}` : "This PC"}</span></td>
        <td class="status ${x.status < 400 ? "ok" : "fail"}" title="${esc(x.error || "")}">${x.status < 400 ? "✓" : "✗"} ${x.status}</td>
        <td class="num">${fmtNum(x.prompt_tokens)}</td>
        <td class="num">${fmtNum(x.completion_tokens)}</td>
        <td class="num">${fmtMs(x.duration_ms)}</td>
        <td class="num">${x.tps ? x.tps + " tok/s" : "-"}</td>
        ${memCell("vram", x.vram_mb, x.vram_delta_mb, vramTotal)}
        ${memCell("ram", x.ram_mb, x.ram_delta_mb, ramTotal)}</tr>`).join("")
    : `<tr><td colspan="9" class="muted">No requests yet. Send one from the Playground.</td></tr>`;
}

function drawChart(hourly) {
  const max = Math.max(1, ...hourly.map((h) => h.count));
  $("chart").innerHTML =
    `<div class="gridline"></div><span class="ymax">${max}</span>` +
    hourly.map((h) => {
      const tip = `${hhmm(h.start)}–${hhmm(h.start + 3600)}|${h.count}|${h.errors}`;
      const okN = h.count - (h.errors || 0);
      const okH = okN ? Math.max((okN / max) * 100, 2) : 0;
      const errH = h.errors ? Math.max((h.errors / max) * 100, 2) : 0;
      return `<div class="col" data-tip="${esc(tip)}">${errH ? `<div class="e" style="height:${errH}%"></div>` : ""}${okH ? `<div class="b" style="height:${okH}%"></div>` : ""}</div>`;
    }).join("");
  $("chart-axis").innerHTML = hourly.map((h, i) => `<span>${i === 23 ? "now" : i % 4 === 0 ? hhmm(h.start) : ""}</span>`).join("");
}
$("chart").addEventListener("mousemove", (ev) => {
  const col = ev.target.closest(".col");
  if (!col) { hideTip(); return; }
  const [range, n, errs] = col.dataset.tip.split("|");
  showTip(ev, `<div class="tt-h">${esc(range)}</div>${n} request${n === "1" ? "" : "s"}` +
    (Number(errs) ? tipRow("#FF6B6B", `${errs} failed`) : ""));
});
$("chart").addEventListener("mouseleave", hideTip);

// Peak VRAM and model RAM for each of the last 40 requests, oldest on the left. Both are GB, one axis.
function drawMemChart(recent) {
  const box = $("memchart");
  const rows = recent.filter((x) => x.vram_mb != null || x.ram_mb != null).slice(0, 40).reverse();
  box.innerHTML = "";
  if (!rows.length) {
    box.innerHTML = `<div class="empty-chart">No memory readings yet.<br>They are recorded with each new request.</div>`;
    return;
  }
  const W = box.clientWidth, H = box.clientHeight;
  if (!W) return;
  const padL = 40, padR = 96, padT = 10, padB = 22;
  const maxMb = Math.max(1024, ...rows.flatMap((r) => [r.vram_mb || 0, r.ram_mb || 0]));
  const top = Math.ceil((maxMb / 1024) * 1.1 / 2) * 2; // GB, rounded up to an even number
  const X = (i) => padL + (rows.length === 1 ? (W - padL - padR) / 2 : (i / (rows.length - 1)) * (W - padL - padR));
  const Y = (mb) => padT + (1 - mb / 1024 / top) * (H - padT - padB);
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Peak VRAM and model RAM for each recent request" }, box);
  for (let g = 0; g <= top; g += top / 2) {
    svg("line", { class: "grid", x1: padL, x2: W - padR, y1: Y(g * 1024), y2: Y(g * 1024) }, root);
    svg("text", { class: "axis-t", x: padL - 8, y: Y(g * 1024) + 4, "text-anchor": "end" }, root).textContent = g + " GB";
  }
  svg("text", { class: "axis-t", x: padL, y: H - 4 }, root).textContent = "older";
  svg("text", { class: "axis-t", x: W - padR, y: H - 4, "text-anchor": "end" }, root).textContent = "latest";
  const ends = [];
  for (const [cls, key, name] of [["vram", "vram_mb", "VRAM"], ["ram", "ram_mb", "RAM"]]) {
    const pts = rows.map((r, i) => [i, r[key]]).filter(([, v]) => v != null);
    if (!pts.length) continue;
    if (pts.length > 1) svg("path", { class: "ln " + cls, d: pts.map(([i, v], k) => `${k ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join("") }, root);
    if (rows.length <= 30) for (const [i, v] of pts) svg("circle", { class: "pt " + cls, cx: X(i), cy: Y(v), r: 4 }, root);
    const [li, lv] = pts[pts.length - 1];
    ends.push({ x: X(li) + 10, y: Y(lv) + 4, text: `${name} ${gb(lv)}` });
  }
  if (ends.length === 2 && Math.abs(ends[0].y - ends[1].y) < 16) { // keep the end labels apart
    const [a, b] = ends[0].y < ends[1].y ? ends : [ends[1], ends[0]];
    const mid = (a.y + b.y) / 2;
    a.y = mid - 8; b.y = mid + 8;
  }
  for (const e of ends) svg("text", { class: "end-t", x: e.x, y: e.y }, root).textContent = e.text;

  const xh = svg("line", { class: "xh", y1: padT, y2: H - padB, visibility: "hidden" }, root);
  svg("rect", { x: 0, y: 0, width: W, height: H, fill: "transparent" }, root);
  root.addEventListener("mousemove", (ev) => {
    const rect = root.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * W;
    const i = rows.length === 1 ? 0 : Math.max(0, Math.min(rows.length - 1, Math.round(((px - padL) / (W - padL - padR)) * (rows.length - 1))));
    const r = rows[i];
    xh.setAttribute("x1", X(i)); xh.setAttribute("x2", X(i)); xh.setAttribute("visibility", "visible");
    showTip(ev, `<div class="tt-h">${esc(fmtTime(r.ts))}, ${r.source === "remote" ? "internet" : "this PC"}</div>` +
      (r.vram_mb != null ? tipRow(VRAM_C, `VRAM ${gb(r.vram_mb)} <span class="muted">${esc(fmtDelta(r.vram_delta_mb))}</span>`) : "") +
      (r.ram_mb != null ? tipRow(RAM_C, `Model RAM ${gb(r.ram_mb)} <span class="muted">${esc(fmtDelta(r.ram_delta_mb))}</span>`) : "") +
      `<div class="muted">${fmtNum(r.completion_tokens)} tokens out in ${fmtMs(r.duration_ms)}</div>`);
  });
  root.addEventListener("mouseleave", () => { xh.setAttribute("visibility", "hidden"); hideTip(); });
}

$("btn-clear").onclick = async () => {
  if (!confirm("Delete every logged request? This cannot be undone.")) return;
  await api("/api/metrics/clear", { method: "POST" }).catch((e) => toast(e.message, true));
  loadMetrics();
};

// ---------- ngrok ----------
async function loadNgrok() {
  try {
    ngrokInfo = await api("/api/ngrok");
    publicUrl = ngrokInfo.url;
  } catch { ngrokInfo = null; publicUrl = null; }
  if (S) { renderSide(); renderConnect(); renderApiTab(); }
}

// ---------- playground ----------
const PG = { messages: [], busy: false, ctrl: null, images: [] };
const pgReady = () => S && S.server.state === "ready";
const pgVision = () => S && S.config.vision !== "off" && S.model.vision_file;
const AVATAR = `<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="15" fill="none" stroke="url(#g-brand)" stroke-width="4" stroke-linecap="round" stroke-dasharray="66 29" transform="rotate(-90 20 20)"/><circle cx="20" cy="20" r="7" fill="none" stroke="url(#g-brand)" stroke-width="4" stroke-linecap="round" stroke-dasharray="28 16" transform="rotate(30 20 20)"/></svg>`;

function renderPlayground() {
  $("pg-notready").hidden = pgReady();
  $("pg-send").disabled = !pgReady() || PG.busy;
  $("pg-attach-label").hidden = !pgVision();
}

// GLM may put its thinking inside <think>...</think> in the answer itself, and wrap the
// final answer in <|begin_of_box|>...<|end_of_box|>. Split those out for display.
function splitThink(raw) {
  let think = "", text = raw;
  const open = text.indexOf("<think>");
  const close = text.indexOf("</think>");
  if (open !== -1 && (close === -1 || close > open)) {
    if (close === -1) { think = text.slice(open + 7); text = text.slice(0, open); }
    else { think = text.slice(open + 7, close); text = text.slice(0, open) + text.slice(close + 8); }
  } else if (close !== -1) {
    think = text.slice(0, close); text = text.slice(close + 8);
  }
  text = text.replace(/<\|begin_of_box\|>|<\|end_of_box\|>/g, "");
  return { think: think.trim(), text: text.replace(/^\s+/, "") };
}

// Plain text with ``` code blocks, `inline code` and **bold**. Everything is escaped first.
function fmtText(s) {
  return s.split("```").map((part, i) => {
    if (i % 2) {
      const nl = part.indexOf("\n");
      const code = nl !== -1 && /^[\w+#.-]*$/.test(part.slice(0, nl).trim()) ? part.slice(nl + 1) : part;
      return `<pre class="code">${esc(code.replace(/\n$/, ""))}</pre>`;
    }
    return esc(part).replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  }).join("");
}

function pgNearBottom() {
  const box = $("pg-messages");
  return box.scrollHeight - box.scrollTop - box.clientHeight < 80;
}
function pgScroll(force) {
  const box = $("pg-messages");
  if (force || pgNearBottom()) box.scrollTop = box.scrollHeight;
}

function addBubble(m) {
  $("pg-empty").hidden = true;
  const el = document.createElement("div");
  el.className = "msg " + m.role;
  el.innerHTML = m.role === "user"
    ? `${m.images.map((u) => `<img src="${u}" alt="attached image">`).join("")}<div class="msg-text"></div>`
    : `<div class="av">${AVATAR}</div><div class="bubble">
         <details class="think" hidden><summary>Thinking</summary><div class="think-text"></div></details>
         <div class="msg-text"><span class="cursor"></span></div><div class="msg-meta"></div></div>`;
  if (m.role === "user") el.querySelector(".msg-text").textContent = m.text;
  $("pg-messages").appendChild(el);
  pgScroll(true);
  return el;
}

function paintBot(el, m, done) {
  const stick = pgNearBottom();
  const parts = splitThink(m.text);
  const think = (m.think + (m.think && parts.think ? "\n" : "") + parts.think).trim();
  const det = el.querySelector(".think");
  det.hidden = !think || !$("pg-think").checked;
  el.querySelector(".think-text").textContent = think;
  det.querySelector("summary").textContent = !done && !parts.text ? "Thinking..." : "Thinking";
  const body = el.querySelector(".msg-text");
  body.innerHTML = fmtText(parts.text) + (done ? "" : '<span class="cursor"></span>');
  if (done && !parts.text && !m.error) {
    body.innerHTML = `<span class="muted">${m.stopped ? "Stopped." : think
      ? "No answer yet: the model used all of its tokens thinking. Raise Max answer tokens and try again."
      : "Empty answer."}</span>`;
  }
  if (m.error) body.innerHTML += `<div class="hint error">${esc(m.error)}</div>`;
  el.querySelector(".msg-meta").innerHTML = (m.meta || []).map((x) => `<span>${esc(x)}</span>`).join("");
  if (stick) pgScroll(true);
}

function pgPayload() {
  const out = [];
  const sys = $("pg-system").value.trim();
  if (sys) out.push({ role: "system", content: sys });
  for (const m of PG.messages) {
    if (m.skip) continue;
    if (m.role === "user") {
      out.push({ role: "user", content: m.images.length
        ? [...m.images.map((u) => ({ type: "image_url", image_url: { url: u } })), { type: "text", text: m.text || "Describe this image." }]
        : m.text });
    } else {
      out.push({ role: "assistant", content: splitThink(m.text).text });
    }
  }
  return out;
}

function pgBusy(on) {
  PG.busy = on;
  $("pg-stop").hidden = !on;
  $("pg-send").hidden = on;
  renderPlayground();
}

async function pgSend() {
  const text = $("pg-input").value.trim();
  if ((!text && !PG.images.length) || PG.busy) return;
  if (!pgReady()) { toast("The model is not loaded. Start it on the Dashboard.", true); return; }
  const user = { role: "user", text, images: PG.images };
  PG.images = [];
  renderPgImages();
  $("pg-input").value = "";
  autosize();
  PG.messages.push(user);
  addBubble(user);
  const bot = { role: "assistant", text: "", think: "", meta: [] };
  const payload = pgPayload();
  PG.messages.push(bot);
  const el = addBubble(bot);
  pgBusy(true);
  PG.ctrl = new AbortController();
  const t0 = performance.now();
  let usage = null, timings = null, painted = 0;
  try {
    const temperature = Number($("pg-temp").value);
    const max_tokens = Math.max(16, Number($("pg-max").value) || 2048);
    const res = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: S.config.alias, messages: payload, stream: true, temperature, max_tokens }),
      signal: PG.ctrl.signal,
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error((d.error && (d.error.message || d.error)) || `${res.status} ${res.statusText}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let obj;
        try { obj = JSON.parse(data); } catch { continue; }
        if (obj.error) throw new Error(obj.error.message || JSON.stringify(obj.error));
        const d = (obj.choices && obj.choices[0] && obj.choices[0].delta) || {};
        if (d.reasoning_content) bot.think += d.reasoning_content;
        if (d.content) bot.text += d.content;
        if (obj.usage) usage = obj.usage;
        if (obj.timings) timings = obj.timings;
      }
      if (performance.now() - painted > 50) { paintBot(el, bot, false); painted = performance.now(); }
    }
  } catch (e) {
    if (e.name === "AbortError") bot.stopped = true;
    else bot.error = e.message || String(e);
  } finally {
    PG.ctrl = null;
    const secs = (performance.now() - t0) / 1000;
    const toks = (usage && usage.completion_tokens) || (timings && timings.predicted_n);
    const tps = timings && timings.predicted_per_second;
    bot.meta = [toks ? `${fmtNum(toks)} tokens` : "", tps ? `${tps.toFixed(1)} tok/s` : "", `${secs.toFixed(1)} s`,
                bot.stopped ? "stopped" : ""].filter(Boolean);
    if (bot.error && !bot.text) { user.skip = true; bot.skip = true; } // leave failed turns out of the history
    paintBot(el, bot, true);
    pgBusy(false);
    $("pg-input").focus();
  }
}

function autosize() {
  const t = $("pg-input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 200) + "px";
}
$("pg-input").addEventListener("input", autosize);
$("pg-send").onclick = pgSend;
$("pg-stop").onclick = () => PG.ctrl && PG.ctrl.abort();
$("pg-input").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); pgSend(); }
});
document.querySelectorAll("[data-suggest]").forEach((b) => (b.onclick = () => {
  $("pg-input").value = b.dataset.suggest;
  autosize();
  pgSend();
}));
$("pg-temp").oninput = () => ($("pg-temp-val").textContent = Number($("pg-temp").value).toFixed(2));
$("pg-think").onchange = () => document.querySelectorAll("#pg-messages .think").forEach((d) => {
  d.hidden = !$("pg-think").checked || !d.querySelector(".think-text").textContent;
});
$("pg-clear").onclick = () => {
  if (PG.busy) PG.ctrl && PG.ctrl.abort();
  PG.messages = [];
  $("pg-messages").querySelectorAll(".msg").forEach((m) => m.remove());
  $("pg-empty").hidden = false;
};

// Images are shrunk to at most 1280 px on the long side: smaller files, faster answers.
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL("image/jpeg", 0.9));
    };
    img.onerror = () => reject(new Error("Could not read " + file.name));
    img.src = URL.createObjectURL(file);
  });
}
function renderPgImages() {
  const box = $("pg-images");
  box.hidden = !PG.images.length;
  box.innerHTML = PG.images.map((u, i) =>
    `<span class="pg-thumb"><img src="${u}" alt=""><button data-rm="${i}" title="Remove" aria-label="Remove image">×</button></span>`).join("");
}
$("pg-images").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-rm]");
  if (b) { PG.images.splice(Number(b.dataset.rm), 1); renderPgImages(); }
});
$("pg-attach").onchange = async (ev) => {
  for (const f of ev.target.files) {
    try { PG.images.push(await shrinkImage(f)); } catch (e) { toast(e.message, true); }
  }
  ev.target.value = "";
  renderPgImages();
};

// ---------- API tab ----------
const AP = { target: "public", lang: "curl", checking: false, snippet: "" };
const AP_PROMPT = "Hello! Reply with one short sentence.";

function apBase() {
  if (AP.target === "local") return `http://127.0.0.1:${S.config.panel_port}/v1`;
  return publicUrl ? publicUrl + "/v1" : "";
}

function apSnippet(lang, base, key, model) {
  const url = base + "/chat/completions";
  const body = JSON.stringify({ model, messages: [{ role: "user", content: AP_PROMPT }] });
  if (lang === "curl") return [
    `curl ${url} \\`,
    `  -H "Authorization: Bearer ${key}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${body}'`].join("\n");
  if (lang === "ps") return [
    `$headers = @{ Authorization = "Bearer ${key}" }`,
    `$body = @{`,
    `  model    = "${model}"`,
    `  messages = @(@{ role = "user"; content = "${AP_PROMPT}" })`,
    `} | ConvertTo-Json -Depth 5`,
    `$r = Invoke-RestMethod -Method Post -Uri "${url}" -Headers $headers -ContentType "application/json" -Body $body`,
    `$r.choices[0].message.content`].join("\n");
  if (lang === "py") return [
    `# pip install openai`,
    `from openai import OpenAI`,
    ``,
    `client = OpenAI(base_url="${base}", api_key="${key}")`,
    `reply = client.chat.completions.create(`,
    `    model="${model}",`,
    `    messages=[{"role": "user", "content": "${AP_PROMPT}"}],`,
    `)`,
    `print(reply.choices[0].message.content)`].join("\n");
  return [
    `const res = await fetch("${url}", {`,
    `  method: "POST",`,
    `  headers: { "Authorization": "Bearer ${key}", "Content-Type": "application/json" },`,
    `  body: JSON.stringify(${body}),`,
    `});`,
    `const data = await res.json();`,
    `console.log(data.choices[0].message.content);`].join("\n");
}
const AP_NOTES = {
  curl: "For macOS, Linux and Git Bash. In Windows PowerShell use the PowerShell tab: the quotes work differently there.",
  ps: "For Windows PowerShell. Paste it as a whole and press Enter.",
  py: "Works with any OpenAI-compatible library or tool: set the base URL, the API key and the model name.",
  js: "For Node.js 18+ or a browser. Don't put the API key in a public web page: anyone could read it.",
};

function renderApiTab() {
  if (!S) return;
  const c = S.config;
  const base = apBase();
  const shown = base || "https://YOUR-NAME.ngrok-free.app/v1";
  $("ap-base").textContent = shown;
  $("ap-chat").textContent = shown + "/chat/completions";
  $("ap-model").textContent = c.alias;
  $("ap-key").textContent = c.api_key;
  $("ap-header").textContent = "Authorization: Bearer " + c.api_key;
  const keyQ = "?key=" + encodeURIComponent(c.api_key);
  for (const what of ["start", "stop", "restart"]) $("ap-" + what).textContent = `${shown}/${what}-model${keyQ}`;
  $("ap-status").textContent = `${shown}/model-status${keyQ}`;

  const warn = $("ap-nongrok");
  let msg = "";
  if (AP.target === "public" && !publicUrl) {
    msg = ngrokInfo && !ngrokInfo.installed
      ? `ngrok is not installed on this PC, so there is no public URL. Install it (<code>winget install ngrok.ngrok</code>), then run <code>ngrok http ${c.panel_port}</code>.`
      : `ngrok is not running, so there is no public URL yet. Run <code>ngrok http ${c.panel_port}</code> in a second window; the URL shows up here within a few seconds.`;
  } else if (AP.target === "public" && ngrokInfo && !ngrokInfo.port_ok) {
    msg = `ngrok forwards to <code>${esc(ngrokInfo.addr)}</code>, but this host listens on port <code>${c.panel_port}</code>, so public calls will fail. Stop ngrok and run <code>ngrok http ${c.panel_port}</code>.`;
  }
  warn.hidden = !msg;
  if (warn.innerHTML !== msg) warn.innerHTML = msg;
  $("ap-check").disabled = !publicUrl || AP.checking;

  const snip = apSnippet(AP.lang, shown, c.api_key, c.alias);
  if (snip !== AP.snippet) { AP.snippet = snip; $("ap-snippet").textContent = snip; }
  $("ap-snippet-note").textContent = AP_NOTES[AP.lang];
  if (!$("ap-body").value) apResetBody();
  $("ap-send").disabled = (AP.target === "public" && !publicUrl) || $("ap-send").dataset.busy === "1";
}

function segment(id, attr, onPick) {
  $(id).addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    $(id).querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    onPick(b.dataset[attr]);
    renderApiTab();
  });
}
segment("ap-target", "target", (v) => (AP.target = v));
segment("ap-lang", "lang", (v) => (AP.lang = v));

function apResetBody() {
  if (!S) return;
  $("ap-body").value = $("ap-path").value === "v1/completions"
    ? JSON.stringify({ model: S.config.alias, prompt: "The capital of France is", max_tokens: 32 }, null, 2)
    : JSON.stringify({ model: S.config.alias, messages: [{ role: "user", content: AP_PROMPT }], max_tokens: 512 }, null, 2);
}
$("ap-reset").onclick = apResetBody;
$("ap-path").onchange = () => {
  const get = $("ap-path").value === "v1/models";
  $("ap-method").value = get ? "GET" : "POST";
  if (!get) apResetBody();
};

// One request through the host (it calls the public URL, or this PC) and the parsed answer.
async function apRequest(target, method, path, body, withKey) {
  const r = await api("/api/apitest", {
    method: "POST",
    body: { target, method, path, body: method === "POST" ? body : null, key: withKey ? S.config.api_key : "" },
  });
  try { r.json = JSON.parse(r.body); } catch { r.json = null; }
  return r;
}

// What an ngrok or network failure means, in plain words.
function apExplain(r) {
  if (r.error) return "The request did not get through: " + r.error;
  const body = r.body || "";
  if (body.includes("ERR_NGROK_8012")) return `ngrok is running but cannot reach the host. Run ngrok on the host's port: ngrok http ${S.config.panel_port}`;
  if (body.includes("ERR_NGROK_3200")) return "The ngrok URL is offline. Start ngrok again on this PC.";
  if (body.includes("ERR_NGROK_6024") || body.includes("ngrok-skip-browser-warning")) return "ngrok showed its browser warning page instead of the API.";
  if (r.json && r.json.error) return r.json.error.message || JSON.stringify(r.json.error);
  return "";
}

function apAnswer(json) {
  const m = json && json.choices && json.choices[0] && (json.choices[0].message || json.choices[0]);
  if (!m) return null;
  const parts = splitThink(m.content || m.text || "");
  return { text: parts.text.trim(), think: ((m.reasoning_content || "") + parts.think).trim() };
}

$("ap-send").onclick = async () => {
  const btn = $("ap-send");
  const method = $("ap-method").value, path = $("ap-path").value;
  let body = $("ap-body").value.trim();
  if (method === "POST" && body) {
    try { body = JSON.stringify(JSON.parse(body)); }
    catch (e) { toast("The request body is not valid JSON: " + e.message, true); return; }
  }
  btn.dataset.busy = "1";
  btn.textContent = "Waiting for the answer...";
  renderApiTab();
  try {
    const r = await apRequest(AP.target, method, path, body, $("ap-usekey").checked);
    $("ap-result").hidden = false;
    const ok = r.status && r.status < 400;
    $("ap-r-status").textContent = r.status ? `${ok ? "✓" : "✗"} ${r.status}` : "✗ No response";
    $("ap-r-status").className = "pill " + (ok ? "ok" : "bad");
    $("ap-r-meta").textContent = `${fmtMs(r.ms)} for ${method} ${r.url}`;
    const why = ok ? "" : apExplain(r);
    const ans = ok ? apAnswer(r.json) : null;
    const box = $("ap-r-answer");
    box.hidden = !(why || ans);
    box.className = "ap-answer" + (why ? " bad" : "");
    box.innerHTML = why ? esc(why)
      : ans ? (ans.text ? `<span class="label">Answer</span><div>${fmtText(ans.text)}</div>`
                        : `<span class="label">No answer text</span><div class="muted">The model used all of max_tokens thinking. Raise max_tokens in the body.</div>`)
      : "";
    $("ap-r-body").textContent = r.json ? JSON.stringify(r.json, null, 2) : (r.body || r.error || "");
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.dataset.busy = "";
    btn.textContent = "Send request";
    renderApiTab();
  }
};

function setCheck(i, status, detail) {
  const li = document.querySelector(`#ap-check-list li[data-step="${i}"]`);
  li.className = status;
  li.querySelector(".ck").textContent = { ok: "✓", warn: "!", fail: "✗", run: "", idle: "" }[status];
  const d = li.querySelector(":scope > div > span");
  d.textContent = detail;
  d.className = status === "fail" ? "status fail" : "muted";
}

$("ap-check").onclick = async () => {
  AP.checking = true;
  renderApiTab();
  [0, 1, 2].forEach((i) => setCheck(i, "idle", "Waiting"));
  const step = async (i, fn) => {
    setCheck(i, "run", "Running...");
    let res;
    try { res = await fn(); } catch (e) { res = { status: "fail", detail: e.message }; }
    setCheck(i, res.status, res.detail);
    return res.status !== "fail";
  };
  const skip = (from, why) => { for (let i = from; i < 3; i++) setCheck(i, "idle", why); };
  try {
    const reached = await step(0, async () => {
      const r = await apRequest("public", "GET", "v1/models", null, false);
      if (r.status === 401) return { status: "ok", detail: `${r.url} answered in ${fmtMs(r.ms)} and refused a call without the key, as it should.` };
      if (r.status === 200) return { status: "fail", detail: "A call without the API key was accepted. It should get 401." };
      return { status: "fail", detail: apExplain(r) || `Unexpected status ${r.status}.` };
    });
    if (!reached) return skip(1, "Skipped: fix the step above first.");
    const loaded = await step(1, async () => {
      const r = await apRequest("public", "GET", "v1/models", null, true);
      if (r.status !== 200) return { status: "fail", detail: apExplain(r) || `Status ${r.status}.` };
      const m = r.json && r.json.data && r.json.data[0];
      return m && m.ready
        ? { status: "ok", detail: `Model "${m.id}" is listed and loaded.` }
        : { status: "warn", detail: "The key works, but the model is not loaded. Start it on the Dashboard." };
    });
    if (!loaded || !pgReady()) return skip(2, "Skipped: the model is not loaded.");
    await step(2, async () => {
      const body = JSON.stringify({ model: S.config.alias, messages: [{ role: "user", content: AP_PROMPT }], max_tokens: 256 });
      const r = await apRequest("public", "POST", "v1/chat/completions", body, true);
      if (r.status !== 200) return { status: "fail", detail: apExplain(r) || `Status ${r.status}.` };
      const a = apAnswer(r.json) || { text: "" };
      const toks = r.json && r.json.usage ? `, ${r.json.usage.completion_tokens} tokens` : "";
      return a.text
        ? { status: "ok", detail: `Answered in ${fmtMs(r.ms)}${toks}: "${a.text.slice(0, 160)}"` }
        : { status: "ok", detail: `The request worked (${fmtMs(r.ms)}${toks}), but the model was still thinking when the 256-token limit ran out.` };
    });
  } finally {
    AP.checking = false;
    renderApiTab();
  }
};

// ---------- boot ----------
refresh().then(() => { loadMetrics(); loadNgrok(); });
setInterval(refresh, 2000);
setInterval(() => { if (tab === "dashboard" || tab === "metrics") loadMetrics(); }, 5000);
setInterval(loadNgrok, 8000);
