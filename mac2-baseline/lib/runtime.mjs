// Shared runtime: CLI arg parsing, optional local GGUF discovery & pool, context clamping & token-budget fitting.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MODELS_DIR = path.join(ROOT, "models");
export const CHATS_DIR = () => process.env.CONVEY_CHAT_DIR || process.env.CHAT_DIR || path.join(ROOT, "chats");

// Ensure 127.0.0.1 / localhost loopback calls (e.g. managed mlx_lm.server) never route through corporate HTTP proxies
process.env.NO_PROXY = [...new Set([...(process.env.NO_PROXY || "").split(",").map((s) => s.trim()).filter(Boolean), "127.0.0.1", "localhost"])].join(",");
for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
  if (process.env[k]?.includes("<country-code>")) delete process.env[k];
}

export const DEFAULTS = {
  contextSize: 8192,
  temperature: 0.6,
  maxTokens: 1024,
  systemPrompt: "You are a helpful, concise assistant. Answer in Markdown.",
};

export const USAGE_COMMON = `  --model <spec>          brain/model spec (mlx, mlx:<repo>, apple-fm, apple-fm-pcc, url|model, or .gguf)
  --remote <url|model>    connect directly to an OpenAI-compatible server (e.g. http://127.0.0.1:8080/v1|default_model)
  --api-key <key>         Bearer API key for --remote (or OPENAI_API_KEY)
  --cpu                   force CPU for local .gguf inference (gpuLayers: 0)
  --context-size <n>      requested context window (default 8192; clamped to local model train context)
  --system "<prompt>"     system prompt override
  --temperature <n>       sampling temperature (default 0.6)
  --max-tokens <n>        reply token cap (default 1024)
  -h, --help              show help and exit`;

export function parseArgs(argv, extra = {}) {
  const a = {
    help: false, model: null, remote: null, apiKey: process.env.OPENAI_API_KEY || null,
    cpu: false, contextSize: DEFAULTS.contextSize,
    system: null, temperature: DEFAULTS.temperature, maxTokens: DEFAULTS.maxTokens,
    once: null, color: false, resume: undefined, port: null, host: null, open: false,
    modelExplicit: false, check: false, compare: false,
    ...extra,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    switch (k) {
      case "-h": case "--help": a.help = true; break;
      case "--model": a.model = next(); a.modelExplicit = true; break;
      case "--remote": a.remote = next(); a.modelExplicit = true; break;
      case "--api-key": a.apiKey = next(); break;
      case "--cpu": a.cpu = true; break;
      case "--context-size": a.contextSize = parseInt(next(), 10) || DEFAULTS.contextSize; break;
      case "--system": a.system = next(); break;
      case "--temperature": a.temperature = Number(next()); break;
      case "--max-tokens": a.maxTokens = parseInt(next(), 10) || DEFAULTS.maxTokens; break;
      case "--once": a.once = next(); break;
      case "--color": a.color = true; break;
      case "--port": a.port = parseInt(next(), 10); break;
      case "--host": a.host = next(); break;
      case "--lan": a.host = "0.0.0.0"; break;
      case "--open": a.open = true; break;
      case "--check": a.check = true; break;
      case "--compare": a.compare = true; break;
      case "--reports-wait": a.reportsWait = true; break;
      case "--reports-reply": a.reportsReply = argv[++i]; a._summary = argv[++i]; break;
      case "--no-restart": a.noRestart = true; break;
      case "--resume":
        if (argv[i + 1] && !argv[i + 1].startsWith("-")) a.resume = argv[++i];
        else a.resume = true;
        break;
      default:
        (a._ ||= []).push(k);
    }
  }
  if (a.remote && !a.model) {
    a.model = a.apiKey && !a.remote.split("|")[2]
      ? (a.remote.includes("|") ? `${a.remote}|${a.apiKey}` : `${a.remote}|default_model|${a.apiKey}`)
      : a.remote;
  }
  if (!Number.isFinite(a.temperature)) a.temperature = DEFAULTS.temperature;
  return a;
}

export function listModels(dir = MODELS_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith(".gguf"))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { file: f, path: path.join(dir, f), mtime: st.mtimeMs, size: st.size };
    })
    .sort((x, y) => y.mtime - x.mtime);
}

export function resolveModelPath(name, dir = MODELS_DIR) {
  if (!name) {
    const m = listModels(dir)[0];
    if (!m) throw new Error(`No .gguf files in ${dir}. Use MLX, apple-fm, --remote, or run npm run setup.`);
    return m.path;
  }
  if (fs.existsSync(name) && fs.statSync(name).isFile()) return path.resolve(name);
  const inDir = path.join(dir, path.basename(name));
  if (fs.existsSync(inDir) && fs.statSync(inDir).isFile()) return inDir;
  const fuzzy = listModels(dir).find((m) => m.file.toLowerCase().includes(String(name).toLowerCase()));
  if (fuzzy) return fuzzy.path;
  throw new Error(`Model not found: ${name}`);
}

export const modelLabel = (p) => path.basename(p).replace(/\.gguf$/i, "");

export function samplingOptions({ temperature = DEFAULTS.temperature, maxTokens = DEFAULTS.maxTokens } = {}) {
  return { temperature, minP: 0.05, topP: 0.9, maxTokens, dryRepeatPenalty: { strength: 0.8 } };
}

let _llamaPromise = null;
export async function getLlamaQuiet() {
  if (!_llamaPromise) {
    const { getLlama, LlamaLogLevel } = await import("node-llama-cpp");
    _llamaPromise = getLlama({ logLevel: LlamaLogLevel.error });
  }
  return _llamaPromise;
}

export function clampContextSizeForModel(requested, model) {
  const train = model?.trainContextSize || requested;
  return Math.max(512, Math.min(requested, train));
}

/** Smart compare mode: local GPU/VRAM-contending lanes run sequentially in 'auto'; remote/cloud lanes run simultaneously. */
export function resolveEffectiveCompareMode(mode, lanes) {
  if (mode === "sequential" || mode === "simultaneous") return mode;
  const heavyLocal = (l) => l.kind === "local" || l.kind === "mlx-managed";
  return lanes.length > 1 && lanes.every(heavyLocal) ? "sequential" : "simultaneous";
}

/** Pool of loaded local GGUF models: path -> { model, context, sequence, contextSize, onCpu }. */
export function createModelPool({ cpu = false, contextSize = DEFAULTS.contextSize } = {}) {
  const pool = new Map();
  async function load(modelPath) {
    if (pool.has(modelPath)) return pool.get(modelPath);
    const llama = await getLlamaQuiet();
    let model = null, context = null, onCpu = cpu;
    const attempt = async (gpu) => {
      model = await llama.loadModel({ modelPath, gpuLayers: gpu ? { fitContext: { contextSize } } : 0 });
      const size = clampContextSizeForModel(contextSize, model);
      context = await model.createContext({ contextSize: size, sequences: 1 });
      return size;
    };
    let size;
    try {
      if (cpu) throw Object.assign(new Error("cpu requested"), { cpuRequested: true });
      size = await attempt(true);
    } catch {
      try { await context?.dispose(); } catch {}
      try { await model?.dispose(); } catch {}
      model = context = null;
      onCpu = true;
      size = await attempt(false);
    }
    const entry = { model, context, sequence: context.getSequence(), contextSize: size, onCpu, path: modelPath };
    pool.set(modelPath, entry);
    return entry;
  }
  async function disposeAll() {
    for (const e of pool.values()) {
      try { await e.context.dispose(); } catch {}
      try { await e.model.dispose(); } catch {}
    }
    pool.clear();
  }
  return { load, disposeAll, pool };
}

export async function newSession(entry, systemPrompt, oldSession) {
  const { LlamaChatSession } = await import("node-llama-cpp");
  if (oldSession) { try { oldSession.dispose({ disposeSequence: false }); } catch {} }
  const seq = entry.sequence;
  if (seq.nextTokenIndex > 0) await seq.eraseContextTokenRanges([{ start: 0, end: seq.nextTokenIndex }]);
  return new LlamaChatSession({ contextSequence: seq, systemPrompt: systemPrompt || DEFAULTS.systemPrompt });
}

const FILE_BLOCK = /<file path="([^"]*)"[^>]*>\n([\s\S]*?)\n<\/file>/g;

/** Fit a user prompt (with <file> blocks) into a local model's remaining context budget. */
export function fitPromptToContext(prompt, entry, { usedTokens = 0, outputReserve = DEFAULTS.maxTokens, shiftMargin = 128 } = {}) {
  const ctxSize = entry.contextSize ?? entry.sequence?.contextSize ?? DEFAULTS.contextSize;
  const budget = Math.max(128, ctxSize - usedTokens - outputReserve - shiftMargin);
  const count = (s) => entry.model.tokenize(s).length;
  if (count(prompt) <= budget) return { prompt, trimmed: false, budget };
  const files = [...prompt.matchAll(FILE_BLOCK)];
  if (!files.length) return { prompt, trimmed: false, overBudget: true, budget };
  const build = (ratio) => prompt.replace(FILE_BLOCK, (_m, p, body) => {
    const keep = Math.floor(body.length * ratio);
    return `<file path="${p}">\n${body.slice(0, keep)}${keep < body.length ? "\n…[trimmed to fit context]" : ""}\n</file>`;
  });
  let lo = 0, hi = 1, best = build(0);
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2, cand = build(mid);
    if (count(cand) <= budget) { best = cand; lo = mid; } else hi = mid;
  }
  return { prompt: best, trimmed: true, budget };
}

export function usedTokens(entry) { return entry?.sequence?.nextTokenIndex ?? 0; }

export function openBrowser(url) {
  return import("node:child_process").then(({ spawn }) => {
    const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  });
}
