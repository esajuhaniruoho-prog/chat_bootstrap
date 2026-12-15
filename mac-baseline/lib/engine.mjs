// One chat engine shared by the TUI, headless CLI and web server.
import { createModelPool, resolveModelPath, modelLabel, newSession, fitPromptToContext, samplingOptions, usedTokens, DEFAULTS, listModels } from "./runtime.mjs";
import { newChat, saveChat, loadChat, recentUserPrompts } from "./chat-store.mjs";
import { expandFileRefs } from "./qol.mjs";
import { resolveTargets, runLane as rawRunLane, gatewayModels, dispatchBrains, scrubHosts } from "./lanes.mjs";
// every lane result passes the host scrub, so no private machine address reaches a screen
const runLane = async (...a) => { const r = await rawRunLane(...a); if (r?.error) r.error = scrubHosts(r.error); return r; };
const LANE_ALIASES = { "mlx (Mini :8080)": "mlx" };
// Default brain + who takes over when it is down (only while the user has not picked a brain themselves).
export const FALLBACK = (process.env.CHAT_FALLBACK || "#gemma,#zb,#mlx").split(",").map((x) => x.trim()).filter(Boolean);
// The set /compare opens with already ticked (and --compare boots into).
export const COMPARE_DEFAULT = (process.env.CHAT_COMPARE || "#applefm,#pcc,#zb,#mlx").split(",").map((x) => x.trim()).filter(Boolean);

export class Engine {
  constructor(opts) {
    this.opts = opts;
    this.temperature = opts.temperature ?? DEFAULTS.temperature;
    this.maxTokens = opts.maxTokens ?? DEFAULTS.maxTokens;
    this.systemPrompt = opts.system || DEFAULTS.systemPrompt;
    this.pool = createModelPool({ cpu: opts.cpu, contextSize: opts.contextSize ?? DEFAULTS.contextSize });
    this.modelPath = null; this.entry = null; this.session = null;
    this.chat = null; this.persist = opts.persist !== false;
  }

  get modelName() { return this.lane ? this.lane.name : this.modelPath ? modelLabel(this.modelPath) : "(none)"; }

  /** Pick the chat brain: a convey/remote lane (default) or a local .gguf if one exists in models/. */
  async _pick(spec) {
    // a stored "Machine: Model (#tag)" name resolves back through its tag
    const t = /\((#?[\w:.-]+)\)\s*$/.exec(String(spec))?.[1];
    spec = LANE_ALIASES[spec] || (t && !String(spec).startsWith("#") && !/^https?:/.test(spec) ? t : spec);
    const [lane] = await resolveTargets([spec]).catch(async () => resolveTargets(["#gemma"]));
    this.spec = lane.tag || spec;
    if (lane.kind === "local") { this.lane = null; this.modelPath = lane.path; await this._load(); }
    else { this.lane = lane; this.modelPath = null; this.entry = null; this.session = null; }
  }
  get contextSize() { return this.entry?.contextSize ?? (this.lane ? 32768 : 0); }
  get used() { return usedTokens(this.entry); }

  async init({ resumeId = null } = {}) {
    let chat = null;
    if (resumeId) chat = loadChat(resumeId);
    if (chat?.systemPrompt && !this.opts.system) this.systemPrompt = chat.systemPrompt;
    const wanted = this.opts.modelExplicit ? this.opts.model : (chat?.model || this.opts.model || process.env.CHAT_BRAIN || FALLBACK[0] || "#gemma");
    this.autoFallback = !this.opts.modelExplicit && !chat?.model; // a brain the user chose is never swapped behind their back
    await this._pick(wanted);
    this.chat = chat || newChat({ model: this.modelName, systemPrompt: this.systemPrompt });
    if (chat?.chatHistory?.length) { try { this.session.setChatHistory(chat.chatHistory); } catch {} }
    return this;
  }

  async _load() {
    this.entry = await this.pool.load(this.modelPath);
    this.session = await newSession(this.entry, this.systemPrompt, this.session);
  }

  async setModel(name) {
    this.autoFallback = false;
    const prevLocal = !this.lane;
    await this._pick(name);
    if (this.lane || !prevLocal) { if (!this.lane && this.chat.chatHistory?.length) { try { this.session.setChatHistory(this.chat.chatHistory); } catch {} }
      this.chat.model = this.modelName; this._save(); return; }
    const hist = this.session?.getChatHistory();
    if (hist) { try { this.session.setChatHistory(hist.map((h) => h.type === "system" ? { type: "system", text: this.systemPrompt } : h)); } catch {} }
    this.chat.model = this.modelName; this._save();
  }

  async setSystem(prompt) {
    this.systemPrompt = prompt || DEFAULTS.systemPrompt;
    if (this.lane) { this.chat.systemPrompt = this.systemPrompt; this._save(); return; }
    this.session = await newSession(this.entry, this.systemPrompt, this.session);
    this.chat.systemPrompt = this.systemPrompt;
    // keep visible history but model context restarts with the new persona
    this._save();
  }

  async reset() {
    if (!this.lane) this.session = await newSession(this.entry, this.systemPrompt, this.session);
    this.chat = newChat({ model: this.modelName, systemPrompt: this.systemPrompt });
  }

  async resume(id) {
    this.autoFallback = false;
    const chat = loadChat(id);
    if (chat.systemPrompt) this.systemPrompt = chat.systemPrompt;
    await this._pick(chat.model || "#gemma");
    if (!this.lane && chat.chatHistory?.length) { try { this.session.setChatHistory(chat.chatHistory); } catch {} }
    this.chat = chat;
  }

  _save() { if (this.persist && this.chat?.messages.length) saveChat(this.chat); }

  /** Single-model turn. Returns {text, stats, attachedFiles, skippedFiles}. */
  async send(input, { onToken = () => {}, signal } = {}) {
    const { prompt, attachedFiles, skippedFiles } = expandFileRefs(input);
    if (this.lane) {
      try { return await this._sendLane(input, prompt, attachedFiles, skippedFiles, onToken, signal); }
      catch (e) {
        if (!this.autoFallback || signal?.aborted) throw e;
        // default brain down → walk the fallback chain; the first one that answers becomes the chat brain
        const from = this.modelName, triedSpecs = [this.spec], tried = [from];
        const chain = [process.env.CHAT_BRAIN, ...FALLBACK].filter(Boolean);
        for (const next of chain) {
          if (triedSpecs.includes(next)) continue;
          triedSpecs.push(next);
          try {
            await this._pick(next); tried.push(this.modelName);
            const r = await this._sendLane(input, prompt, attachedFiles, skippedFiles, onToken, signal);
            return { ...r, fellBackFrom: from, fallbackReason: scrubHosts(String(e.message || e).split("\n")[0]).slice(0, 160) };
          } catch (e2) { if (signal?.aborted) throw e2; }
        }
        throw new Error(`${scrubHosts(String(e.message || e))}\n(fallbacks tried: ${tried.slice(1).join(", ") || "none"})`);
      }
    }
    const fitted = fitPromptToContext(prompt, this.entry, { usedTokens: this.used, outputReserve: this.maxTokens });
    const ts = new Date().toISOString();
    const t0 = Date.now(); let tokens = 0, text = "";
    await this.session.prompt(fitted.prompt, {
      ...samplingOptions({ temperature: this.temperature, maxTokens: this.maxTokens }),
      signal, stopOnAbortSignal: true,
      onTextChunk: (s) => { text += s; tokens++; onToken(s); },
    });
    const elapsedSec = +((Date.now() - t0) / 1000).toFixed(2);
    const stats = { tokens, elapsedSec, tokPerSec: elapsedSec ? +(tokens / elapsedSec).toFixed(1) : 0, stopped: !!signal?.aborted };
    this.chat.messages.push({ role: "user", text: input, attachedFiles, timestamp: ts },
      { role: "assistant", model: this.modelName, text, stats, timestamp: new Date().toISOString() });
    this.chat.chatHistory = this.session.getChatHistory();
    this.chat.model = this.modelName;
    this._save();
    return { text, stats, attachedFiles, skippedFiles, trimmed: fitted.trimmed };
  }

  async _sendLane(input, prompt, attachedFiles, skippedFiles, onToken, signal) {
    const ts = new Date().toISOString();
    const history = [];
    for (const m of this.chat.messages) {
      if (m.role === "user") history.push({ role: "user", content: m.text });
      else if (m.role === "assistant") history.push({ role: "assistant", content: m.text });
      else if (m.role === "compare") history.pop();
    }
    // convey:* brains are single-shot: fold the dialogue into the prompt
    const p = this.lane.kind !== "openai" && history.length
      ? history.map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.content}`).join("\n\n") + `\n\nUser: ${prompt}` : prompt;
    const r = await runLane(this.lane, p, { systemPrompt: this.systemPrompt, temperature: this.temperature, maxTokens: this.maxTokens,
      signal, history: this.lane.kind === "openai" ? history : [], remoteTimeoutSec: this.opts.remoteTimeoutSec }, onToken);
    if (r.error) throw new Error(`${this.lane.name}: ${scrubHosts(r.error)}`);
    const stats = { tokens: r.tokens, elapsedSec: r.elapsedSec, tokPerSec: r.tokPerSec, stopped: r.stopped, route: r.route };
    this.chat.messages.push({ role: "user", text: input, attachedFiles, timestamp: ts },
      { role: "assistant", model: this.modelName, text: r.text, stats, timestamp: new Date().toISOString() });
    this.chat.model = this.modelName; this._save();
    return { text: r.text, stats, attachedFiles, skippedFiles, trimmed: false };
  }

  /** Multi-lane compare. onEvent({lane, token}) / ({lane, done, result}). */
  async compare(specs, input, { mode = "simultaneous", onEvent = () => {}, signal, onLanes = () => {} } = {}) {
    const { prompt, attachedFiles, skippedFiles } = expandFileRefs(input);
    const lanes = await resolveTargets(specs.length ? specs : ["tags:all"]);
    if (lanes.length < 1) throw new Error("no compare targets");
    onLanes(lanes.map((l) => l.name));
    const ctx = { pool: this.pool, systemPrompt: this.systemPrompt, temperature: this.temperature, maxTokens: this.maxTokens, signal,
                  remoteTimeoutSec: this.opts.remoteTimeoutSec };
    const ts = new Date().toISOString();
    const one = async (lane, i) => {
      const r = await runLane(lane, prompt, ctx, (token) => onEvent({ lane: i, token }));
      onEvent({ lane: i, done: true, result: r });
      return r;
    };
    let results;
    if (mode === "sequential") { results = []; for (let i = 0; i < lanes.length; i++) { if (signal?.aborted) break; results.push(await one(lanes[i], i)); } }
    else {
      // local GGUFs share one GPU — run them one after another, remote lanes fully in parallel
      const localIdx = lanes.map((l, i) => (l.kind === "local" ? i : -1)).filter((i) => i >= 0);
      const remote = Promise.all(lanes.map((l, i) => (l.kind === "local" ? null : one(l, i))));
      const local = (async () => { const o = {}; for (const i of localIdx) o[i] = await one(lanes[i], i); return o; })();
      const [rr, lo] = await Promise.all([remote, local]);
      results = rr.map((r, i) => r || lo[i]);
    }
    if (!this.lane && lanes.some((l) => l.kind === "local" && l.path === this.modelPath)) {
      // the compare reused our pooled sequence — rebuild the single-chat session from history
      this.session = await newSession(this.entry, this.systemPrompt, this.session);
      if (this.chat.chatHistory?.length) { try { this.session.setChatHistory(this.chat.chatHistory); } catch {} }
    }
    this.chat.messages.push({ role: "user", text: input, attachedFiles, timestamp: ts },
      { role: "compare", mode, timestamp: new Date().toISOString(), results });
    this._save();
    return { results, attachedFiles, skippedFiles };
  }

  /** /combine: merge the last compare's answers into one answer, via `brain` (default: the chat brain). */
  async combine(brain, { onToken = () => {}, signal } = {}) {
    const idx = this.chat.messages.map((m) => m.role).lastIndexOf("compare");
    if (idx < 0) throw new Error("nothing to combine — run /compare first");
    const cmp = this.chat.messages[idx], question = this.chat.messages[idx - 1]?.text || "";
    const ok = cmp.results.filter((r) => !r.error && r.text.trim());
    if (!ok.length) throw new Error("every lane of the last compare failed");
    const [lane] = brain ? await resolveTargets([brain]) : [this.lane || (await resolveTargets(["#gemma"]))[0]];
    const prompt = `QUESTION:\n${question}\n\n${ok.length} models answered it independently:\n\n`
      + ok.map((r, i) => `=== ANSWER ${i + 1} — ${r.model} ===\n${r.text}`).join("\n\n")
      + `\n\nCombine these into ONE best answer to the question. Keep what they agree on, keep any unique correct insight, `
      + `and briefly note real disagreements with which model said what. Answer directly in Markdown; do not describe the process.`;
    const ts = new Date().toISOString();
    const r = await runLane(lane, prompt, { pool: this.pool, systemPrompt: this.systemPrompt, temperature: 0.3,
      maxTokens: Math.max(this.maxTokens, 2048), signal, history: [], remoteTimeoutSec: this.opts.remoteTimeoutSec }, onToken);
    if (r.error) throw new Error(`${lane.name}: ${scrubHosts(r.error)}`);
    const stats = { tokens: r.tokens, elapsedSec: r.elapsedSec, tokPerSec: r.tokPerSec, stopped: r.stopped, route: r.route };
    this.chat.messages.push({ role: "user", text: `/combine ${ok.length} answers${brain ? " via " + brain : ""}`, timestamp: ts },
      { role: "assistant", model: `combine · ${lane.name}`, combinedFrom: ok.map((x) => x.model), text: r.text, stats, timestamp: new Date().toISOString() });
    this._save();
    return { text: r.text, stats, model: lane.name, from: ok.map((x) => x.model) };
  }

  /** Everything pickable as the chat brain: convey brains, Mini MLX, gateway models, any local gguf. */
  async brains() {
    let gw = []; try { gw = (await gatewayModels()).map((m) => "gw:" + m); } catch {}
    return [...dispatchBrains({ includeAggregates: true }).map((b) => b.tag), "mlx", ...gw, ...listModels().map((m) => modelLabel(m.path))];
  }
  compareDefaults() { return COMPARE_DEFAULT; }
  /** Display names for compare targets (resolves #tags to "#tag — model"). */
  async laneNames(specs) {
    return Promise.all(specs.map(async (b) => b.startsWith("#") || b === "mlx" ? ((await resolveTargets([b]).catch(() => []))[0]?.name || b) : b));
  }
  /** Short backend label for headers: "remote" for any lane, else GPU/CPU of the loaded gguf. */
  get backend() { return this.lane ? "remote" : this.entry?.onCpu ? "CPU" : "GPU"; }
  /** Cross-session ↑/↓ history, oldest → newest. */
  promptHistory(limit = 200) { return recentUserPrompts(limit).reverse(); }
  localModels() { return listModels().map((m) => modelLabel(m.path)); }
  async dispose() { try { await this.pool.disposeAll(); } catch {} }
}
