const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const PORT = 3000;
const HOME = process.env.HOME;
const BASE_DIR = path.join(HOME, 'llama.cpp-vulkan', 'build-vulkan');
const MANAGE_SCRIPT = path.join(BASE_DIR, 'manage_llama_server.sh');
const LOG_FILE = path.join(BASE_DIR, 'llama-server.log');
const CONFIG_FILE = path.join(BASE_DIR, 'config.yaml');
const CONFIG_DIR = path.join(BASE_DIR, 'configs');
const MODELS_DIR = path.join(HOME, 'models');
const MODEL_NAME = 'FrogNano-4B-2609-Q4_K_M.gguf';
const ML = 'http://127.0.0.1:8081';

fs.mkdirSync(CONFIG_DIR, { recursive: true });

function run(cmd, args = [], timeout = 6000) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    return ((e.stdout || '') + '').toString().trim();
  }
}

let cachedPid = null;
function getStatus() {
  const out = run('pgrep', ['-f', `llama-server.*${MODEL_NAME}`]);
  const pids = out.split(/\s+/).filter(Boolean).map(Number).filter(n => n !== process.pid);
  cachedPid = pids.length ? pids[0] : null;
  return { running: !!cachedPid, pid: cachedPid };
}

function getSystemStats() {
  let mem = '';
  try { mem = fs.readFileSync('/proc/meminfo', 'utf8'); } catch {}
  const g = (re) => { const m = mem.match(re); return m ? Number(m[1]) : 0; };
  const totalKb = g(/MemTotal:\s+(\d+)/) || 11203072;
  const availKb = g(/MemAvailable:\s+(\d+)/) || 3600000;
  const totalMb = Math.round(totalKb / 1024);
  const usedMb = Math.round((totalKb - availKb) / 1024);
  const pct = totalKb ? Math.round((totalKb - availKb) / totalKb * 1000) / 10 : 0;

  let procRssMb = null;
  if (cachedPid) {
    const st = run('ps', ['-p', String(cachedPid), '-o', 'rss=']);
    const kb = Number(st);
    if (kb > 0) procRssMb = Math.round(kb / 1024);
  }

  const stats = { ramUsedMb: usedMb, ramTotalMb: totalMb, ramPct: pct, serverRssMb: procRssMb };

  let cpuTemp = null;
  const thermal = run('sh', ['-c', 'for f in /sys/class/thermal/thermal_zone*/temp /sys/devices/virtual/thermal/thermal_zone*/temp; do [ -r "$f" ] && echo "$f=$(cat $f)"; done | head -3']);
  if (thermal) {
    const vals = thermal.split('\n').map(l => Number(l.split('=')[1])).filter(n => n > 0);
    if (vals.length) cpuTemp = Math.round(Math.max(...vals) / 10) / 10;
  }
  stats.cpuTempC = cpuTemp;

  let batteryPct = null, batteryTemp = null, batteryStatus = null, batteryPlugged = null, batteryVoltage = null;
  const cap = run('sh', ['-c', 'cat /sys/class/power_supply/battery/capacity 2>/dev/null']);
  if (cap) batteryPct = Number(cap);
  const btemp = run('sh', ['-c', 'cat /sys/class/power_supply/battery/temp 2>/dev/null']);
  if (btemp) batteryTemp = Number(btemp) / 10;
  if (batteryPct === null || batteryTemp === null) {
    const tb = run('termux-battery-status', [], 8000);
    if (tb) {
      try {
        const j = JSON.parse(tb);
        batteryPct = batteryPct ?? j.percentage;
        batteryTemp = batteryTemp ?? j.temperature;
        batteryStatus = j.status ?? null;
        batteryPlugged = j.plugged ?? null;
        batteryVoltage = j.voltage ?? null;
      } catch {}
    }
  }
  stats.batteryPct = batteryPct;
  stats.batteryTempC = batteryTemp;
  stats.batteryStatus = batteryStatus;
  stats.batteryPlugged = batteryPlugged;
  stats.batteryVoltageMv = batteryVoltage;
  stats.deviceTempC = cpuTemp !== null ? cpuTemp : batteryTemp;

  return stats;
}

function getMetrics() {
  const raw = run('curl', ['-s', '--max-time', '2', `${ML}/metrics`]);
  const m = {};
  for (const line of raw.split('\n')) {
    if (line.startsWith('#') || !line.trim()) continue;
    const mm = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)\s+([0-9.eE+-]+)/);
    if (mm) m[mm[1]] = Number(mm[2]);
  }
  const healthRaw = run('curl', ['-s', '--max-time', '2', `${ML}/health`]);
  let health = null;
  try { health = JSON.parse(healthRaw); } catch {}
  return { metrics: m, health };
}

function getThroughput() {
  let content = '';
  try { content = fs.readFileSync(LOG_FILE, 'utf8').slice(-50000); } catch {}
  const find = (re) => {
    let last = null, m;
    const g = new RegExp(re, 'g');
    while ((m = g.exec(content)) !== null) last = Number(m[1]);
    return last;
  };
  const tpsGen = find(/eval time\s*=\s*[\d.]+\s*ms[^\n]*?([\d.]+)\s*tokens per second/g);
  const tpsPrompt = find(/prompt eval time\s*=\s*[\d.]+\s*ms[^\n]*?([\d.]+)\s*tokens per second/g);
  const lines = content.split('\n').filter(l => l.trim());
  return { tpsGen, tpsPrompt, lastLine: lines[lines.length - 1] || '' };
}

function readLogs(lines = 200) {
  try { return fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-lines).join('\n'); }
  catch { return ''; }
}

// ---------- MODELS ----------
function listModels() {
  let out = [];
  try {
    for (const f of fs.readdirSync(MODELS_DIR)) {
      if (!/\.gguf$/i.test(f)) continue;
      const p = path.join(MODELS_DIR, f);
      let size = 0, isLink = false;
      try {
        const st = fs.lstatSync(p);
        isLink = st.isSymbolicLink();
        const target = isLink ? fs.statSync(p) : st;
        size = target.size;
      } catch {}
      out.push({ name: f, sizeBytes: size, sizeGb: +(size / 1073741824).toFixed(2), symlink: isLink });
    }
  } catch {}
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// ---------- CONFIG YAML ----------
function parseYaml(text) {
  const out = {};
  for (let raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    out[key] = val;
  }
  return out;
}

function dumpYaml(obj) {
  const keys = ['model','alias','host','port','threads','threads_batch','ngl','ctx','batch','ubatch','flash_attn','ctk','ctv','parallel','metrics','extra','bin'];
  const order = [...keys.filter(k => k in obj), ...Object.keys(obj).filter(k => !keys.includes(k))];
  const lines = ['# llama.cpp launch parameters'];
  for (const k of order) {
    const v = obj[k] == null ? '' : String(obj[k]);
    lines.push(`${k}: ${v}`);
  }
  return lines.join('\n') + '\n';
}

function yamlKeyAllowed(k) { return /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(k); }

function readConfig() {
  let text = '';
  try { text = fs.readFileSync(CONFIG_FILE, 'utf8'); } catch {}
  return parseYaml(text || '');
}

function writeConfig(obj) {
  const clean = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (!yamlKeyAllowed(k)) continue;
    if (typeof v === 'string' && /[\r\n]/.test(v)) continue;
    clean[k] = v == null ? '' : (typeof v === 'object' ? '' : String(v));
  }
  fs.writeFileSync(CONFIG_FILE, dumpYaml(clean));
  return clean;
}

// Named configs saved list
function listConfigs() {
  const out = [];
  try {
    for (const f of fs.readdirSync(CONFIG_DIR)) {
      if (!/\.ya?ml$/i.test(f)) continue;
      let text = '';
      try { text = fs.readFileSync(path.join(CONFIG_DIR, f), 'utf8'); } catch {}
      const cfg = parseYaml(text);
      out.push({ id: f.replace(/\.ya?ml$/i, ''), file: f, model: cfg.model || '', alias: cfg.alias || '', ctx: cfg.ctx || '', ngl: cfg.ngl || '' });
    }
  } catch {}
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function configIdSafe(id) { return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id); }

// ---------- BENCHMARK ----------
let benchState = { running: false, startedAt: null, promptTokens: 0, genTokens: 0, iterations: 1, results: null };

function runBenchmark({ prompt, maxTokens, iterations }) {
  if (benchState.running) return Promise.reject(new Error('benchmark già in corso'));
  benchState = { running: true, startedAt: Date.now(), promptTokens: 0, genTokens: 0, iterations, results: null };
  return new Promise(async (resolve) => {
    const results = [];
    const promptText = prompt;
    let error = null;
    try {
      // swap in temp llama-server config: apply ctx/model via manage script? use current values already loaded
      for (let i = 0; i < iterations; i++) {
        const t0 = Date.now();
        const body = JSON.stringify({
          model: 'frognano-4b',
          messages: [{ role: 'user', content: promptText }],
          max_tokens: maxTokens,
          stream: false,
          temperature: 0.7
        });
        const out = run('curl', ['-s', '--max-time', '600', '-X', 'POST', `${ML}/v1/chat/completions`,
          '-H', 'Content-Type: application/json', '-d', body], 610000);
        const elapsed = Date.now() - t0;
        let json = null;
        try { json = JSON.parse(out); } catch {}
        if (!json || json.error) {
          error = (json && json.error && (json.error.message || JSON.stringify(json.error))) || 'risposta non valida';
          break;
        }
        const usage = json.usage || {};
        const timings = json.timings || {};
        results.push({
          run: i + 1,
          elapsedMs: elapsed,
          promptTokens: usage.prompt_tokens ?? null,
          genTokens: usage.completion_tokens ?? null,
          promptTps: timings.prompt_per_second ?? null,
          genTps: timings.predicted_per_second ?? null,
          promptN: timings.prompt_n ?? null,
          predictedN: timings.predicted_n ?? null
        });
      }
    } catch (e) {
      error = String(e);
    }
    const ok = results.filter(r => r.genTps);
    const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
    benchState = {
      running: false,
      startedAt: benchState.startedAt,
      finishedAt: Date.now(),
      iterations,
      promptTokens: avg(results.map(r => r.promptTokens).filter(n => n != null)),
      genTokens: avg(results.map(r => r.genTokens).filter(n => n != null)),
      results,
      summary: ok.length ? {
        avgGenTps: +avg(ok.map(r => r.genTps)).toFixed(3),
        avgPromptTps: +avg(results.map(r => r.promptTps).filter(n => n != null)).toFixed(3),
        avgElapsedMs: Math.round(avg(results.map(r => r.elapsedMs)))
      } : null,
      error
    };
    resolve(benchState);
  });
}

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const send = (code, type, body) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  };
  const readBody = async () => {
    let body = '';
    for await (const chunk of req) body += chunk;
    return body;
  };
  try {
    if (url.pathname === '/api/status') return send(200, 'application/json', JSON.stringify(getStatus()));

    if (url.pathname === '/api/stats') {
      const st = getStatus();
      const sys = getSystemStats();
      const met = getMetrics();
      const perf = getThroughput();
      const llm = st.running && met.health && met.health.status === 'ok' ? met.metrics : {};
      const m = (k) => met.metrics[k];
      const genTps = m('llamacpp:predicted_tokens_seconds') || llm['llama_tokens_per_second'] || perf.tpsGen || null;
      const promptTps = m('llamacpp:prompt_tokens_seconds') || llm['llama_prompt_tokens_per_second'] || perf.tpsPrompt || null;
      return send(200, 'application/json', JSON.stringify({
        status: st, system: sys, metrics: llm,
        tps: { generation: genTps, prompt: promptTps }, health: met.health
      }));
    }

    if (url.pathname === '/api/logs') {
      const lines = Math.min(Number(url.searchParams.get('lines') || 200), 2000);
      return send(200, 'text/plain', readLogs(lines));
    }

    if (url.pathname === '/api/action' && req.method === 'POST') {
      const body = await readBody();
      let action;
      try { action = JSON.parse(body).action; } catch { action = url.searchParams.get('action'); }
      const allowed = new Set(['start', 'stop', 'force-stop', 'restart']);
      if (!action || !allowed.has(action)) return send(400, 'application/json', JSON.stringify({ error: 'invalid action' }));
      spawn('bash', [MANAGE_SCRIPT, action], { detached: true, stdio: 'ignore' }).unref();
      return send(200, 'application/json', JSON.stringify({ ok: true, action }));
    }

    // ---- models ----
    if (url.pathname === '/api/models') {
      return send(200, 'application/json', JSON.stringify({ models: listModels(), current: readConfig().model || '' }));
    }

    // ---- config ----
    if (url.pathname === '/api/config' && req.method === 'GET') {
      return send(200, 'application/json', JSON.stringify({
        config: readConfig(), configs: listConfigs(), yaml: (() => { try { return fs.readFileSync(CONFIG_FILE, 'utf8'); } catch { return ''; } })()
      }));
    }
    if (url.pathname === '/api/config' && req.method === 'POST') {
      const body = await readBody();
      let data;
      try { data = JSON.parse(body); } catch { return send(400, 'application/json', JSON.stringify({ error: 'json non valido' })); }
      let cfg = data.config;
      if (typeof data.yaml === 'string' && !cfg) cfg = parseYaml(data.yaml);
      if (!cfg || typeof cfg !== 'object') return send(400, 'application/json', JSON.stringify({ error: 'config mancante' }));
      const clean = writeConfig(cfg);
      return send(200, 'application/json', JSON.stringify({ ok: true, config: clean }));
    }
    // upload YAML (raw text body or multipart-less json)
    if (url.pathname === '/api/config/upload' && req.method === 'POST') {
      const body = await readBody();
      let yaml = body;
      try { const j = JSON.parse(body); if (typeof j.yaml === 'string') yaml = j.yaml; } catch {}
      if (!yaml || !yaml.trim()) return send(400, 'application/json', JSON.stringify({ error: 'yaml vuoto' }));
      const cfg = parseYaml(yaml);
      if (!Object.keys(cfg).length) return send(400, 'application/json', JSON.stringify({ error: 'yaml non contiene chiavi valide' }));
      const clean = writeConfig(cfg);
      return send(200, 'application/json', JSON.stringify({ ok: true, config: clean }));
    }
    if (url.pathname === '/api/config/download') {
      let text = '';
      try { text = fs.readFileSync(CONFIG_FILE, 'utf8'); } catch {}
      res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'Content-Disposition': 'attachment; filename="config.yaml"', 'Cache-Control': 'no-store' });
      return res.end(text || dumpYaml(readConfig()));
    }
    // saved named configs
    if (url.pathname === '/api/config/save' && req.method === 'POST') {
      const body = await readBody();
      let d;
      try { d = JSON.parse(body); } catch { return send(400, 'application/json', JSON.stringify({ error: 'json non valido' })); }
      const id = String(d.id || '').trim();
      if (!configIdSafe(id)) return send(400, 'application/json', JSON.stringify({ error: 'nome non valido (lettere, numeri, . _ -)' }));
      const cfg = d.config || parseYaml(d.yaml || '');
      if (!cfg || !Object.keys(cfg).length) return send(400, 'application/json', JSON.stringify({ error: 'config mancante' }));
      const clean = {};
      for (const [k, v] of Object.entries(cfg)) {
        if (!yamlKeyAllowed(k)) continue;
        clean[k] = v == null ? '' : String(v);
      }
      fs.writeFileSync(path.join(CONFIG_DIR, id + '.yaml'), dumpYaml(clean));
      return send(200, 'application/json', JSON.stringify({ ok: true, id }));
    }
    if (url.pathname === '/api/config/load' && req.method === 'POST') {
      const body = await readBody();
      let d;
      try { d = JSON.parse(body); } catch { return send(400, 'application/json', JSON.stringify({ error: 'json non valido' })); }
      const id = String(d.id || '').trim();
      if (!configIdSafe(id)) return send(400, 'application/json', JSON.stringify({ error: 'nome non valido' }));
      const f = path.join(CONFIG_DIR, id + '.yaml');
      if (!fs.existsSync(f)) return send(404, 'application/json', JSON.stringify({ error: 'config non trovata' }));
      const text = fs.readFileSync(f, 'utf8');
      const cfg = parseYaml(text);
      writeConfig(cfg);
      return send(200, 'application/json', JSON.stringify({ ok: true, config: cfg, yaml: text }));
    }
    if (url.pathname === '/api/config/delete' && req.method === 'POST') {
      const body = await readBody();
      let d;
      try { d = JSON.parse(body); } catch { return send(400, 'application/json', JSON.stringify({ error: 'json non valido' })); }
      const id = String(d.id || '').trim();
      if (!configIdSafe(id)) return send(400, 'application/json', JSON.stringify({ error: 'nome non valido' }));
      const f = path.join(CONFIG_DIR, id + '.yaml');
      try { fs.unlinkSync(f); } catch { return send(404, 'application/json', JSON.stringify({ error: 'config non trovata' })); }
      return send(200, 'application/json', JSON.stringify({ ok: true }));
    }
    if (url.pathname === '/api/config/get' && req.method === 'GET') {
      const id = String(url.searchParams.get('id') || '').trim();
      if (!configIdSafe(id)) return send(400, 'application/json', JSON.stringify({ error: 'nome non valido' }));
      const f = path.join(CONFIG_DIR, id + '.yaml');
      if (!fs.existsSync(f)) return send(404, 'application/json', JSON.stringify({ error: 'config non trovata' }));
      return send(200, 'application/json', JSON.stringify({ yaml: fs.readFileSync(f, 'utf8'), config: parseYaml(fs.readFileSync(f, 'utf8')) }));
    }

    // ---- benchmark ----
    if (url.pathname === '/api/benchmark' && req.method === 'POST') {
      const body = await readBody();
      let d;
      try { d = JSON.parse(body); } catch { return send(400, 'application/json', JSON.stringify({ error: 'json non valido' })); }
      const prompt = (d.prompt && String(d.prompt).trim()) || 'Write a short haiku about the sea.';
      const maxTokens = Math.max(1, Math.min(4096, Number(d.maxTokens) || 128));
      const iterations = Math.max(1, Math.min(20, Number(d.iterations) || 1));
      if (benchState.running) return send(409, 'application/json', JSON.stringify({ error: 'benchmark già in corso' }));
      runBenchmark({ prompt, maxTokens, iterations }).catch(() => {});
      return send(200, 'application/json', JSON.stringify({ ok: true, started: true }));
    }
    if (url.pathname === '/api/benchmark/status') {
      return send(200, 'application/json', JSON.stringify(benchState));
    }

    // ---- static ----
    let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
    const rel = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, '');
    filePath = path.join(__dirname, rel);
    if (rel !== '/index.html' && rel !== 'index.html') return send(403, 'text/plain', 'Forbidden');
    fs.readFile(filePath, (err, content) => {
      if (err) return send(404, 'text/plain', 'Not found');
      send(200, 'text/html; charset=utf-8', content);
    });
  } catch (e) {
    send(500, 'application/json', JSON.stringify({ error: String(e) }));
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`FrogNano Dashboard: http://127.0.0.1:${PORT}`));
