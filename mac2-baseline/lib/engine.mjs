// Unified Chat Engine shared by the Ink TUI, headless CLI, and offline Web server.
import {
  createModelPool,
  modelLabel,
  newSession,
  fitPromptToContext,
  samplingOptions,
  usedTokens,
  DEFAULTS,
  listModels,
  resolveEffectiveCompareMode,
} from "./runtime.mjs";
import { newChat, saveChat, loadChat, recentUserPrompts } from "./chat-store.mjs";
import { expandFileRefs } from "./qol.mjs";
import {
  resolveTargets,
  runLane as rawRunLane,
  gatewayModels,
  dispatchBrains,
  discoverDefaultSpecs,
  discoverLocalEndpoints,
  scrubHosts,
} from "./lanes.mjs";
import { listCachedMlxModels, stopManagedMlxServer } from "./mlx-server.mjs";
import { probeAppleFm } from "./apple-fm.mjs";

const runLane = async (...a) => {
  const r = await rawRunLane(...a);
  if (r?.error) r.error = scrubHosts(r.error);
  return r;
};

const LANE_ALIASES = { "mlx (Mini :8080)": "mlx" };

export class Engine {
  constructor(opts = {}) {
    this.opts = opts;
    this.temperature = opts.temperature ?? DEFAULTS.temperature;
    this.maxTokens = opts.maxTokens ?? DEFAULTS.maxTokens;
    this.systemPrompt = opts.system || DEFAULTS.systemPrompt;
    this.pool = createModelPool({ cpu: opts.cpu, contextSize: opts.contextSize ?? DEFAULTS.contextSize });
    this.modelPath = null;
    this.entry = null;
    this.session = null;
    this.lane = null;
    this.spec = null;
    this.chat = null;
    this.persist = opts.persist !== false;
    this._fallbackChain = [];
    this._compareDefaults = [];
  }

  get modelName() {
    return this.lane ? this.lane.name : this.modelPath ? modelLabel(this.modelPath) : "(none)";
  }

  get backend() {
    if (!this.lane) return this.entry?.onCpu ? "CPU" : "GPU";
    if (this.lane.kind === "mlx-managed") return "MLX";
    if (this.lane.kind === "apple-fm") return this.lane.mode === "pcc" ? "PCC" : "AppleFM";
    return "remote";
  }

  get contextSize() {
    return this.entry?.contextSize ?? (this.lane?.kind === "apple-fm" && this.lane.mode === "on-device" ? 4096 : this.lane ? 32768 : 0);
  }

  get used() {
    return usedTokens(this.entry);
  }

  async _computeFallbackChain() {
    if (process.env.CHAT_FALLBACK) {
      return process.env.CHAT_FALLBACK.split(",").map((x) => x.trim()).filter(Boolean);
    }
    const discovered = await discoverDefaultSpecs();
    return discovered.length ? discovered : ["mlx"];
  }

  async _pick(spec) {
    if (spec && typeof spec === "object" && spec.url) {
      const [lane] = await resolveTargets([spec]);
      this.spec = lane.tag || `${spec.url}|${spec.model || "default_model"}`;
      this.lane = lane;
      this.modelPath = null;
      this.entry = null;
      this.session = null;
      return;
    }
    const strSpec = String(spec || "").trim();
    const parenTag = /\((#?[\w:./|-]+)\)\s*$/.exec(strSpec)?.[1];
    const resolvedSpec = LANE_ALIASES[strSpec] || (parenTag && !strSpec.startsWith("#") && !/^https?:/.test(strSpec) ? parenTag : strSpec);
    const [lane] = await resolveTargets([resolvedSpec]);
    this.spec = lane.tag || resolvedSpec;
    if (lane.kind === "local") {
      this.lane = null;
      this.modelPath = lane.path;
      await this._load();
    } else {
      this.lane = lane;
      this.modelPath = null;
      this.entry = null;
      this.session = null;
    }
  }

  async init({ resumeId = null } = {}) {
    let chat = null;
    if (resumeId) chat = loadChat(resumeId);
    if (chat?.systemPrompt && !this.opts.system) this.systemPrompt = chat.systemPrompt;

    this._fallbackChain = await this._computeFallbackChain();
    this._compareDefaults = process.env.CHAT_COMPARE
      ? process.env.CHAT_COMPARE.split(",").map((x) => x.trim()).filter(Boolean)
      : this._fallbackChain.slice(0, 4);

    const savedSpec = chat?.remoteUrl || chat?.model || null;
    const wanted = this.opts.modelExplicit
      ? this.opts.model
      : (savedSpec || this.opts.model || process.env.CHAT_BRAIN || this._fallbackChain[0] || "mlx");

    this.autoFallback = !this.opts.modelExplicit && !savedSpec;

    try {
      await this._pick(wanted);
    } catch (err) {
      if (this.opts.modelExplicit) throw err;
      const fb = this._fallbackChain.find((x) => x !== wanted);
      if (fb) await this._pick(fb);
      else this.lane = { kind: "openai", url: "http://127.0.0.1:8080/v1", model: "default_model", name: "Mac: MLX :8080 (mlx)", tag: "mlx" };
    }

    this.chat = chat || newChat({
      model: this.modelName,
      remoteUrl: this.lane?.kind === "openai" && /^https?:/i.test(this.spec || "") ? this.spec : null,
      systemPrompt: this.systemPrompt,
    });
    if (!this.lane && chat?.chatHistory?.length) {
      try { this.session.setChatHistory(chat.chatHistory); } catch {}
    }
    return this;
  }

  async _load() {
    this.entry = await this.pool.load(this.modelPath);
    this.session = await newSession(this.entry, this.systemPrompt, this.session);
  }

  async setModel(nameOrObj) {
    this.autoFallback = false;
    const prevLocal = !this.lane;
    await this._pick(nameOrObj);
    this.chat.model = this.modelName;
    if (this.lane?.kind === "openai" && /^https?:/i.test(this.spec || "")) this.chat.remoteUrl = this.spec;
    else delete this.chat.remoteUrl;

    if (this.lane || !prevLocal) {
      if (!this.lane && this.chat.chatHistory?.length) {
        try { this.session.setChatHistory(this.chat.chatHistory); } catch {}
      }
      this._save();
      return;
    }
    const hist = this.session?.getChatHistory();
    if (hist) {
      try {
        this.session.setChatHistory(hist.map((h) => (h.type === "system" ? { type: "system", text: this.systemPrompt } : h)));
      } catch {}
    }
    this._save();
  }

  async setSystem(prompt) {
    this.systemPrompt = prompt || DEFAULTS.systemPrompt;
    if (this.lane) {
      this.chat.systemPrompt = this.systemPrompt;
      this._save();
      return;
    }
    this.session = await newSession(this.entry, this.systemPrompt, this.session);
    this.chat.systemPrompt = this.systemPrompt;
    this._save();
  }

  async reset() {
    if (!this.lane && this.entry) this.session = await newSession(this.entry, this.systemPrompt, this.session);
    this.chat = newChat({
      model: this.modelName,
      remoteUrl: this.lane?.kind === "openai" && /^https?:/i.test(this.spec || "") ? this.spec : null,
      systemPrompt: this.systemPrompt,
    });
  }

  async resume(id) {
    this.autoFallback = false;
    const chat = loadChat(id);
    if (chat.systemPrompt) this.systemPrompt = chat.systemPrompt;
    const target = chat.remoteUrl || chat.model || this._fallbackChain[0] || "mlx";
    try { await this._pick(target); } catch {}
    if (!this.lane && this.session && chat.chatHistory?.length) {
      try { this.session.setChatHistory(chat.chatHistory); } catch {}
    }
    this.chat = chat;
  }

  _save() {
    if (this.persist && this.chat?.messages.length) saveChat(this.chat);
  }

  /** Single-model turn. Preserves partial response on abort/Esc too (§3.8). */
  async send(input, { onToken = () => {}, signal } = {}) {
    const { prompt, attachedFiles, skippedFiles } = expandFileRefs(input);
    if (this.lane) {
      try {
        return await this._sendLane(input, prompt, attachedFiles, skippedFiles, onToken, signal);
      } catch (e) {
        if (!this.autoFallback || signal?.aborted) throw e;
        const from = this.modelName, triedSpecs = [this.spec], tried = [from];
        const chain = [process.env.CHAT_BRAIN, ...this._fallbackChain].filter(Boolean);
        for (const next of chain) {
          if (triedSpecs.includes(next)) continue;
          triedSpecs.push(next);
          try {
            await this._pick(next);
            tried.push(this.modelName);
            const r = await this._sendLane(input, prompt, attachedFiles, skippedFiles, onToken, signal);
            return { ...r, fellBackFrom: from, fallbackReason: scrubHosts(String(e.message || e).split("\n")[0]).slice(0, 160) };
          } catch (e2) {
            if (signal?.aborted) throw e2;
          }
        }
        throw new Error(`${scrubHosts(String(e.message || e))}\n(fallbacks tried: ${tried.slice(1).join(", ") || "none"})`);
      }
    }
    const fitted = fitPromptToContext(prompt, this.entry, { usedTokens: this.used, outputReserve: this.maxTokens });
    const ts = new Date().toISOString();
    const t0 = Date.now();
    let tokens = 0, text = "";
    await this.session.prompt(fitted.prompt, {
      ...samplingOptions({ temperature: this.temperature, maxTokens: this.maxTokens }),
      signal,
      stopOnAbortSignal: true,
      onTextChunk: (s) => { text += s; tokens++; onToken(s); },
    });
    const elapsedSec = +((Date.now() - t0) / 1000).toFixed(2);
    const stats = { tokens, elapsedSec, tokPerSec: elapsedSec ? +(tokens / elapsedSec).toFixed(1) : 0, stopped: !!signal?.aborted };
    this.chat.messages.push(
      { role: "user", text: input, attachedFiles, timestamp: ts },
      { role: "assistant", model: this.modelName, text, stats, timestamp: new Date().toISOString() },
    );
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
    const supportsHistoryArray = this.lane.kind === "openai" || this.lane.kind === "mlx-managed" || this.lane.kind === "ollama";
    const p = !supportsHistoryArray && history.length
      ? history.map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.content}`).join("\n\n") + `\n\nUser: ${prompt}`
      : prompt;
    const r = await runLane(
      this.lane,
      p,
      {
        systemPrompt: this.systemPrompt,
        temperature: this.temperature,
        maxTokens: this.maxTokens,
        signal,
        history: supportsHistoryArray ? history : [],
        remoteTimeoutSec: this.opts.remoteTimeoutSec,
      },
      onToken,
    );
    if (r.error) throw new Error(`${this.lane.name}: ${scrubHosts(r.error)}`);
    const stats = { tokens: r.tokens, elapsedSec: r.elapsedSec, tokPerSec: r.tokPerSec, stopped: r.stopped, route: r.route };
    this.chat.messages.push(
      { role: "user", text: input, attachedFiles, timestamp: ts },
      { role: "assistant", model: this.modelName, text: r.text, stats, timestamp: new Date().toISOString() },
    );
    this.chat.model = this.modelName;
    this._save();
    return { text: r.text, stats, attachedFiles, skippedFiles, trimmed: false };
  }

  /** Multi-lane compare supporting 'auto', 'simultaneous', and 'sequential' modes. */
  async compare(specs, input, { mode = "auto", onEvent = () => {}, signal, onLanes = () => {} } = {}) {
    const { prompt, attachedFiles, skippedFiles } = expandFileRefs(input);
    const defaultSpecs = this._compareDefaults.length ? this._compareDefaults : ["tags:all"];
    const lanes = await resolveTargets(specs?.length ? specs : defaultSpecs);
    if (lanes.length < 1) throw new Error("no compare targets");
    onLanes(lanes.map((l) => l.name));

    const effectiveMode = resolveEffectiveCompareMode(mode, lanes);
    const ctx = {
      pool: this.pool,
      systemPrompt: this.systemPrompt,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
      signal,
      remoteTimeoutSec: this.opts.remoteTimeoutSec,
    };
    const ts = new Date().toISOString();
    const one = async (lane, i) => {
      const r = await runLane(lane, prompt, ctx, (token) => onEvent({ lane: i, token }));
      onEvent({ lane: i, done: true, result: r });
      return r;
    };

    let results;
    if (effectiveMode === "sequential") {
      results = [];
      for (let i = 0; i < lanes.length; i++) {
        if (signal?.aborted) break;
        results.push(await one(lanes[i], i));
      }
    } else if (mode === "simultaneous") {
      results = await Promise.all(lanes.map((l, i) => one(l, i)));
    } else {
      // 'auto': serialize heavy local GPU/MLX-managed lanes while running remote/AppleFM/HTTP lanes in parallel
      const heavy = (l) => l.kind === "local" || l.kind === "mlx-managed";
      const localIdx = lanes.map((l, i) => (heavy(l) ? i : -1)).filter((i) => i >= 0);
      const parallelPromise = Promise.all(lanes.map((l, i) => (heavy(l) ? null : one(l, i))));
      const serialPromise = (async () => {
        const o = {};
        for (const i of localIdx) {
          if (signal?.aborted) break;
          o[i] = await one(lanes[i], i);
        }
        return o;
      })();
      const [rr, lo] = await Promise.all([parallelPromise, serialPromise]);
      results = rr.map((r, i) => r || lo[i]).filter(Boolean);
    }

    if (!this.lane && this.entry && lanes.some((l) => l.kind === "local" && l.path === this.modelPath)) {
      this.session = await newSession(this.entry, this.systemPrompt, this.session);
      if (this.chat.chatHistory?.length) {
        try { this.session.setChatHistory(this.chat.chatHistory); } catch {}
      }
    }
    this.chat.messages.push(
      { role: "user", text: input, attachedFiles, timestamp: ts },
      { role: "compare", mode: effectiveMode, timestamp: new Date().toISOString(), results },
    );
    this._save();
    return { results, attachedFiles, skippedFiles };
  }

  /** /combine: merge the last compare's non-error answers into one synthesized Markdown answer. */
  async combine(brain, { onToken = () => {}, signal } = {}) {
    const idx = this.chat.messages.map((m) => m.role).lastIndexOf("compare");
    if (idx < 0) throw new Error("nothing to combine — run /compare first");
    const cmp = this.chat.messages[idx], question = this.chat.messages[idx - 1]?.text || "";
    const ok = cmp.results.filter((r) => !r.error && r.text?.trim());
    if (!ok.length) throw new Error("every lane of the last compare failed");
    const [lane] = brain
      ? await resolveTargets([brain])
      : [this.lane || (await resolveTargets([this.modelPath || this._fallbackChain[0] || "mlx"]))[0]];
    const prompt = `QUESTION:\n${question}\n\n${ok.length} models answered it independently:\n\n`
      + ok.map((r, i) => `=== ANSWER ${i + 1} — ${r.model} ===\n${r.text}`).join("\n\n")
      + `\n\nCombine these into ONE best answer to the question. Keep what they agree on, keep any unique correct insight, `
      + `and briefly note real disagreements with which model said what. Answer directly in Markdown; do not describe the process.`;
    const ts = new Date().toISOString();
    const r = await runLane(
      lane,
      prompt,
      {
        pool: this.pool,
        systemPrompt: this.systemPrompt,
        temperature: 0.3,
        maxTokens: Math.max(this.maxTokens, 2048),
        signal,
        history: [],
        remoteTimeoutSec: this.opts.remoteTimeoutSec,
      },
      onToken,
    );
    if (r.error) throw new Error(`${lane.name}: ${scrubHosts(r.error)}`);
    const stats = { tokens: r.tokens, elapsedSec: r.elapsedSec, tokPerSec: r.tokPerSec, stopped: r.stopped, route: r.route };
    this.chat.messages.push(
      { role: "user", text: `/combine ${ok.length} answers${brain ? " via " + brain : ""}`, timestamp: ts },
      { role: "assistant", model: `combine · ${lane.name}`, combinedFrom: ok.map((x) => x.model), text: r.text, stats, timestamp: new Date().toISOString() },
    );
    this._save();
    return { text: r.text, stats, model: lane.name, from: ok.map((x) => x.model) };
  }

  /** Everything pickable in /model and /compare: cached MLX models, Apple FM / PCC, convey #tags, running endpoints, gateway, local GGUFs. */
  async brains() {
    const out = [];
    const add = (s) => { if (s && !out.includes(s)) out.push(s); };

    for (const m of listCachedMlxModels()) add(`mlx:${m.shortName}`);
    add("mlx");

    if (process.platform === "darwin") {
      const fm = probeAppleFm();
      if (fm.onDevice === "available") add("apple-fm");
      if (fm.pcc !== "unsupported") add("apple-fm-pcc");
    }

    for (const b of dispatchBrains({ includeAggregates: true })) add(b.tag);
    for (const ep of await discoverLocalEndpoints(350)) {
      if (ep.label !== "mlx-http") add(ep.spec);
    }
    let gw = [];
    try { gw = (await gatewayModels()).map((m) => "gw:" + m); } catch {}
    for (const g of gw) add(g);
    for (const m of listModels()) add(modelLabel(m.path));

    if (this.spec && !out.includes(this.spec)) out.unshift(this.spec);
    return out;
  }

  compareDefaults() {
    return this._compareDefaults;
  }

  async laneNames(specs) {
    return Promise.all(
      specs.map(async (b) => {
        try {
          const [l] = await resolveTargets([b]);
          return l?.name || b;
        } catch {
          return b;
        }
      }),
    );
  }

  promptHistory(limit = 200) {
    return recentUserPrompts(limit).reverse();
  }

  localModels() {
    return listModels().map((m) => modelLabel(m.path));
  }

  async dispose() {
    try { await this.pool.disposeAll(); } catch {}
    try { await stopManagedMlxServer(); } catch {}
  }
}
