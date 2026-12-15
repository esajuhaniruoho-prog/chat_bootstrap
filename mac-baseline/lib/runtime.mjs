// Shared runtime: arg parsing, GGUF discovery, sampling defaults, model pool, context fitting.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MODELS_DIR = path.join(ROOT, "models");
export const CHATS_DIR = process.env.CONVEY_CHAT_DIR || path.join(ROOT, "chats"); // override: tests, alternate stores

export const DEFAULTS = {
  contextSize: 8192,
  temperature: 0.6,
  maxTokens: 1024,
  systemPrompt: "You are a helpful, concise assistant. Answer in Markdown.",
};

export const USAGE_COMMON = `  --model <path>          .gguf to load (default: newest in models/)
  --cpu                   force CPU (gpuLayers: 0)
  --context-size <n>      requested context (default 8192; clamped to the model's train context)
  --system "<prompt>"     system prompt
  --temperature <n>       sampling temperature (default 0.6)
  --max-tokens <n>        reply token cap (default 1024)
  -h, --help              this help`;

export function parseArgs(argv, extra = {}) {
  const a = {
    help: false, model: null, cpu: false, contextSize: DEFAULTS.contextSize,
    system: null, temperature: DEFAULTS.temperature, maxTokens: DEFAULTS.maxTokens,
    once: null, color: false, resume: undefined, port: null, open: false, modelExplicit: false,
    ...extra,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    switch (k) {
      case "-h": case "--help": a.help = true; break;
      case "--model": a.model = next(); a.modelExplicit = true; break;
      case "--cpu": a.cpu = true; break;
      case "--context-size": a.contextSize = parseInt(next(), 10) || DEFAULTS.contextSize; break;
      case "--system": a.system = next(); break;
      case "--temperature": a.temperature = Number(next()); break;
      case "--max-tokens": a.maxTokens = parseInt(next(), 10) || DEFAULTS.maxTokens; break;
      case "--once": a.once = next(); break;
      case "--color": a.color = true; break;
      case "--port": a.port = parseInt(next(), 10); break;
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
  if (!Number.isFinite(a.temperature)) a.temperature = DEFAULTS.temperature;
  return a;
}

export function listModels() {
  if (!fs.existsSync(MODELS_DIR)) return [];
  return fs.readdirSync(MODELS_DIR)
    .filter((f) => f.toLowerCase().endsWith(".gguf"))
    .map((f) => ({ file: f, path: path.join(MODELS_DIR, f), mtime: fs.statSync(path.join(MODELS_DIR, f)).mtimeMs,
                   size: fs.statSync(path.join(MODELS_DIR, f)).size }))
    .sort((x, y) => y.mtime - x.mtime);
}

export function resolveModelPath(name) {
  if (!name) {
    const m = listModels()[0];
    if (!m) throw new Error(`No .gguf files in ${MODELS_DIR}. Download one (see README).`);
    return m.path;
  }
  if (fs.existsSync(name)) return path.resolve(name);
  const inDir = path.join(MODELS_DIR, path.basename(name));
  if (fs.existsSync(inDir)) return inDir;
  const fuzzy = listModels().find((m) => m.file.toLowerCase().includes(String(name).toLowerCase()));
  if (fuzzy) return fuzzy.path;
  throw new Error(`Model not found: ${name}`);
}

export const modelLabel = (p) => path.basename(p).replace(/\.gguf$/i, "");

export function samplingOptions({ temperature = DEFAULTS.temperature, maxTokens = DEFAULTS.maxTokens } = {}) {
  // Non-greedy + DRY + token cap on EVERY prompt — node-llama-cpp defaults to greedy, which loops.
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

/** Pool of loaded local models: path -> { model, context, sequence, contextSize, onCpu }. */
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
    } catch (e) {
      try { await context?.dispose(); } catch {}
      try { await model?.dispose(); } catch {}
      model = context = null; onCpu = true;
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

/** Fresh LlamaChatSession on a pooled sequence (erasing previous tokens first). */
export async function newSession(entry, systemPrompt, oldSession) {
  const { LlamaChatSession } = await import("node-llama-cpp");
  if (oldSession) { try { oldSession.dispose({ disposeSequence: false }); } catch {} }
  const seq = entry.sequence;
  if (seq.nextTokenIndex > 0) await seq.eraseContextTokenRanges([{ start: 0, end: seq.nextTokenIndex }]);
  return new LlamaChatSession({ contextSequence: seq, systemPrompt: systemPrompt || DEFAULTS.systemPrompt });
}

const FILE_BLOCK = /<file path="([^"]*)">\n([\s\S]*?)\n<\/file>/g;

/** Fit a user prompt (with <file> blocks) into the model's remaining context budget. */
export function fitPromptToContext(prompt, entry, { usedTokens = 0, outputReserve = DEFAULTS.maxTokens, shiftMargin = 128 } = {}) {
  const budget = entry.contextSize - usedTokens - outputReserve - shiftMargin;
  const count = (s) => entry.model.tokenize(s).length;
  if (count(prompt) <= budget) return { prompt, trimmed: false };
  const files = [...prompt.matchAll(FILE_BLOCK)];
  if (!files.length) return { prompt, trimmed: false, overBudget: true };
  const build = (ratio) => prompt.replace(FILE_BLOCK, (_m, p, body) => {
    const keep = Math.floor(body.length * ratio);
    return `<file path="${p}">\n${body.slice(0, keep)}${keep < body.length ? "\n…[trimmed to fit context]" : ""}\n</file>`;
  });
  let lo = 0, hi = 1, best = build(0);
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2, cand = build(mid);
    if (count(cand) <= budget) { best = cand; lo = mid; } else hi = mid;
  }
  return { prompt: best, trimmed: true };
}

export function usedTokens(entry) { return entry?.sequence?.nextTokenIndex ?? 0; }

export function openBrowser(url) {
  return import("node:child_process").then(({ spawn }) => {
    const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  });
}
