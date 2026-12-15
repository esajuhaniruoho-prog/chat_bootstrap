// Pluggable backends: native Apple Silicon MLX (live :8080 or managed mlx_lm.server), native Apple Foundation Models
// (apple-fm on-device & apple-fm-pcc Private Cloud Compute), OpenAI-compatible URLs, Ollama, convey #tag brains, and local .gguf.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setMaxListeners } from "node:events";
import { listModels, resolveModelPath, modelLabel, samplingOptions, newSession, fitPromptToContext, DEFAULTS } from "./runtime.mjs";
import { listCachedMlxModels, resolveCachedMlxModel, findMlxServerBin, probeRunningMlxServer, ensureManagedMlxServer } from "./mlx-server.mjs";
import { probeAppleFm, streamAppleFm } from "./apple-fm.mjs";

setMaxListeners(200);

const HOME = os.homedir();
export const MLX_URL = process.env.FM_MLX_HOST
  ? process.env.FM_MLX_HOST.replace(/\/$/, "") + "/v1"
  : "http://127.0.0.1:8080/v1";
export const GW_URL = (process.env.FM_FREE_HOST || "http://127.0.0.1:3001/v1").replace(/\/$/, "");
export const CONVEY_BRAINS = ["remote", "mlx", "apple-fm"];
const APPLE_BIN = () => process.env.APPLE_BIN || path.join(HOME, "work/apple/bin");
const DISPATCH = () => process.env.NOTES_DISPATCH || path.join(HOME, "work/apple/config/notes-dispatch.json");
const AGGREGATE = new Set(["rfz-brain", "all-brain"]);
const MINI_ONLY = new Set(["pcc-brain", "ccfm"]);
const ON_MINI = () => (process.env.CONVEY_MINI_HOSTNAME ? new RegExp(process.env.CONVEY_MINI_HOSTNAME, "i").test(os.hostname()) : false) || process.env.CONVEY_ON_MINI === "1";
const shq = (a) => "'" + String(a).replace(/'/g, "'\\''") + "'";

export function localMachineLabel() {
  if (process.env.CHAT_MACHINE_NAME) return process.env.CHAT_MACHINE_NAME;
  if (process.env.CHAT_MINI_NAME && ON_MINI()) return process.env.CHAT_MINI_NAME;
  return process.platform === "darwin" ? "Mac" : process.platform === "win32" ? "Windows" : "Local";
}

export const MINI = process.env.CHAT_MINI_NAME || "CloudcityMacMini";
const ZBOOK = process.env.CHAT_ZBOOK_NAME || "Zbook";

export const prettyOllama = (t) => {
  const [fam, size] = String(t).split(":");
  const f = fam.charAt(0).toUpperCase() + fam.slice(1);
  return size && size !== "latest" ? `${f}-${size.toUpperCase()}` : f;
};

const CLOUD = {
  groq: ["Groq", "gpt-oss-120b"],
  gemini: ["Google", "gemini-3.1-pro-preview"],
  deepseek: ["DeepSeek", "deepseek (falls back to gpt-oss-120b)"],
  puter: ["Puter", "model varies"],
};

export function dispatchBrains({ includeAggregates = false, dedupe = true } = {}) {
  let tags = {};
  try { tags = JSON.parse(fs.readFileSync(DISPATCH(), "utf8")).tags || {}; } catch { return []; }
  const seen = new Set(), out = [];
  for (const [tag, v] of Object.entries(tags)) {
    if (!v.llm || (dedupe && seen.has(v.llm))) continue;
    if (!includeAggregates && AGGREGATE.has(v.llm.split(" ")[0])) continue;
    seen.add(v.llm);
    out.push({ tag, cmd: v.llm, label: v.label || tag, timeout: v.llm_timeout || 300 });
  }
  return out;
}

export function routeIfNew(name, route) {
  if (!route) return null;
  const model = String(route).split("/").pop();
  const n = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!model || ["defaultmodel", "pcc", "ondevice"].includes(n(model)) || n(name).includes(n(model))) return null;
  return route;
}

export const scrubHosts = (t) => {
  let out = String(t)
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/gi, "the remote machine")
    .replace(/(connect to host\s+)(?!the remote machine\b)[\w.-]+/gi, "$1the remote machine")
    .replace(/(resolve hostname\s+)(?!the remote machine\b)[\w.-]+/gi, "$1the remote machine");
  for (const w of (process.env.CHAT_SCRUB_WORDS || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    out = out.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "remote");
  }
  return out.replace(/(?:remote:\s*){2,}/gi, "remote: ");
};

const OLLAMA_DIRECT = {
  "zbook-brain": () => ({
    url: (process.env.ZBOOK_HOST || "http://127.0.0.1:11434").replace(/\/$/, ""),
    model: process.env.ZBOOK_MODEL || "qwen3:8b",
    options: { num_ctx: 4096, temperature: 0.3, num_predict: 900 },
  }),
};

function remoteLegModel(leg = "remote") {
  try { return JSON.parse(fs.readFileSync(path.join(HOME, "work/apple/config", `${leg}.json`), "utf8")).model; } catch { return "gemma4"; }
}
function remoteLegPretty(leg = "remote") {
  const m = remoteLegModel(leg);
  return /^gemma4:26b/i.test(m) ? "Gemma4-26B-A4B" : prettyOllama(m);
}

async function mlxServedModel() {
  const live = await probeRunningMlxServer(MLX_URL, 1200);
  if (live?.shortName && live.shortName !== "default_model") return live.shortName;
  const cached = listCachedMlxModels()[0];
  if (cached) return cached.shortName;
  return "MLX :8080";
}

async function machineModel(b) {
  const [bin, ...args] = b.cmd.split(" ");
  const arg = (f) => args[args.indexOf(f) + 1];
  if (bin === "mlx-brain") return [MINI, await mlxServedModel()];
  if (bin === "ccfm") return [MINI, "Apple Foundation Model"];
  if (bin === "pcc-brain") return [MINI, "Apple Foundation Model (Private Cloud Compute)"];
  if (bin === "zbook-brain") return [ZBOOK, prettyOllama(OLLAMA_DIRECT["zbook-brain"]().model)];
  if (bin === "notes-brain" && args.includes("--only")) return ["Remote", remoteLegPretty(arg("--only"))];
  if (bin === "cloud-brain") { const c = CLOUD[arg("--brain")]; if (c) return c; return ["Cloud", arg("--brain")]; }
  if (bin === "filechat") return ["Archive", `filechat (${arg("--session") || "retrieval"})`];
  return [b.label || bin, bin];
}

const brainLane = (b) => {
  if (b.cmd.split(" ")[0] === "mlx-brain") return { kind: "openai", url: MLX_URL, model: "default_model", timeout: b.timeout, name: `${b.tag} ${b.label}` };
  const direct = OLLAMA_DIRECT[b.cmd.split(" ")[0]];
  if (direct) {
    const d = direct();
    return { kind: "ollama", ...d, timeout: b.timeout, name: `${b.tag} ${b.label} · ${d.model}`, fallbackCmd: b.cmd };
  }
  return { kind: "brain", cmd: b.cmd, timeout: b.timeout, name: `${b.tag} ${b.label}` };
};

async function namedBrainLane(b) {
  const lane = brainLane(b);
  const [machine, model] = await machineModel(b);
  lane.name = `${machine}: ${model} (${b.tag})`;
  lane.tag = b.tag;
  return lane;
}

export function gatewayKey() {
  try { return fs.readFileSync(path.join(HOME, ".fm-free.key"), "utf8").trim(); } catch { return ""; }
}

const NON_CHAT = /(image|imagen|veo-|lyria|tts|audio|embedding|transcribe|translate|live|robotics|banana|computer-use|deep-research|guard|safety|nemotron-parse|hunyuanocr|diffusion|-fim|^modelsaqa$|pythia|cerebras-gpt|genie|omni-1\.|voxtral|riva-)/i;

export async function gatewayModels({ all = false, timeoutMs = 4000 } = {}) {
  const key = gatewayKey();
  if (!key) return [];
  const r = await fetch(GW_URL + "/models", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`gateway /models ${r.status}`);
  const ids = (await r.json()).data.map((m) => m.id);
  return all ? ids : ids.filter((id) => !NON_CHAT.test(id));
}

/** Discover running localhost OpenAI/Ollama servers (:8080 MLX, :11434 Ollama, :1234 LM Studio). */
export async function discoverLocalEndpoints(timeoutMs = 500) {
  const candidates = [
    ["mlx-http", "http://127.0.0.1:8080/v1"],
    ["ollama", "http://127.0.0.1:11434/v1"],
    ["lmstudio", "http://127.0.0.1:1234/v1"],
  ];
  const out = [];
  await Promise.all(candidates.map(async ([label, base]) => {
    try {
      const r = await fetch(`${base}/models`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return;
      const data = await r.json();
      for (const m of data?.data || []) {
        if (m?.id) out.push({ label, url: base, model: m.id, spec: `${base}|${m.id}` });
      }
    } catch {}
  }));
  return out;
}

function canReachMiniSsh() {
  if (process.env.CONVEY_MINI_SSH) return process.env.CONVEY_MINI_SSH;
  const sshCfg = path.join(HOME, ".ssh", "config");
  try {
    if (fs.existsSync(sshCfg) && /\bHost\s+mini\b/i.test(fs.readFileSync(sshCfg, "utf8"))) return "mini";
  } catch {}
  return null;
}

function hasConveyCmd(binName) {
  if (MINI_ONLY.has(binName) && !ON_MINI() && process.env.ALLOW_TERMINAL_POPUP !== "1") {
    return Boolean(canReachMiniSsh());
  }
  return fs.existsSync(path.join(APPLE_BIN(), binName)) || Boolean(canReachMiniSsh());
}

async function buildMlxLane(spec = "mlx") {
  const query = spec === "mlx" || spec === "#mlx" ? "" : spec.replace(/^mlx:/i, "");
  const live = await probeRunningMlxServer(MLX_URL, 700);
  const mach = process.env.FM_MLX_HOST ? MINI : localMachineLabel();

  if (live && (!query || live.modelId.toLowerCase().includes(query.toLowerCase()) || live.shortName.toLowerCase().includes(query.toLowerCase()))) {
    const label = live.shortName && live.shortName !== "default_model" ? live.shortName : (resolveCachedMlxModel(query)?.shortName || "MLX :8080");
    return { kind: "openai", url: MLX_URL, model: "default_model", name: `${mach}: ${label} (mlx)`, tag: "mlx" };
  }

  const cached = resolveCachedMlxModel(query);
  if (cached && findMlxServerBin()) {
    const tag = spec.startsWith("mlx:") ? spec : `mlx:${cached.shortName}`;
    return { kind: "mlx-managed", cached, spec: cached.repoId, name: `${localMachineLabel()}: ${cached.shortName} (${tag})`, tag };
  }
  if (query && findMlxServerBin()) {
    return { kind: "mlx-managed", cached: null, spec: query, name: `${localMachineLabel()}: ${query.split("/").pop()} (${spec})`, tag: spec };
  }
  const fallbackLabel = cached ? cached.shortName : "MLX :8080";
  return { kind: "openai", url: MLX_URL, model: "default_model", name: `${mach}: ${fallbackLabel} (mlx)`, tag: "mlx" };
}

function buildAppleFmLane(mode, tag) {
  if (mode === "pcc" && (process.env.APPLE_FM_PCC_CMD || (ON_MINI() && fs.existsSync(path.join(APPLE_BIN(), "pcc-brain"))) || canReachMiniSsh())) {
    const cmd = process.env.APPLE_FM_PCC_CMD || "pcc-brain";
    return { kind: "brain", cmd, timeout: 180, name: `${!ON_MINI() && canReachMiniSsh() ? MINI : localMachineLabel()}: Apple Foundation Model (Private Cloud Compute) (${tag})`, tag };
  }
  const label = mode === "pcc" ? "Apple Foundation Model (Private Cloud Compute)" : "Apple Foundation Model";
  return { kind: "apple-fm", mode, name: `${localMachineLabel()}: ${label} (${tag})`, tag };
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };
const localLane = (p) => ({ kind: "local", path: p, name: modelLabel(p), tag: modelLabel(p) });
const conveyLane = (b) => {
  if (!CONVEY_BRAINS.includes(b)) throw new Error(`unknown convey brain: ${b} (have ${CONVEY_BRAINS.join(", ")})`);
  return { kind: "convey", brain: b, name: `convey:${b}`, tag: `convey:${b}` };
};
const gwLane = (id) => ({ kind: "openai", url: GW_URL, model: id, apiKey: gatewayKey(), name: `gw:${id}`, tag: `gw:${id}` });

/** Turn target spec strings or {url, model, apiKey} objects into runnable lane descriptors. */
export async function resolveTargets(specs) {
  const out = [];
  for (const s of specs) {
    if (s && typeof s === "object") {
      out.push({ kind: "openai", url: s.url, model: s.model || "default_model", apiKey: s.apiKey, name: s.name || `${s.model || "default_model"}@${hostOf(s.url)}`, tag: `${s.url}|${s.model || "default_model"}` });
      continue;
    }
    const spec = String(s || "").trim();
    if (!spec) continue;
    if (spec === "all") {
      const parts = ["local:all"];
      if (dispatchBrains().length) parts.push("tags:all");
      parts.push("mlx");
      if (process.platform === "darwin") parts.push("apple-fm");
      if (gatewayKey()) parts.push("gw:all");
      out.push(...(await resolveTargets(parts)));
      continue;
    }
    if (spec === "tags:all") {
      const dbs = dispatchBrains();
      if (dbs.length) {
        for (const b of dbs) out.push(await namedBrainLane(b));
      } else {
        for (const fb of await discoverDefaultSpecs()) out.push(...(await resolveTargets([fb])));
      }
      continue;
    }
    if (spec === "apple-fm" || (spec.toLowerCase() === "#applefm" && !dispatchBrains({ includeAggregates: true, dedupe: false }).some((x) => x.tag.toLowerCase() === "#applefm"))) {
      out.push(buildAppleFmLane("on-device", spec));
      continue;
    }
    if (spec === "apple-fm-pcc" || spec === "pcc" || (spec.toLowerCase() === "#pcc" && !dispatchBrains({ includeAggregates: true, dedupe: false }).some((x) => x.tag.toLowerCase() === "#pcc"))) {
      out.push(buildAppleFmLane("pcc", spec === "pcc" ? "apple-fm-pcc" : spec));
      continue;
    }
    if (spec === "mlx" || spec.startsWith("mlx:") || (spec.toLowerCase() === "#mlx" && !dispatchBrains({ includeAggregates: true, dedupe: false }).some((x) => x.tag.toLowerCase() === "#mlx"))) {
      out.push(await buildMlxLane(spec));
      continue;
    }
    if (spec.startsWith("#")) {
      const b = dispatchBrains({ includeAggregates: true, dedupe: false }).find((x) => x.tag.toLowerCase() === spec.toLowerCase());
      if (!b) throw new Error(`no brain for ${spec} (notes-dispatch.json not configured for ${spec})`);
      out.push(await namedBrainLane(b));
      continue;
    }
    if (spec === "local:all") { for (const m of listModels()) out.push(localLane(m.path)); continue; }
    if (spec === "convey:all") { for (const b of CONVEY_BRAINS) out.push(conveyLane(b)); continue; }
    if (spec === "gw:all") { for (const id of await gatewayModels()) out.push(gwLane(id)); continue; }
    if (spec.startsWith("convey:")) { out.push(conveyLane(spec.slice(7))); continue; }
    if (spec.startsWith("gw:")) { out.push(gwLane(spec.slice(3))); continue; }
    if (/^https?:\/\//i.test(spec)) {
      const [url, model = "default_model", apiKey] = spec.split("|");
      out.push({ kind: "openai", url, model, apiKey: apiKey || process.env.OPENAI_API_KEY || undefined, name: `${model}@${hostOf(url)}`, tag: `${url}|${model}` });
      continue;
    }
    if (spec.startsWith("ollama:")) {
      const model = spec.slice(7);
      const url = (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/$/, "");
      out.push({ kind: "ollama", url, model, name: `${localMachineLabel()}: ${prettyOllama(model)} (${spec})`, tag: spec });
      continue;
    }
    // Check if spec matches a cached MLX shortName before falling back to local .gguf
    const cachedMlx = resolveCachedMlxModel(spec);
    if (cachedMlx && (cachedMlx.shortName.toLowerCase() === spec.toLowerCase() || cachedMlx.repoId.toLowerCase() === spec.toLowerCase()) && findMlxServerBin()) {
      out.push(await buildMlxLane(`mlx:${cachedMlx.shortName}`));
      continue;
    }
    out.push(localLane(resolveModelPath(spec)));
  }
  return out;
}

/** Discover environment-appropriate default specs (no hardcoded unreachable hosts). */
export async function discoverDefaultSpecs() {
  const specs = [];
  if (process.env.OPENAI_BASE_URL) {
    specs.push(`${process.env.OPENAI_BASE_URL.replace(/\/$/, "")}|${process.env.OPENAI_MODEL || "default_model"}`);
  }
  const liveMlx = await probeRunningMlxServer(MLX_URL, 450);
  if (liveMlx) specs.push("mlx");
  const allMlx = listCachedMlxModels();
  for (const m of allMlx.filter((x) => x.complete !== false)) {
    const s = `mlx:${m.shortName}`;
    if (!specs.includes(s)) specs.push(s);
  }
  if (process.platform === "darwin") {
    const fm = probeAppleFm();
    if (fm.onDevice === "available") specs.push("apple-fm");
    if (fm.pcc === "available" && (fm.pccEntitled || fm.shortcut || hasConveyCmd("pcc-brain"))) specs.push("apple-fm-pcc");
  }
  for (const m of allMlx.filter((x) => x.complete === false)) {
    const s = `mlx:${m.shortName}`;
    if (!specs.includes(s)) specs.push(s);
  }
  for (const b of dispatchBrains()) {
    if (!specs.includes(b.tag)) specs.push(b.tag);
  }
  for (const ep of await discoverLocalEndpoints(400)) {
    if (ep.label === "mlx-http" && specs.includes("mlx")) continue;
    if (!specs.includes(ep.spec)) specs.push(ep.spec);
  }
  for (const g of listModels()) {
    const lbl = modelLabel(g.path);
    if (!specs.includes(lbl)) specs.push(lbl);
  }
  return specs;
}

/** Create a stateful streaming filter that strips leading <think>...</think> blocks across arbitrary token chunks. */
export function createThinkStripper(push) {
  if (process.env.CHAT_KEEP_THINK === "1") return push;
  let state = "start"; // "start" | "in_think" | "pass"
  let buf = "";
  return (chunk) => {
    if (!chunk) return;
    if (state === "pass") { push(chunk); return; }
    buf += chunk;
    if (state === "start") {
      const trimmed = buf.trimStart();
      if (!trimmed) return;
      if ("<think>".startsWith(trimmed) && trimmed.length < 7) return;
      if (trimmed.startsWith("<think>")) {
        state = "in_think";
        buf = trimmed.slice(7);
      } else {
        state = "pass";
        const out = buf;
        buf = "";
        push(out);
        return;
      }
    }
    if (state === "in_think") {
      const end = buf.indexOf("</think>");
      if (end >= 0) {
        state = "pass";
        const rest = buf.slice(end + 8).replace(/^\r?\n+/, "");
        buf = "";
        if (rest) push(rest);
      }
    }
  };
}

/**
 * Run one lane. onToken(textChunk) streams.
 * Returns {model, text, tokens, elapsedSec, tokPerSec, stopped, error, route}.
 */
export async function runLane(lane, prompt, ctx, onToken = () => {}) {
  const t0 = Date.now();
  let text = "", tokens = 0, stopped = false, error = null, route = null;
  const rawPush = (s) => { if (!s) return; text += s; tokens++; onToken(s); };
  const push = createThinkStripper(rawPush);
  try {
    if (lane.kind === "local") {
      const entry = await ctx.pool.load(lane.path);
      const session = await newSession(entry, ctx.systemPrompt);
      const fitted = fitPromptToContext(prompt, entry, { usedTokens: 0, outputReserve: ctx.maxTokens });
      try {
        await session.prompt(fitted.prompt, {
          ...samplingOptions(ctx), signal: ctx.signal, stopOnAbortSignal: true,
          onTextChunk: push,
        });
      } finally { session.dispose({ disposeSequence: false }); }
      stopped = !!ctx.signal?.aborted;
    } else if (lane.kind === "mlx-managed") {
      const srv = await ensureManagedMlxServer(lane.cached || lane.spec, { signal: ctx.signal });
      const r = await streamOpenAI({ ...lane, url: srv.url, model: srv.model }, prompt, ctx, push);
      stopped = r.stopped;
      route = srv.repoId;
    } else if (lane.kind === "apple-fm") {
      const r = await streamAppleFm({
        mode: lane.mode,
        prompt,
        systemPrompt: ctx.systemPrompt,
        temperature: ctx.temperature,
        maxTokens: ctx.maxTokens,
        signal: ctx.signal,
        onToken: push,
      });
      stopped = r.stopped;
      route = r.route;
    } else if (lane.kind === "openai") {
      const r = await streamOpenAI(lane, prompt, ctx, push);
      stopped = r.stopped;
      route = r.route;
    } else if (lane.kind === "ollama") {
      const r = await streamOllama(lane, prompt, ctx, push);
      stopped = r.stopped;
      route = r.route;
    } else if (lane.kind === "convey" || lane.kind === "brain") {
      const r = lane.kind === "brain"
        ? await runBrainCmd(lane.cmd.split(" "), prompt, { ...ctx, remoteTimeoutSec: lane.timeout })
        : await runConveyBrain(lane.brain, prompt, ctx);
      route = r.route;
      stopped = r.stopped;
      push(r.text);
      tokens = Math.max(1, Math.round(r.text.length / 4));
    }
  } catch (e) {
    if (ctx.signal?.aborted) stopped = true;
    else error = String(e?.message || e);
  }
  const elapsedSec = +((Date.now() - t0) / 1000).toFixed(2);
  return {
    model: lane.name,
    route: routeIfNew(lane.name, route),
    text,
    tokens,
    elapsedSec,
    tokPerSec: elapsedSec ? +(tokens / elapsedSec).toFixed(1) : 0,
    stopped,
    error,
  };
}

async function streamOllama(lane, prompt, ctx, push) {
  const messages = [...(ctx.systemPrompt ? [{ role: "system", content: ctx.systemPrompt }] : []), ...(ctx.history || []), { role: "user", content: prompt }];
  const timeout = AbortSignal.timeout((lane.timeout || 600) * 1000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const res = await fetch(lane.url + "/api/chat", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: lane.model, messages, stream: true, think: false, options: lane.options }),
  });
  if (!res.ok) throw new Error(`${lane.url} ${res.status} ${(await res.text()).slice(0, 200)}`);
  const dec = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const j = JSON.parse(line);
        if (j.error) throw new Error(j.error);
        push(j.message?.content || "");
        if (j.done) return { stopped: false, route: `${(lane.tag || lane.name.split(" ")[0]).replace(/^#/, "")}/${lane.model}` };
      }
    }
  } catch (e) {
    if (ctx.signal?.aborted) return { stopped: true, route: null };
    throw e;
  }
  return { stopped: false, route: lane.model };
}

async function streamOpenAI(lane, prompt, ctx, push) {
  const messages = [...(ctx.systemPrompt ? [{ role: "system", content: ctx.systemPrompt }] : []), ...(ctx.history || []), { role: "user", content: prompt }];
  const timeout = AbortSignal.timeout((ctx.remoteTimeoutSec || 300) * 1000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const isMlx = lane.isMlx || lane.tag === "mlx" || String(lane.tag || "").startsWith("mlx:");
  const res = await fetch(lane.url.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", ...(lane.apiKey ? { Authorization: `Bearer ${lane.apiKey}` } : {}) },
    body: JSON.stringify({
      model: lane.model,
      messages,
      stream: true,
      temperature: ctx.temperature ?? DEFAULTS.temperature,
      max_tokens: ctx.maxTokens ?? DEFAULTS.maxTokens,
      ...(isMlx && process.env.MLX_THINK !== "1" ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
  const ct = res.headers.get("content-type") || "";
  let route = null;
  if (!ct.includes("event-stream")) {
    const d = await res.json();
    route = d.model || null;
    push(d.choices?.[0]?.message?.content || "");
    return { stopped: false, route };
  }
  const dec = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return { stopped: false, route };
        try {
          const j = JSON.parse(data);
          route ||= j.model || null;
          if (j.error) throw new Error(typeof j.error === "string" ? j.error : JSON.stringify(j.error));
          push(j.choices?.[0]?.delta?.content || "");
        } catch (e) {
          if (e instanceof SyntaxError) continue;
          throw e;
        }
      }
    }
  } catch (e) {
    if (ctx.signal?.aborted) return { stopped: true, route };
    throw e;
  }
  return { stopped: false, route };
}

function runConveyBrain(brain, prompt, ctx) {
  return runBrainCmd(["notes-brain", "--only", brain, "--timeout", String(ctx.remoteTimeoutSec || 300)], prompt, ctx);
}

function runBrainCmd(argv, prompt, ctx) {
  return new Promise((resolve, reject) => {
    const [cmd, ...rest] = argv;
    const args = [...rest];
    if (ctx.systemPrompt) args.push("--system", ctx.systemPrompt);
    let bin = cmd.includes("/") ? cmd : path.join(APPLE_BIN(), cmd), argl = args;
    if (MINI_ONLY.has(path.basename(cmd)) && !ON_MINI() && process.env.ALLOW_TERMINAL_POPUP !== "1") {
      const miniHost = canReachMiniSsh();
      if (!miniHost) {
        return reject(new Error(`${path.basename(cmd)} is Mini-only (skipped locally so it never pops open Terminal.app; set CONVEY_MINI_SSH to run on Mini)`));
      }
      argl = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", miniHost,
        [(process.env.REMOTE_APPLE_BIN || "~/work/apple/bin") + "/" + path.basename(cmd), ...args].map(shq).join(" ")];
      bin = "ssh";
    }
    const p = spawn(bin, argl, { stdio: ["pipe", "pipe", "pipe"] });
    const killer = setTimeout(() => p.kill("SIGTERM"), ((ctx.remoteTimeoutSec || 300) + 60) * 1000);
    let out = "", err = "", stopped = false;
    const onAbort = () => { stopped = true; p.kill("SIGTERM"); };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      clearTimeout(killer);
      if (code === 75) return reject(new Error("brain busy/unavailable (exit 75) — retry later"));
      ctx.signal?.removeEventListener("abort", onAbort);
      const route = (err.match(/route=(\S+)/) || [])[1] || null;
      if (stopped) return resolve({ text: out.trim(), route, stopped: true });
      if (code !== 0 || !out.trim()) return reject(new Error(err.trim().split("\n").slice(-2).join(" ").slice(0, 400) || `exit ${code}`));
      resolve({ text: out.trim(), route, stopped: false });
    });
    p.stdin.end(prompt);
  });
}
