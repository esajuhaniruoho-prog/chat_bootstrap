// Compare lanes: local .gguf, any OpenAI-compatible URL, and the CONVEY brains.
//
// Target spec strings (CLI /compare, POST /api/compare, sweep.mjs):
//   <file.gguf | fuzzy name>        local model from models/
//   https://host/v1|<model>         remote OpenAI-compatible endpoint (optional apiKey in object form)
//   mlx                             the Mini's MLX server (:8080, default_model) — streamed
//   convey:remote                   Remote model via apple/bin/notes-brain --only
//   convey:mlx / convey:apple-fm    same adapter, other legs (Apple FM = fmremote)
//   gw:<model>                      a FreeLLMAPI gateway model on the Mini (:3001, key ~/.fm-free.key)
//   convey:all                      every convey brain above (remote, mlx, apple-fm)
//   gw:all                          every chat-capable gateway model (live /v1/models, filtered)
//   all                             local ggufs + convey:all + gw:all
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setMaxListeners } from "node:events";
setMaxListeners(200); // one abort signal fans out to every lane
import { listModels, resolveModelPath, modelLabel, samplingOptions, newSession, fitPromptToContext, DEFAULTS } from "./runtime.mjs";

const HOME = os.homedir();
export const NOTES_BRAIN = process.env.NOTES_BRAIN || path.join(HOME, "work/apple/bin/notes-brain");
export const MLX_URL = process.env.FM_MLX_HOST
  ? process.env.FM_MLX_HOST.replace(/\/$/, "") + "/v1"
  : "http://127.0.0.1:8080/v1";
export const GW_URL = (process.env.FM_FREE_HOST || "http://127.0.0.1:3001/v1").replace(/\/$/, "");
export const CONVEY_BRAINS = ["remote", "mlx", "apple-fm"];
const APPLE_BIN = process.env.APPLE_BIN || path.join(HOME, "work/apple/bin");
const DISPATCH = process.env.NOTES_DISPATCH || path.join(HOME, "work/apple/config/notes-dispatch.json");
// Aggregators (they call the other brains themselves) — only run when named explicitly.
const AGGREGATE = new Set(["rfz-brain", "all-brain"]);
// Brains that only work ON the Mini (PCC refuses outside the Mini's Terminal.app). Off-Mini they
// are run over ssh, never locally — locally pcc-brain would pop a Terminal window on this Mac.
const MINI_ONLY = new Set(["pcc-brain", "ccfm"]); // ccfm off-Mini would use the slow Syncthing relay (fmremote)
const ON_MINI = (process.env.CONVEY_MINI_HOSTNAME ? new RegExp(process.env.CONVEY_MINI_HOSTNAME, "i").test(os.hostname()) : false) || process.env.CONVEY_ON_MINI === "1";
const MINI_SSH = process.env.CONVEY_MINI_SSH || "mini";
const shq = (a) => "'" + String(a).replace(/'/g, "'\\''") + "'";

/** The Notes #tag brain registry → [{tag, cmd, label, timeout}], one per distinct command. */
export function dispatchBrains({ includeAggregates = false, dedupe = true } = {}) {
  let tags = {};
  try { tags = JSON.parse(fs.readFileSync(DISPATCH, "utf8")).tags || {}; } catch { return []; }
  const seen = new Set(), out = [];
  for (const [tag, v] of Object.entries(tags)) {
    if (!v.llm || (dedupe && seen.has(v.llm))) continue;
    if (!includeAggregates && AGGREGATE.has(v.llm.split(" ")[0])) continue;
    seen.add(v.llm);
    out.push({ tag, cmd: v.llm, label: v.label || tag, timeout: v.llm_timeout || 300 });
  }
  return out;
}
// Every lane is named "Machine: Model" — where it runs, then exactly what runs there.
export const MINI = process.env.CHAT_MINI_NAME || "CloudcityMacMini";
const ZBOOK = process.env.CHAT_ZBOOK_NAME || "Zbook";
/** "qwen3:8b" → "Qwen3-8B" (an Ollama tag spelled the way the model is named). */
export const prettyOllama = (t) => { const [fam, size] = String(t).split(":"); const f = fam.charAt(0).toUpperCase() + fam.slice(1);
  return size && size !== "latest" ? `${f}-${size.toUpperCase()}` : f; };
const CLOUD = { groq: ["Groq", "gpt-oss-120b"], gemini: ["Google", "gemini-3.1-pro-preview"], deepseek: ["DeepSeek", "deepseek (falls back to gpt-oss-120b)"], puter: ["Puter", "model varies"] };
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
  const m = await declaredModel(b.cmd);
  return [b.label || bin, m || bin];
}
async function namedBrainLane(b) {
  const lane = brainLane(b);
  const [machine, model] = await machineModel(b);
  lane.name = `${machine}: ${model} (${b.tag})`; lane.tag = b.tag;
  return lane;
}
/** "→ mlx/Qwen3-4B…" beside "CloudcityMacMini: Qwen3-4B… (#mlx)" says the model twice: keep the route only
 *  when the brain handed the question to a DIFFERENT model (DeepSeek → gpt-oss-120b). */
export function routeIfNew(name, route) {
  if (!route) return null;
  const model = String(route).split("/").pop();
  const n = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!model || ["defaultmodel", "pcc"].includes(n(model)) || n(name).includes(n(model))) return null;
  return route;
}
/** Hostnames of private machines never reach the screen: say which machine KIND failed, not its address. */
export const scrubHosts = (t) => String(t).replace(/\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/gi, "the remote machine")
  .replace(/(connect to host\s+)(?!the remote machine\b)[\w.-]+/gi, "$1the remote machine").replace(/(?:remote:\s*){2,}/gi, "remote: ");

// Brains that are just one Ollama box: stream straight from it (the brain script waits for the whole answer).
const OLLAMA_DIRECT = {
  "zbook-brain": () => ({ url: (process.env.ZBOOK_HOST || "http://127.0.0.1:11434").replace(/\/$/, ""),
                          model: process.env.ZBOOK_MODEL || "qwen3:8b", options: { num_ctx: 4096, temperature: 0.3, num_predict: 900 } }),
};
// What model each brain runs — read from where that brain itself gets it, so every lane names its model.
let _mlxModel = null;
async function mlxServedModel() {
  if (_mlxModel) return _mlxModel;
  try {
    const r = await fetch(MLX_URL + "/models", { signal: AbortSignal.timeout(3000) });
    const ids = (await r.json()).data.map((m) => m.id).filter((id) => id !== "default_model");
    if (ids[0]) _mlxModel = ids[0].split("/").pop();
  } catch {}
  return _mlxModel || "MLX :8080 (unreachable)";
}
function remoteLegPretty(leg = "remote") {
  const m = remoteLegModel(leg); return /^gemma4:26b/i.test(m) ? "Gemma4-26B-A4B" : prettyOllama(m);
}
function remoteLegModel(leg = "remote") {
  try { return JSON.parse(fs.readFileSync(path.join(HOME, "work/apple/config", `${leg}.json`), "utf8")).model; } catch { return "gemma4"; }
}
async function declaredModel(cmd) {
  const [bin, ...args] = cmd.split(" ");
  const brain = args[args.indexOf("--brain") + 1];
  const only = args[args.indexOf("--only") + 1];
  if (bin === "mlx-brain") return await mlxServedModel();
  if (bin === "ccfm") return "Apple Foundation Model (on-device, Mini)";
  if (bin === "pcc-brain") return "Apple Foundation Model on Private Cloud Compute";
  if (bin === "notes-brain" && only) return remoteLegModel(only);
  if (bin === "cloud-brain") return { groq: "gpt-oss-120b", gemini: "gemini-3.1-pro-preview", deepseek: "deepseek (falls back to gpt-oss-120b)", puter: "Puter (model varies)" }[brain] || brain;
  if (bin === "filechat") return "filechat (archive retrieval)";
  return null;
}

const brainLane = (b) => {
  // mlx-brain only returns the finished answer; the Mini's MLX server streams, so talk to it directly
  // (in /compare the lane used to sit on "waiting…" while it was in fact working).
  if (b.cmd.split(" ")[0] === "mlx-brain") return { kind: "openai", url: MLX_URL, model: "default_model", timeout: b.timeout, name: `${b.tag} ${b.label}` };
  const direct = OLLAMA_DIRECT[b.cmd.split(" ")[0]];
  if (direct) { const d = direct(); return { kind: "ollama", ...d, timeout: b.timeout, name: `${b.tag} ${b.label} · ${d.model}`, fallbackCmd: b.cmd }; }
  return { kind: "brain", cmd: b.cmd, timeout: b.timeout, name: `${b.tag} ${b.label}` };
};

export function gatewayKey() {
  try { return fs.readFileSync(path.join(HOME, ".fm-free.key"), "utf8").trim(); } catch { return ""; }
}

// Gateway ids that are not text-chat models (image/video/audio/tts/embeddings/guards/parsers…).
const NON_CHAT = /(image|imagen|veo-|lyria|tts|audio|embedding|transcribe|translate|live|robotics|banana|computer-use|deep-research|guard|safety|nemotron-parse|hunyuanocr|diffusion|-fim|^modelsaqa$|pythia|cerebras-gpt|genie|omni-1\.|voxtral|riva-)/i;

export async function gatewayModels({ all = false, timeoutMs = 10000 } = {}) {
  const key = gatewayKey();
  if (!key) return [];
  const r = await fetch(GW_URL + "/models", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`gateway /models ${r.status}`);
  const ids = (await r.json()).data.map((m) => m.id);
  return all ? ids : ids.filter((id) => !NON_CHAT.test(id));
}

/** Turn a spec (string or {url, model, apiKey}) into one or more lane descriptors. */
export async function resolveTargets(specs) {
  const out = [];
  for (const s of specs) {
    if (s && typeof s === "object") { out.push({ kind: "openai", url: s.url, model: s.model, apiKey: s.apiKey, name: s.name || `${s.model}@${hostOf(s.url)}` }); continue; }
    const spec = String(s).trim();
    if (!spec) continue;
    if (spec === "all") { out.push(...(await resolveTargets(["local:all", "tags:all", "mlx", "gw:all"]))); continue; }
    if (spec === "tags:all") { for (const b of dispatchBrains()) out.push(await namedBrainLane(b)); continue; }
    if (spec.startsWith("#")) {
      const b = dispatchBrains({ includeAggregates: true, dedupe: false }).find((x) => x.tag.toLowerCase() === spec.toLowerCase());
      if (!b) throw new Error(`no brain for ${spec} in notes-dispatch.json`);
      out.push(await namedBrainLane(b)); continue;
    }
    if (spec === "local:all") { for (const m of listModels()) out.push(localLane(m.path)); continue; }
    if (spec === "convey:all") { for (const b of CONVEY_BRAINS) out.push(conveyLane(b)); continue; }
    if (spec === "gw:all") { for (const id of await gatewayModels()) out.push(gwLane(id)); continue; }
    if (spec.startsWith("convey:")) { out.push(conveyLane(spec.slice(7))); continue; }
    if (spec.startsWith("gw:")) { out.push(gwLane(spec.slice(3))); continue; }
    if (spec === "mlx") { out.push({ kind: "openai", url: MLX_URL, model: "default_model", name: `${MINI}: ${await mlxServedModel()} (mlx)`, tag: "mlx" }); continue; }
    if (/^https?:\/\//.test(spec)) {
      const [url, model = "default_model", apiKey] = spec.split("|");
      out.push({ kind: "openai", url, model, apiKey, name: `${model}@${hostOf(url)}` }); continue;
    }
    out.push(localLane(resolveModelPath(spec)));
  }
  return out;
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };
const localLane = (p) => ({ kind: "local", path: p, name: modelLabel(p) });
const conveyLane = (b) => {
  if (!CONVEY_BRAINS.includes(b)) throw new Error(`unknown convey brain: ${b} (have ${CONVEY_BRAINS.join(", ")})`);
  return { kind: "convey", brain: b, name: `convey:${b}` };
};
const gwLane = (id) => ({ kind: "openai", url: GW_URL, model: id, apiKey: gatewayKey(), name: `gw:${id}` });

/**
 * Run one lane. onToken(textChunk) streams. Returns {model, text, tokens, elapsedSec, tokPerSec, stopped, error, route}.
 * ctx = { pool, systemPrompt, temperature, maxTokens, signal, history }
 */
export async function runLane(lane, prompt, ctx, onToken = () => {}) {
  const t0 = Date.now();
  let text = "", tokens = 0, stopped = false, error = null, route = null;
  const push = (s) => { if (!s) return; text += s; tokens++; onToken(s); };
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
    } else if (lane.kind === "openai") {
      const r = await streamOpenAI(lane, prompt, ctx, push);
      stopped = r.stopped; route = r.route;
    } else if (lane.kind === "ollama") {
      const r = await streamOllama(lane, prompt, ctx, push);
      stopped = r.stopped; route = r.route;
    } else if (lane.kind === "convey" || lane.kind === "brain") {
      const r = lane.kind === "brain"
        ? await runBrainCmd(lane.cmd.split(" "), prompt, { ...ctx, remoteTimeoutSec: lane.timeout })
        : await runConveyBrain(lane.brain, prompt, ctx);
      route = r.route; stopped = r.stopped;
      push(r.text); tokens = Math.max(1, Math.round(r.text.length / 4)); // whole reply, approx tokens
    }
  } catch (e) {
    if (ctx.signal?.aborted) stopped = true; else error = String(e?.message || e);
  }
  const elapsedSec = +((Date.now() - t0) / 1000).toFixed(2);
  return { model: lane.name, route: routeIfNew(lane.name, route), text, tokens, elapsedSec, tokPerSec: elapsedSec ? +(tokens / elapsedSec).toFixed(1) : 0, stopped, error };
}

async function streamOllama(lane, prompt, ctx, push) {
  const messages = [...(ctx.systemPrompt ? [{ role: "system", content: ctx.systemPrompt }] : []), ...(ctx.history || []), { role: "user", content: prompt }];
  const timeout = AbortSignal.timeout((lane.timeout || 600) * 1000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const res = await fetch(lane.url + "/api/chat", { method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: lane.model, messages, stream: true, think: false, options: lane.options }) });
  if (!res.ok) throw new Error(`${lane.url} ${res.status} ${(await res.text()).slice(0, 200)}`);
  const dec = new TextDecoder(); let buf = "", inThink = false;
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const j = JSON.parse(line);
        if (j.error) throw new Error(j.error);
        let t = j.message?.content || "";
        if (t.includes("<think>")) inThink = true;
        if (inThink) { if (t.includes("</think>")) { inThink = false; t = t.split("</think>").pop(); } else t = ""; }
        push(t);
        if (j.done) return { stopped: false, route: `${(lane.tag || lane.name.split(" ")[0]).replace(/^#/, "")}/${lane.model}` };
      }
    }
  } catch (e) { if (ctx.signal?.aborted) return { stopped: true, route: null }; throw e; }
  return { stopped: false, route: lane.model };
}

async function streamOpenAI(lane, prompt, ctx, push) {
  const messages = [...(ctx.systemPrompt ? [{ role: "system", content: ctx.systemPrompt }] : []), ...(ctx.history || []), { role: "user", content: prompt }];
  const timeout = AbortSignal.timeout((ctx.remoteTimeoutSec || 300) * 1000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const res = await fetch(lane.url.replace(/\/$/, "") + "/chat/completions", {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", ...(lane.apiKey ? { Authorization: `Bearer ${lane.apiKey}` } : {}) },
    body: JSON.stringify({ model: lane.model, messages, stream: true, temperature: ctx.temperature ?? DEFAULTS.temperature,
                           max_tokens: ctx.maxTokens ?? DEFAULTS.maxTokens }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
  const ct = res.headers.get("content-type") || "";
  let route = null;
  if (!ct.includes("event-stream")) { // server ignored stream:true
    const d = await res.json();
    route = d.model || null;
    push(d.choices?.[0]?.message?.content || "");
    return { stopped: false, route };
  }
  const dec = new TextDecoder(); let buf = "";
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return { stopped: false, route };
        try {
          const j = JSON.parse(data);
          route ||= j.model || null;
          if (j.error) throw new Error(typeof j.error === "string" ? j.error : JSON.stringify(j.error));
          push(j.choices?.[0]?.delta?.content || "");
        } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
      }
    }
  } catch (e) { if (ctx.signal?.aborted) return { stopped: true, route }; throw e; }
  return { stopped: false, route };
}

function runConveyBrain(brain, prompt, ctx) {
  return runBrainCmd(["notes-brain", "--only", brain, "--timeout", String(ctx.remoteTimeoutSec || 300)], prompt, ctx);
}

/** Brain contract (notes-process): question on stdin → answer on stdout, exit 0; "route=" on stderr; 75 = busy. */
function runBrainCmd(argv, prompt, ctx) {
  return new Promise((resolve, reject) => {
    const [cmd, ...rest] = argv;
    const args = [...rest];
    if (ctx.systemPrompt) args.push("--system", ctx.systemPrompt);
    let bin = cmd.includes("/") ? cmd : path.join(APPLE_BIN, cmd), argl = args;
    if (MINI_ONLY.has(path.basename(cmd)) && !ON_MINI) {
      argl = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", MINI_SSH,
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
