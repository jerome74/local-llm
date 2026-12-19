# local-llm — Smart Llama Dashboard

Local llama.cpp (Vulkan) server manager for Termux/Android, with a browser dashboard.

## Components

| File | Role |
|---|---|
| `manage_llama_server.sh` | Bash manager for `llama-server`: start / stop / force-stop / restart / status / logs / print-cmd. Config-driven (`config.yaml`). |
| `config.yaml` | Active launch parameters (model, ctx, ngl, threads, batch, flash attn, caches, ...). |
| `configs/` | Saved named configurations (loadable from the dashboard). |
| `web-dashboard/server.js` | Node.js backend (no external deps): API + static server on `127.0.0.1:3000`. |
| `web-dashboard/index.html` | Single-page dashboard "Smart Llama Dashboard" (HUD style, tabs, Chart.js). |
| `web-dashboard/start-dashboard.sh` | Launcher. |

## Dashboard features (tabs)

- **Overview** — server status/health, RAM, server RSS, t/s (generation & prompt), device/battery temperature, live RAM and t/s charts.
- **Control** — start / stop / restart / force-stop.
- **Models** — scans `~/models/*.gguf`, lets you pick the model to use.
- **Config** — YAML editor + parameter form, download/upload YAML, saved config list (load/save/delete).
- **Benchmark** — runs a prompt against `POST /v1/chat/completions`, reports per-run and average gen/prompt t/s.
- **Logs** — live tail of `llama-server.log`.

## API

```
GET  /api/status
GET  /api/stats
GET  /api/logs?lines=N
POST /api/action              {"action":"start|stop|restart|force-stop"}
GET  /api/models
GET  /api/config
POST /api/config              {"config":{...}} | {"yaml":"..."}
POST /api/config/upload       {"yaml":"..."}
GET  /api/config/download     → config.yaml attachment
POST /api/config/save         {"id":"name","yaml":"..."}
POST /api/config/load         {"id":"name"}
POST /api/config/delete       {"id":"name"}
GET  /api/config/get?id=name
POST /api/benchmark           {"prompt":"...","maxTokens":128,"iterations":1}
GET  /api/benchmark/status
```

## Typical install (Termux)

```bash
# 1. llama.cpp Vulkan build
#    ~/llama.cpp-vulkan/build-vulkan/bin/llama-server
# 2. place the model in ~/models/
# 3. copy the manager scripts
cp manage_llama_server.sh config.yaml ~/llama.cpp-vulkan/build-vulkan/
cp -r web-dashboard ~/llama.cpp-vulkan/build-vulkan/
# 4. start the server
~/llama.cpp-vulkan/build-vulkan/manage_llama_server.sh start
# 5. start the dashboard (node)
~/llama.cpp-vulkan/build-vulkan/web-dashboard/start-dashboard.sh
# open http://127.0.0.1:3000
```

## Notes

- `manage_llama_server.sh` expects the paths in `config.yaml` (`bin`, `model`, ...). Defaults match
  a Termux layout under `~/llama.cpp-vulkan/build-vulkan/` and `~/models/`.
- No external npm dependencies; requires Node.js (v18+) and `curl` for metrics/benchmark.
- Device temperature uses `/sys/class/thermal` when readable; otherwise falls back to
  `termux-battery-status` temperature (needs the Termux:API app).
