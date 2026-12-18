# GLM Host: one LLM on one Windows PC

This folder turns a Windows PC with an NVIDIA GPU into a server for one model, **GLM-4.6V-Flash** (9B, with vision). It includes:

- **llama.cpp** as the engine. It has an official Windows CUDA build; vLLM does not run on Windows without WSL.
- **A control page** at `http://127.0.0.1:8998` with 5 tabs:
  - **Dashboard:** Start/Stop, live VRAM and RAM rings with a 5-minute trace, the RAM the model itself uses, GPU readings, today's numbers, and the API key and URL.
  - **Playground:** chat with the model in the browser (system prompt, temperature, images, the model's thinking).
  - **API:** the base URL, key and model name with Copy buttons, ready-made code (curl, PowerShell, Python, JavaScript), a **Run checks** button that tests the public ngrok URL end to end, and a form to send your own test request.
  - **Setup:** system check, Install llama.cpp, Download the model.
  - **Metrics:** each request with date and time, speed, and the peak VRAM and model RAM it used (plus how much they grew during the request), a 24-hour chart, a memory-per-request chart, and CSV export.
- **Settings live in `data\config.json`** (no settings form). The defaults are made for this PC.
- **An OpenAI-compatible API** at `/v1`. It is protected by an API key and ready to share through **ngrok**.

It is sized for an **RTX 4060 (8 GB VRAM) with 32 GB RAM**:

- **Model: the original, unquantized BF16 weights** (`unsloth/GLM-4.6V-Flash-GGUF`, file `GLM-4.6V-Flash-BF16.gguf`, 17.5 GB) plus the BF16 vision file (1.7 GB). This is the same model and quality as the official `zai-org/GLM-4.6V-Flash`, just packed as GGUF for llama.cpp.
- **The model is bigger than the 8 GB GPU.** GPU layers are set to **automatic**: as many of the 40 layers as fit in free VRAM (about 14–16) run on the GPU, and the rest run on the CPU from system RAM. The 32 GB of RAM is enough for that, but answers are much slower than with a model that fits fully on the GPU (see Section 4).
- Context: 8192 tokens.
- Vision: the image encoder runs on the CPU, so the VRAM goes to model layers.

```
for-client/
├─ start.bat          double-click to start
├─ run.py             same thing from a terminal: uv run python run.py
├─ pyproject.toml     Python packages (installed by uv)
├─ host/              the server code
├─ ui/                the control page
├─ data/              created on first run: config.json (API key, settings), requests.db (metrics), logs
├─ bin/               created by "Install llama.cpp"
└─ models/            created by "Download"
```

---

## 1. Test it on your own PC first

You need **Windows 10/11, an NVIDIA GPU with a recent driver**, and about **25 GB of free disk**.

**Step 1: install uv** (one time). Open PowerShell and run:
```powershell
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
```
Then **close and reopen** PowerShell so `uv` is on the PATH. Check it:
```powershell
uv --version
```

**Step 2: start the host.**
```powershell
cd D:\Projects-Personal\Inference-LLM\for-client
uv run python run.py
```
- **The first run takes 1–2 minutes.** uv downloads Python 3.12 if needed, creates `.venv` and installs the packages.
- **When it's ready,** the window prints the control page URL and the **API key**, then the browser opens `http://127.0.0.1:8998`.
- **Double-clicking `start.bat` does the same thing.**

**Step 3: set up in the browser** (Setup tab, top to bottom).

1. **System check.** It lists the OS, GPU, driver, VRAM needed vs. available, RAM, disk, llama.cpp, model files, port and ngrok. Before setup, "llama.cpp" and "Model files" show **✗ Missing**. That is expected.
2. **Install llama.cpp.** This downloads the latest Windows CUDA build from GitHub (about 500 MB) into `bin/llama`. When it finishes, the status shows `Installed: llama.cpp bXXXX (CUDA 12.x)`.
3. **Download the model.** Click **Download BF16**. This gets the model (17.5 GB) plus the vision file (1.7 GB) into `models/`. The progress bar shows GB and %. You can resume: if it stops, click Download again.
4. **Settings:** nothing to do. The defaults are in `data\config.json`. The note under Download shows how many layers will go on the GPU.

**Step 4: start the model.** On the **Dashboard**, click **Start**.
- The status goes from **Loading model...** to **Ready** in about 10–60 seconds.
- **VRAM** fills up to about 7–7.5 GB. That's expected: automatic mode uses the whole GPU. The Dashboard shows "Layers on GPU: 15 of 40 (rest on CPU)" or similar.
- **RAM** rises by about 13–15 GB, for the layers running on the CPU and the vision file.
- If it fails, a plain-English reason appears under the buttons. The full output is in `data\llama-server.log`.

**Step 5: test it.**
- **In the browser:** open the **Playground** tab and send a message. The answer streams in, with token count and speed under it.
- **From a terminal** on the same PC (no key needed locally):
  ```powershell
  curl.exe http://127.0.0.1:8998/v1/models
  curl.exe http://127.0.0.1:8998/v1/chat/completions -H "Content-Type: application/json" -d "{\"model\":\"glm-4.6v-flash\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hi\"}]}"
  ```
  The first command shows `"ready": true`. The second returns the answer as JSON. With BF16, expect it to take a few seconds.
- **Metrics tab:** the request appears with date and time, tokens, duration, speed, and the peak VRAM and model RAM during the request.

**Step 6: go public with ngrok** (optional on your PC).
```powershell
winget install ngrok.ngrok
ngrok config add-authtoken YOUR_TOKEN        # from https://dashboard.ngrok.com, one time
ngrok http 8998
```
- **The public URL** (`https://xxxx.ngrok-free.app`) appears in the control page header and in the **API** card on the Dashboard.
- **Check it works from the internet:** open the **API** tab and click **Run checks**. The host calls its own public URL through ngrok and checks that a call without the key is refused (401), that the key is accepted, and that a chat request gets an answer. If ngrok points at the wrong port, the tab says so.
- **Test it from another device:**
  ```bash
  curl https://xxxx.ngrok-free.app/v1/chat/completions \
    -H "Authorization: Bearer YOUR_API_KEY" -H "Content-Type: application/json" \
    -d '{"model":"glm-4.6v-flash","messages":[{"role":"user","content":"Hello"}]}'
  ```
- **Without the key** the answer is `401 Invalid or missing API key`.
- **Opening the public URL** in a browser gives `403`. That is on purpose: the control page only opens on the host PC.

**Stop everything:** press **Ctrl+C** in the host window. This also stops the model.

---

## 2. Deploy on the client PC

1. **Update the NVIDIA driver** on the client PC to the latest one (GeForce Experience / NVIDIA App, or nvidia.com). Restart.
2. **Copy the `for-client` folder** to the client PC, for example `C:\glm-host`.
   - **Don't copy** `.venv` (it's rebuilt automatically).
   - **Don't copy `data`** unless you want to keep the same API key and metrics. Without it, the client gets a fresh key.
   - **Do copy** `bin` and `models` if you want to skip the 19 GB of downloads. They work on any Windows PC.
3. **Install uv** on the client PC (Section 1, Step 1) and reopen PowerShell.
4. **Start the host.**
   ```powershell
   cd C:\glm-host
   uv run python run.py
   ```
5. **In the browser:** Setup, then **System check** (all ✓), Install llama.cpp, then Download (skip those two if you copied `bin` and `models`). Then **Dashboard → Start**.
6. **Set up ngrok** (Section 1, Step 6). Use a **fixed address** so the URL doesn't change after every restart. The free ngrok plan includes one static domain (dashboard.ngrok.com → Domains):
   ```powershell
   ngrok http 8998 --url=https://YOUR-NAME.ngrok-free.app
   ```
   Older ngrok versions use `--domain=YOUR-NAME.ngrok-free.app` instead of `--url`.
7. **Send whoever will call the API** the base URL `https://YOUR-NAME.ngrok-free.app/v1`, the API key (Dashboard → API card), and the model name `glm-4.6v-flash`.

### Keep it running after a restart

- **Model:** it loads automatically when the host starts (`"autostart": true` in `data\config.json`, on by default).
- **Start the host and ngrok when the user logs in** (run once in PowerShell; adjust the paths):
  ```powershell
  schtasks /Create /TN "GLM Host" /SC ONLOGON /F /TR "\"C:\glm-host\start.bat\""
  where.exe ngrok      # copy the path it prints into the next command
  schtasks /Create /TN "GLM ngrok" /SC ONLOGON /F /TR "\"C:\path\to\ngrok.exe\" http 8998 --url=https://YOUR-NAME.ngrok-free.app"
  ```
  To remove them: `schtasks /Delete /TN "GLM Host" /F` and `schtasks /Delete /TN "GLM ngrok" /F`.
- **Stop the PC from sleeping** (run once):
  ```powershell
  powercfg /change standby-timeout-ac 0
  powercfg /change hibernate-timeout-ac 0
  ```
- **Windows Update restarts:** set "active hours" in Windows Update settings so it doesn't restart during working hours.

---

## 3. Using the API

It works with any OpenAI-compatible client: Python `openai`, LangChain, n8n, Open WebUI, and others.

```python
from openai import OpenAI

client = OpenAI(base_url="https://YOUR-NAME.ngrok-free.app/v1", api_key="YOUR_API_KEY")
reply = client.chat.completions.create(
    model="glm-4.6v-flash",
    messages=[{"role": "user", "content": "Explain VRAM in one sentence."}],
)
print(reply.choices[0].message.content)
```

**Images** (when Vision is on): send a `content` list with a `{"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}` part.

**Endpoints:**

| Endpoint | Notes |
|---|---|
| `GET /v1/models` | The model name, and whether it's loaded |
| `POST /v1/chat/completions` | Streaming supported. Logged in Metrics |
| `POST /v1/completions` | Plain text completion. Logged in Metrics |

**Thinking:** GLM-4.6V-Flash may "think" before answering. The thinking text comes in `reasoning_content`; the answer is in `content`. If answers come back empty, raise `max_tokens`.

---

## 4. Settings (`data\config.json`) and speed on 8 GB VRAM

There is no settings form. To change something: **stop the host (Ctrl+C), edit `data\config.json` in Notepad, and start it again.** The file is created on the first run.

| Key | Default | When to change it |
|---|---|---|
| `quant` | `"BF16"` (unquantized, 17.5 GB) | Easier from the page: Setup → Download the model lists BF16, Q8_0, Q6_K and Q4_K_M; download any of them and click **Use this** to switch (a running model reloads). Too slow: `"Q8_0"` (9.3 GB, the 8-bit version; GGUF has no FP8) is almost identical in quality and about 2–3× faster. `"Q4_K_M"` (5.7 GB) fits fully on the GPU and is about 6–8× faster |
| `gpu_layers` | `-1` (automatic) | Out of memory: a fixed number 3–5 below what automatic picked (shown on the Dashboard). `99` only for files smaller than the GPU |
| `ctx` | `8192` | Long documents: `16384` works, but leaves 1–2 fewer layers on the GPU |
| `vision` | `"cpu"` | `"off"` if you only need text. `"gpu"` makes images faster but leaves fewer model layers on the GPU |
| `parallel` | `1` | 2+ lets several requests run at once, but the context is split between them |
| `autostart` / `open_browser` | `true` / `true` | Load the model / open this page when the host starts |
| `panel_port` / `llama_port` | `8998` / `8999` | Only if another program uses those ports |
| `extra_args` | `""` | Extra llama-server flags (advanced) |
| `api_key` | random | Delete the value (`""`) to get a new key on the next start, or click **New key** on the Dashboard |

**Speed to expect on an RTX 4060 with 32 GB RAM** (rough; it depends mostly on the RAM speed):

| File | Where it runs | Answer speed |
|---|---|---|
| BF16 (default, unquantized) | ~15 of 40 layers on GPU, rest on CPU | about 3–6 tokens/s |
| Q8_0 | ~25 of 40 layers on GPU | about 8–15 tokens/s |
| Q4_K_M | all on GPU | about 30–40 tokens/s |

Reading the prompt is faster than writing the answer, because the GPU still helps with it. Windows itself uses 0.3–0.8 GB of VRAM, so close games and other GPU-heavy apps.

---

**Memory readings in Metrics:** while each request runs, the host reads the GPU memory in use and the RAM of the model process (`llama-server`) twice a second. The table shows the peak of each, and how much it grew from the start of the request. VRAM is the whole GPU (Windows doesn't report it per program), so other GPU apps count too.

**Fonts:** the control page loads its fonts from Google Fonts. Without internet it falls back to Segoe UI and still works.

## 5. Troubleshooting

| Problem | Fix |
|---|---|
| `uv` is not recognized | Reopen PowerShell after installing uv. Or install it with `winget install --id=astral-sh.uv -e` |
| System check: "No NVIDIA GPU or driver found" | Install or update the NVIDIA driver, then restart the PC |
| "Not enough GPU memory" | Close other GPU apps and click Restart. If it still fails, set `gpu_layers` in `data\config.json` 3–5 below what the Dashboard shows |
| VRAM stays around 1 GB but RAM fills up (about 18 GB) | The model is running on the CPU only. The Dashboard shows a warning with the reason. Usually: update the NVIDIA driver, restart the PC, then Setup → Reinstall llama.cpp and Restart. To check by hand: `Select-String data\llama-server.log -Pattern "CUDA","offloaded","usable GPU"` should show `offloaded 15/41 layers to GPU` or similar |
| Answers are very slow | Expected with BF16 on an 8 GB GPU (Section 4). `"quant": "Q8_0"` gives near-identical quality at 2–3× the speed |
| You ran it before this change | Delete `data/config.json` (a new API key is made) or set `"repo": "unsloth/GLM-4.6V-Flash-GGUF"`, `"quant": "BF16"`, `"gpu_layers": -1` in it |
| "A DLL is missing (0xC0000135)" | Click **Reinstall llama.cpp**. If it still fails, install the *Microsoft Visual C++ Redistributable (x64)* |
| "This llama.cpp version is too old" | Click **Reinstall / update llama.cpp** in Setup |
| Model download stops | Click Download again. It resumes where it stopped |
| `503 model_not_ready` from the API | The model isn't loaded. Start it on the Dashboard |
| `401 Invalid or missing API key` | Send the header `Authorization: Bearer <key>` (key on the Dashboard) |
| `403` when opening the ngrok URL in a browser | Expected: the control page only opens on the host PC. The API at `/v1` works |
| ngrok shows a warning page in a browser | Only browsers see it. API clients don't. Or add the header `ngrok-skip-browser-warning: 1` |
| Port 8998 already in use | Change `panel_port` in `data/config.json` and use the new port in the ngrok command |

---

## 6. Security notes

- **Only the API is public.** The control page and `/api` refuse any request that comes through ngrok, or from anything other than this PC.
- **API key:** every call through ngrok needs it. Make a new one on the Dashboard (API card → New key) if it leaks; the old one stops working right away.
- **Keep `data/config.json` private.** It contains the key.
- **Prompts and answers are not saved.** The metrics store only time, status, token counts, duration, speed, VRAM and RAM readings, and the caller's IP address.
