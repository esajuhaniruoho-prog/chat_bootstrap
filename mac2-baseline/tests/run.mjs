// mac2-baseline acceptance suite (`npm test`).
// Zero model weights required, zero external network calls (only 127.0.0.1 mock servers & temp fixtures).
// Combines all quality gates from CHAT_BOOTSTRAP.md v4.1+, mac-baseline (48 checks), and win-baseline,
// plus native MLX cache discovery, <think> stream stripping, Apple FM native helper build, @file dropdown,
// mid-stream LaTeX block flushing without offset desync, and active-session DELETE reset.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "mac2-chat-test-"));
process.env.CONVEY_CHAT_DIR = path.join(TMP, "chats");
process.env.CHAT_PRESETS_FILE = path.join(TMP, "presets.json");
process.env.SELWATCH_BIN = path.join(TMP, "selwatch");
process.env.APPLE_FM_BIN = path.join(TMP, "apple-fm");
process.env.NO_PROXY = "127.0.0.1,localhost";
delete process.env.HTTP_PROXY;
delete process.env.HTTPS_PROXY;
delete process.env.http_proxy;
delete process.env.https_proxy;

const { renderTerminalMarkdown, visibleLength, wrapAnsiText, stripAnsi } = await import("../lib/terminal-markdown.mjs");
const { latexToUnicode } = await import("../lib/latex-math.mjs");
const store = await import("../lib/chat-store.mjs");
const qol = await import("../lib/qol.mjs");
const runtime = await import("../lib/runtime.mjs");
const mlx = await import("../lib/mlx-server.mjs");
const lanes = await import("../lib/lanes.mjs");
const { startTui, laneColor, gradient, setLaneOrder, assertController } = await import("../lib/tui.mjs");

const strip = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeoutMs = 4000, stepMs = 20, msg = "condition timed out" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(stepMs);
  }
  assert.fail(msg);
}

let passed = 0, failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  ✓ " + name);
  } catch (e) {
    failed++;
    console.log("  ✗ " + name + "\n      " + String(e?.message || e).split("\n").slice(0, 6).join("\n      "));
  }
}

// ───────────────────────── 1. Renderer & LaTeX Math Bench ─────────────────────────
console.log("renderer & latex-math");
const R = (md, width = 46) => renderTerminalMarkdown(md, { width, color: false });
const CASES = [
  ["display math stays inside its list item", "- **Active Power:**\n  \\[\n  P = V \\times I \\times \\cos(\\phi) \\approx \\frac{\\sqrt{2}}{2} \\, \\text{W}\n  \\]\n- next item",
    (o) => assert.match(o, / {2}• Active Power:\n {4}P = V × I × cos\(φ\) ≈ √2\/2 W\n {2}• next item/)],
  ["inline \\( \\) math", "Managing \\(Q\\) and \\(S^2 = P^2 + Q^2\\).", (o) => assert.ok(o.includes("S² = P² +") && !o.includes("\\("))],
  ["padded $ … $ is math", "resistance $ R = \\frac{V}{I} $ and $ V $", (o) => assert.ok(o.includes("R = V/I") && !o.includes("$"), o)],
  ["bare symbol outside $ preserves Windows paths", "V \\uparrow → I \\downarrow, C:\\Users", (o) => assert.ok(o.includes("V ↑ → I ↓") && o.includes("C:\\Users"), o)],
  ["currency is not math", "It costs $50 and $100 today.", (o) => assert.ok(o.includes("$50 and $100"))],
  ["$..$ math, subscripts", "Energy $E = mc^2$ and $a_i$.", (o) => assert.ok(o.includes("E = mc²") && o.includes("a_i"))],
  ["function spacing: S sin φ, cos(φ)", "\\[ Q = S\\sin\\phi = V I \\cos(\\phi) \\]", (o) => assert.ok(o.includes("Q = S sin φ = V I cos(φ)"), o)],
  ["numeric subscripts → ₀ ₁", "\\( V_{rms} = V_0/\\sqrt{2} \\) and \\( x_1 \\)", (o) => assert.ok(o.includes("V_rms = V₀/√2") && o.includes("x₁"), o)],
  ["accents + mathcal + mathbb never mangle", "\\( \\mathcal{L} = \\hat{H} + \\mathbb{R} \\)", (o) => assert.ok(o.includes("L = Ĥ + ℝ"), o)],
  ["unknown command stays visible", "\\( \\foo{x} \\)", (o) => assert.ok(o.includes("\\foo"), o)],
  ["math survives Markdown emphasis", "Here \\(a_1 * b_1 * c\\) ok", (o) => assert.ok(o.includes("a₁ * b₁ * c"), o)],
  ["fenced code keeps raw TeX & preserves tabs/indentation, box aligned", "```js\nfunction f() {\n\treturn {\n    ok: true,\n  };\n}\n```", (o) => {
    assert.ok(o.includes("│     return {"), "tab indentation was stripped:\n" + o);
    assert.ok(o.includes("│     ok: true,"), "space indentation was stripped:\n" + o);
    const ls = o.split("\n");
    assert.equal(new Set(ls.map((l) => visibleLength(l))).size, 1, "code box edges misaligned:\n" + o);
  }],
  ["table borders", "| A | B |\n|---|---|\n| **1** | 2 |", (o) => assert.ok(o.includes("┌") && o.includes("│ 1 ") && !o.includes("**"))],
  ["long word hard-wraps within width", "see /var/log/app/very-long-unbroken-diagnostic-filename-for-wrap-check.log ok",
    (o) => o.split("\n").forEach((l) => assert.ok(visibleLength(l) <= 46, l))],
  ["no raw markers anywhere", "# H\n\n**b** _i_ ~~s~~ \\(\\times\\)", (o) => assert.ok(!/\*\*|\\times|\\\(|~~/.test(o), o)],
];
for (const [name, md, check] of CASES) await test(name, () => check(R(md)));

await test("ANSI SGR colors preserved across hard-wrapped overlong tokens", () => {
  const wrapped = wrapAnsiText("\x1b[36m@/var/log/app/very-long-unbroken-diagnostic-filename-for-wrap-check.log\x1b[0m, ok", 28);
  const ls = wrapped.split("\n");
  assert.ok(ls.length >= 3);
  for (const l of ls) assert.ok(visibleLength(l) <= 28, `exceeded 28: ${visibleLength(l)}`);
  assert.ok(ls[1].includes("\x1b[36m"), "active ANSI color must resume on wrapped line");
});

await test("color output strips cleanly & latexToUnicode atoms parenthesize properly", () => {
  const o = stripAnsi(renderTerminalMarkdown("**x** \\(\\alpha\\)", { width: 40, color: true }));
  assert.equal(o.trim(), "x α");
  assert.equal(latexToUnicode("\\frac{\\sqrt{2}}{2}"), "√2/2");
  assert.equal(latexToUnicode("\\frac{a+b}{2}"), "(a+b)/2");
});

// ───────────────────────── 2. Store, QoL, Runtime & MLX Discovery ─────────────────────────
console.log("store, qol, runtime & mlx");
await test("chat ids reject path traversal", () => assert.throws(() => store.loadChat("../x"), /invalid/));

await test("cross-session prompt history, underscore IDs & macOS .command resume launcher", () => {
  const a = store.newChat();
  assert.ok(!a.id.includes("-"), `expected underscore-only newId for double-click word selection: ${a.id}`);
  a.messages.push({ role: "user", text: "old q", timestamp: "2026-01-01T00:00:00Z" });
  store.saveChat(a);
  if (process.platform === "darwin") {
    const url = store.writeResumeLauncher(a.id);
    assert.ok(url?.startsWith("file://") && url.endsWith(`resume-${a.id}.command`), `unexpected launcher URL: ${url}`);
    const launcherFile = fileURLToPath(url);
    assert.ok((fs.statSync(launcherFile).mode & 0o111) !== 0, "launcher must be executable");
    const body = fs.readFileSync(launcherFile, "utf8");
    assert.ok(!/^exec\s+".*chat\.mjs"/m.test(body), "must not exec chat.mjs directly or Terminal.app exits on /quit");
    assert.ok(body.includes('exec "${SHELL:-/bin/zsh}" -il'), "must drop into interactive login shell after chat exits");
  }
  const b = store.newChat();
  b.messages.push(
    { role: "user", text: "new q", timestamp: "2026-01-02T00:00:00Z" },
    { role: "user", text: "old q", timestamp: "2026-01-01T00:00:00Z" },
  );
  store.saveChat(b);
  assert.deepEqual(store.recentUserPrompts(10), ["new q", "old q"]);
});

await test("user presets save, load, and delete cleanly", () => {
  qol.savePreset("Pirate", "Arr matey!");
  assert.equal(qol.loadPresets().Pirate, "Arr matey!");
  assert.equal(qol.deletePreset("Pirate"), true);
  assert.equal(qol.loadPresets().Pirate, undefined);
});

await test("@file: explicit @refs, bare quoted paths, unquoted paths with spaces, file://, UTF-16 BOM, binary skip", () => {
  const d = path.join(TMP, "files");
  fs.mkdirSync(d, { recursive: true });
  const spaced = path.join(d, "my dropped file.txt");
  const u16 = path.join(d, "u16.txt");
  const bin = path.join(d, "bin.dat");
  fs.writeFileSync(spaced, "secret payload 42");
  fs.writeFileSync(u16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello utf16", "utf16le")]));
  fs.writeFileSync(bin, Buffer.from([0, 1, 2]));

  for (const prompt of [
    `read @"${spaced}" and @${u16} and @${bin}`,
    `check "${spaced}" please`,
    `${spaced} explain this`,
    `inspect ${pathToFileURL(spaced).href}`,
  ]) {
    const r = qol.expandFileRefs(prompt);
    assert.ok(r.prompt.includes("secret payload 42"), "failed prompt: " + prompt);
  }
  const rFull = qol.expandFileRefs(`read @"${spaced}" and @${u16} and @${bin}`);
  assert.deepEqual(rFull.attachedFiles, ["my dropped file.txt", "u16.txt"]);
  assert.equal(rFull.skippedFiles.length, 1);
  assert.ok(qol.normalizePastedPaths(pathToFileURL(spaced).href).startsWith('@"'));
  assert.ok(qol.normalizePastedPaths(spaced.replace(/ /g, "\\ ")).startsWith('@"'));
  assert.equal(qol.normalizePastedPaths("plain text"), "plain text");
});

await test("@file completion & dropdown candidates + slash command descriptions", () => {
  const cands = qol.atMatches("summarize @pac", ROOT);
  assert.ok(cands.some((c) => c.name === "package.json"), "missing package.json in @ dropdown");
  assert.equal(qol.completeAtPath("summarize @pack", ROOT), "summarize @package.json ");
  const sm = qol.slashMatches("/");
  assert.equal(sm.length, qol.SLASH.length);
  for (const x of sm) assert.ok(x.help, `no description for ${x.cmd}`);
});

await test("clampContextSizeForModel, fitPromptToContext, parseArgs & resolveEffectiveCompareMode", () => {
  assert.equal(runtime.clampContextSizeForModel(8192, { trainContextSize: 4096 }), 4096);
  assert.equal(runtime.clampContextSizeForModel(8192, { trainContextSize: 32768 }), 8192);

  const mockEntry = {
    contextSize: 4096,
    model: { tokenize: (s) => new Array(Math.ceil(s.length / 3)) },
  };
  const huge = `<file path="big.html">\n<title>KeepHeader</title>\n${"<div>row</div>\n".repeat(4000)}\n</file>\n\nExplain this page`;
  const fitted = runtime.fitPromptToContext(huge, mockEntry, { usedTokens: 0, outputReserve: 1024 });
  assert.ok(fitted.trimmed);
  assert.ok(fitted.prompt.includes("<title>KeepHeader</title>") && fitted.prompt.includes("Explain this page"));
  assert.ok(mockEntry.model.tokenize(fitted.prompt).length <= fitted.budget);

  assert.equal(runtime.resolveEffectiveCompareMode("auto", [{ kind: "local" }, { kind: "mlx-managed" }]), "sequential");
  assert.equal(runtime.resolveEffectiveCompareMode("auto", [{ kind: "mlx-managed" }, { kind: "apple-fm" }]), "simultaneous");
  assert.equal(runtime.resolveEffectiveCompareMode("simultaneous", [{ kind: "local" }, { kind: "local" }]), "simultaneous");

  const pa = runtime.parseArgs(["--remote", "http://127.0.0.1:8080/v1|qwen4", "--api-key", "secret"]);
  assert.equal(pa.modelExplicit, true);
  assert.equal(pa.model, "http://127.0.0.1:8080/v1|qwen4|secret");
});

await test("MLX HuggingFace hub cache scanner discovers quantized MLX safetensors models", () => {
  const fakeHub = path.join(TMP, "hf-hub");
  const snap = path.join(fakeHub, "models--mlx-community--Qwen4-35B-A3B-4bit-text", "snapshots", "abc1234");
  fs.mkdirSync(snap, { recursive: true });
  fs.writeFileSync(path.join(snap, "config.json"), JSON.stringify({ model_type: "qwen4_moe", quantization: { bits: 4, group_size: 64 } }));
  fs.writeFileSync(path.join(snap, "tokenizer_config.json"), JSON.stringify({ chat_template: "enable_thinking" }));
  fs.writeFileSync(path.join(snap, "model.safetensors.index.json"), JSON.stringify({ weight_map: { "a": "model-00001-of-00002.safetensors", "b": "model-00002-of-00002.safetensors" } }));
  fs.writeFileSync(path.join(snap, "model-00001-of-00002.safetensors"), "stub");

  const partial = mlx.listCachedMlxModels(fakeHub);
  assert.equal(partial.length, 1);
  assert.equal(partial[0].complete, false);
  assert.equal(partial[0].readyShards, 1);
  assert.equal(partial[0].totalShards, 2);

  fs.writeFileSync(path.join(snap, "model-00002-of-00002.safetensors"), "stub");
  const discovered = mlx.listCachedMlxModels(fakeHub);
  assert.equal(discovered[0].complete, true);
  assert.equal(discovered[0].repoId, "mlx-community/Qwen4-35B-A3B-4bit-text");
  assert.equal(discovered[0].shortName, "Qwen4-35B-A3B-4bit-text");
  assert.equal(discovered[0].supportsEnableThinking, true);
  assert.equal(mlx.resolveCachedMlxModel("qwen4", fakeHub)?.repoId, "mlx-community/Qwen4-35B-A3B-4bit-text");
});

await test("streaming <think>...</think> stripper handles split chunks cleanly", () => {
  let out = "";
  const push = lanes.createThinkStripper((s) => { out += s; });
  for (const c of ["<th", "ink>\ninternal chain of thought\n</thi", "nk>\n\nActual **answer**!"]) push(c);
  assert.equal(out, "Actual **answer**!");

  let plain = "";
  const push2 = lanes.createThinkStripper((s) => { plain += s; });
  for (const c of ["Direct ", "reply"]) push2(c);
  assert.equal(plain, "Direct reply");
});

await test("12+ high-contrast palette: distinct vertical ruler colours across models, You, and ⊕ combined", () => {
  const names = [
    "#pcc", "#applefm", "#mlx", "#gemma", "#zbook", "#gemini",
    "#groq", "#deepseek", "mlx:Qwen4", "apple-fm", "Mac: MLX :8080", "Mac: Apple FM",
  ];
  setLaneOrder([]);
  assert.equal(new Set(names.map(laneColor)).size, names.length);
  // Models sharing a "Mac:" prefix without parenthesized tags must still get different colours
  assert.notEqual(laneColor("Mac: MLX :8080"), laneColor("Mac: Apple FM"));
  // Combined synthesis gets its own dedicated gold ruler colour
  assert.equal(laneColor("⊕ combined by Mac: Qwen4 (mlx:Qwen4)"), "#ffd700");
  assert.notEqual(laneColor("⊕ combined by Mac: Qwen4 (mlx:Qwen4)"), laneColor("Mac: Qwen4 (mlx:Qwen4)"));
  setLaneOrder(["Mac: Apple Foundation Model (apple-fm)", "Mac: Qwen4-35B (mlx:Qwen4)"]);
  assert.equal(laneColor("Mac: Apple Foundation Model (apple-fm)"), gradient(0, 2));
  assert.equal(laneColor("Mac: Qwen4-35B (mlx:Qwen4)"), gradient(1, 2));
});

await test("macOS native helpers compile (selwatch & apple-fm)", async () => {
  if (process.platform !== "darwin") return;
  const C = await import("../lib/copy-select.mjs");
  const A = await import("../lib/apple-fm.mjs");
  assert.equal(C.decodeLine("a\\nb\\\\c"), "a\nb\\c");
  assert.ok(C.ensureSelwatch(), "selwatch.swift failed to compile");
  assert.ok(A.ensureAppleFmBin(), "apple-fm.swift failed to compile");
  const probe = A.probeAppleFm({ force: true });
  assert.ok(typeof probe.onDevice === "string" && typeof probe.pcc === "string");
});

// ───────────────────────── 3. Ink TUI (Mock Controller + Deadline Polling) ─────────────────────────
console.log("ink tui");
class MockStdin extends PassThrough { constructor() { super(); this.isTTY = true; } setRawMode() {} ref() {} unref() {} }
class MockStdout extends EventEmitter {
  constructor(columns = 80, rows = 24) { super(); this.columns = columns; this.rows = rows; this.isTTY = true; this.chunks = []; }
  write(c, a, b) { this.chunks.push(String(c)); (typeof a === "function" ? a : b)?.(); return true; }
  get out() { return this.chunks.join(""); }
  since(i) { return this.chunks.slice(i).join(""); }
}

function mockEngine(over = {}) {
  const calls = [];
  return {
    calls,
    spec: "mlx:Qwen4",
    modelName: "Mac: Qwen4-35B-A3B-4bit-text (mlx:Qwen4)",
    backend: "MLX",
    temperature: 0.6,
    systemPrompt: "Be helpful.",
    used: 0,
    contextSize: 32768,
    chat: { id: "t1", title: "t", messages: [] },
    async send(text, { onToken }) {
      calls.push(["send", text]);
      for (const t of ["**Bold** ", "and \\(x^2\\)"]) { onToken(t); await sleep(5); }
      return { text: "**Bold** and \\(x^2\\)", stats: { tokens: 2, tokPerSec: 20, elapsedSec: 0.1 }, attachedFiles: [], skippedFiles: [] };
    },
    async compare(targets, text, { onLanes, onEvent }) {
      calls.push(["compare", targets, text]);
      const names = targets.map((t) => `Mac: model-of-${t} (${t})`);
      onLanes(names);
      for (let k = 0; k < 5; k++) {
        names.forEach((_, i) => onEvent({ lane: i, token: k === 0 ? "**Live** " : `\\(\\alpha_${k}\\) ` }));
        await sleep(12);
      }
      const results = names.map((n) => ({ model: n, text: "**Done** \\(\\beta\\)", tokens: 6, tokPerSec: 30, elapsedSec: 0.2 }));
      results.forEach((r, i) => onEvent({ lane: i, done: true, result: r }));
      return { results, attachedFiles: ["sample.txt"], skippedFiles: [] };
    },
    async combine() {
      calls.push(["combine"]);
      return { text: "Synthesized merged answer", stats: { elapsedSec: 0.1 }, model: "mlx:Qwen4", from: ["a", "b"] };
    },
    async brains() { return ["mlx:Qwen4", "apple-fm", "apple-fm-pcc", "ollama:qwen3:8b"]; },
    async laneNames(bs) { return bs.map((b) => `Mac: ${b}`); },
    async setModel(n) { calls.push(["setModel", n]); this.spec = n; this.modelName = `Mac: ${n}`; },
    async setSystem(p) { calls.push(["setSystem", p]); this.systemPrompt = p; },
    async reset() {},
    async resume() {},
    promptHistory: () => ["older question from another session"],
    ...over,
  };
}

async function drive(engine, steps, { columns = 80, rows = 24, timeout = 8000 } = {}) {
  const stdin = new MockStdin(), stdout = new MockStdout(columns, rows);
  const done = startTui(engine, { stdin, stdout, stderr: new MockStdout(), debug: false });
  const type = async (s, d = 5) => { for (const ch of s) { stdin.write(ch); await sleep(d); } };
  const key = async (seq) => { stdin.write(seq); await sleep(30); };
  const t = setTimeout(() => { stdin.write("\x03"); stdin.write("\x03"); }, timeout);
  await waitFor(() => stdout.out.length > 0, { msg: "TUI initial mount" });
  await steps({ type, key, stdin, stdout });
  await type("quit\r");
  await done;
  clearTimeout(t);
  return stdout;
}
const ENTER = "\r", UP = "\x1b[A", DOWN = "\x1b[B", ESC = "\x1b", TAB = "\t";

await test("assertController rejects incomplete controllers", () => assert.throws(() => assertController({ send() {} }), /missing/));

await test("'/' opens slash dropdown with descriptions & '@' opens file dropdown", async () => {
  let slashShot = "", atShot = "";
  await drive(mockEngine(), async ({ type, key, stdout }) => {
    await type("/");
    await waitFor(() => strip(stdout.out).includes("/compcomb"));
    slashShot = strip(stdout.out);
    await key("\x15");
    await type("check @pack");
    await waitFor(() => strip(stdout.out).includes("package.json"));
    atShot = strip(stdout.out);
    await key(TAB);
    await waitFor(() => strip(stdout.out).includes("@package.json"));
    await key("\x15");
  });
  for (const c of ["/compare", "/combine", "/compcomb", "/remote", "/system", "/model", "/restart", "/fix"]) {
    assert.ok(slashShot.includes(c), "missing " + c);
  }
  assert.ok(atShot.includes("package.json"));
});

await test("streaming multi-bullet lists & LaTeX keeps ALL bullets, indents, and blank lines between sections", async () => {
  const e = mockEngine({
    async send(_text, { onToken }) {
      const full = [
        "Intro with \\(P = \\frac{\\sqrt{2}}{2} V_0\\).\n\n",
        "### Key Functions\n",
        "*   **Accepting Deposits**: Hold money", "\n*", "   **Lending**: Loans and credit", "\n*", "   **Payment Services**: Transfers", "\n*", "   **Wealth Management**: Advisory\n\n",
        "### Regulation\nFinal paragraph UNIQUE_END_MARKER.",
      ];
      for (const c of full) { onToken(c); await sleep(8); }
      return { text: full.join(""), stats: { tokens: 24, tokPerSec: 80, elapsedSec: 0.3 }, attachedFiles: [], skippedFiles: [] };
    },
  });
  const o = await drive(e, async ({ type, stdout }) => {
    await type("bank\r");
    await waitFor(() => strip(stdout.out).includes("UNIQUE_END_MARKER"));
  });
  const s = strip(o.out);
  assert.ok(s.includes("P = √2/2 V₀"), "math missing");
  for (const bullet of ["Accepting Deposits", "Lending", "Payment Services", "Wealth Management"]) {
    assert.ok(s.includes(bullet), `streaming dropped list bullet '${bullet}':\n${s}`);
  }
  assert.ok(s.includes("│   • Accepting Deposits"), "assistant left-border + bullet indent missing:\n" + s);
});

await test("side-by-side compare columns (live streaming, committed scrollback & resumed 3-lane chat)", async () => {
  const e = mockEngine();
  const o = await drive(e, async ({ type, stdout }) => {
    await type("/compare apple-fm mlx:Qwen4\r");
    await waitFor(() => strip(stdout.out).includes("COMPARE"));
    await type("go\r");
    await waitFor(() => strip(stdout.out).includes("Done β") && strip(stdout.out).includes("@sample.txt"));
  }, { columns: 100 });
  const s = strip(o.out);
  assert.ok(s.includes("Live α") && !s.includes("**Live") && !s.includes("\\alpha"));
  assert.ok(
    /│ Mac: model-of-apple-fm.*│ Mac: model-of-mlx:Qwen4/.test(s),
    "expected committed compare headers side-by-side on the same row:\n" + s,
  );
  assert.ok(s.includes("@sample.txt"));

  // Resumed 3-brain compare also renders all 3 columns side-by-side on one row at width >= 90
  const e3 = mockEngine({
    chat: {
      id: "resumed3",
      title: "3-way compare",
      messages: [
        { role: "user", text: "what does it do" },
        {
          role: "compare",
          results: [
            { model: "Mac: Qwen3.5 (mlx)", text: "Column one answer", tokens: 10, tokPerSec: 80, elapsedSec: 0.2 },
            { model: "Mac: Qwen4 (mlx)", text: "Column two answer", tokens: 12, tokPerSec: 55, elapsedSec: 0.3 },
            { model: "Mac: Apple FM", text: "Column three answer", tokens: 6, tokPerSec: 40, elapsedSec: 0.1 },
          ],
        },
      ],
    },
  });
  const o3 = await drive(e3, async () => {}, { columns: 105 });
  const s3 = strip(o3.out);
  assert.ok(
    /│ Mac: Qwen3\.5 \(mlx\).*│ Mac: Qwen4 \(mlx\).*│ Mac: Apple FM/.test(s3),
    "expected all 3 resumed compare brains side-by-side on the same horizontal row:\n" + s3,
  );
});

await test("type-ahead queue shows full untruncated messages and runs in FIFO order", async () => {
  const longPrompt = "how close is local unified memory bandwidth on Apple M5 Pro to discrete GPU VRAM for MoE inference";
  const e = mockEngine({
    async send(text, { onToken }) {
      this.calls.push(["send", text]);
      onToken("ok");
      await sleep(700);
      return { text: "ok", stats: { tokens: 1, tokPerSec: 5, elapsedSec: 0.7 }, attachedFiles: [], skippedFiles: [] };
    },
  });
  const o = await drive(e, async ({ type, stdout }) => {
    await type("first\r");
    await waitFor(() => e.calls.length === 1);
    await type(longPrompt + "\r", 2);
    await waitFor(() => strip(stdout.out).replace(/\s+/g, " ").includes("MoE inference"));
    await waitFor(() => e.calls.length === 2);
  });
  assert.deepEqual(e.calls.map((c) => c[1]), ["first", longPrompt]);
  assert.ok(strip(o.out).includes("Queued (1)"));
});

await test("/model selection turns compare OFF automatically", async () => {
  const e = mockEngine();
  await drive(e, async ({ type, key, stdout }) => {
    await type("/compare apple-fm mlx:Qwen4\r");
    await waitFor(() => strip(stdout.out).includes("COMPARE"));
    await type("/model\r");
    await waitFor(() => strip(stdout.out).includes("Switch model"));
    await key(DOWN);
    await key(ENTER);
    await waitFor(() => e.calls.some((c) => c[0] === "setModel"));
    const mark = stdout.chunks.length;
    await type("solo\r");
    await waitFor(() => e.calls.some((c) => c[0] === "send" && c[1] === "solo"));
    assert.ok(!strip(stdout.since(mark)).includes("⚖ COMPARE"));
  });
  assert.deepEqual(e.calls.find((c) => c[0] === "setModel"), ["setModel", "apple-fm"]);
});

await test("/compare picker Space/Enter, pre-ticked defaults & /compcomb auto-combine", async () => {
  const ePick = mockEngine({ compareDefaults: () => ["apple-fm", "apple-fm-pcc", "nonexistent"] });
  await drive(ePick, async ({ type, key, stdout }) => {
    await type("/compare\r");
    await waitFor(() => strip(stdout.out).includes("Compare — Space pick"));
    await key(ENTER);
    await waitFor(() => strip(stdout.out).includes("COMPARE"));
    await type("q1\r");
    await waitFor(() => ePick.calls.some((c) => c[0] === "compare"));
  });
  assert.deepEqual(ePick.calls.find((c) => c[0] === "compare")?.[1], ["apple-fm", "apple-fm-pcc"]);

  const eSpace = mockEngine();
  await drive(eSpace, async ({ type, key, stdout }) => {
    await type("/compare\r");
    await waitFor(() => strip(stdout.out).includes("Compare — Space pick"));
    await key(" ");
    await key(DOWN);
    await key(DOWN);
    await key(" ");
    await key(ENTER);
    await waitFor(() => strip(stdout.out).includes("COMPARE"));
    await type("q2\r");
    await waitFor(() => eSpace.calls.some((c) => c[0] === "compare"));
  });
  assert.deepEqual(eSpace.calls.find((c) => c[0] === "compare")?.[1], ["mlx:Qwen4", "apple-fm-pcc"]);

  const e = mockEngine({ compareDefaults: () => ["mlx:Qwen4", "apple-fm"] });
  const o = await drive(e, async ({ type, stdout }) => {
    await type("/compcomb\r");
    await waitFor(() => strip(stdout.out).includes("COMPCOMB"));
    await type("why\r");
    await waitFor(() => strip(stdout.out).includes("Synthesized merged answer"));
  });
  const cmpIdx = e.calls.findIndex((c) => c[0] === "compare");
  const cmbIdx = e.calls.findIndex((c) => c[0] === "combine");
  assert.ok(cmpIdx >= 0 && cmbIdx > cmpIdx);
  assert.ok(strip(o.out).includes("Synthesized merged answer"));
});

await test("fallback notice banner displays when default brain fails over", async () => {
  const e = mockEngine({
    async send(_t, { onToken }) {
      onToken("recovered");
      this.modelName = "Mac: Apple Foundation Model (apple-fm)";
      return { text: "recovered", stats: { tokens: 1, tokPerSec: 10, elapsedSec: 0.1 }, attachedFiles: [], skippedFiles: [], fellBackFrom: "Mac: MLX :8080", fallbackReason: "connection refused" };
    },
  });
  const o = await drive(e, async ({ type, stdout }) => {
    await type("hello\r");
    await waitFor(() => strip(stdout.out).includes("Mac: MLX :8080 is unavailable"));
  });
  assert.ok(strip(o.out).replace(/\s+/g, " ").includes("answered by Mac: Apple Foundation Model"));
});

await test("/fix files an issue report, displays incoming fix reply, and /restart hot-restarts preserving compare", async () => {
  process.env.CHAT_REPORTS_DIR = path.join(TMP, "reports");
  const R = await import("../lib/report.mjs");
  const e = mockEngine();
  const o = await drive(e, async ({ type, stdout }) => {
    await type("/fix test issue report\r");
    await waitFor(() => strip(stdout.out).includes("📨 reported"));
    const [rep] = await R.waitReports({ pollMs: 30 });
    assert.ok(rep.text.includes("test issue report"));
    R.replyReport(rep.id, "patched cleanly", { restart: false });
    await waitFor(() => strip(stdout.out).includes("🛠 fixed: patched cleanly"), { timeoutMs: 3000 });
  });
  assert.ok(strip(o.out).includes("🛠 fixed: patched cleanly"));
  delete process.env.CHAT_REPORTS_DIR;

  // Verify /restart exits immediately with restart=true and preserves active compareSpec across respawn
  const stdin = new MockStdin(), stdout = new MockStdout(100, 24);
  const done = startTui(mockEngine(), { stdin, stdout, stderr: new MockStdout(), debug: false });
  await waitFor(() => stdout.out.length > 0);
  for (const ch of "/compare apple-fm mlx:Qwen4\r") { stdin.write(ch); await sleep(4); }
  await waitFor(() => strip(stdout.out).includes("COMPARE"));
  for (const ch of "/restart\r") { stdin.write(ch); await sleep(4); }
  const res = await done;
  assert.equal(res.restart, true);
  assert.deepEqual(res.compareSpec?.targets, ["apple-fm", "mlx:Qwen4"]);

  process.env.CHAT_RESTART_COMPARE = JSON.stringify(res.compareSpec);
  const oRestored = await drive(mockEngine(), async ({ stdout: out2 }) => {
    await waitFor(() => strip(out2.out).includes("⚖ COMPARE auto → apple-fm mlx:Qwen4"));
  });
  assert.ok(strip(oRestored.out).includes("apple-fm mlx:Qwen4"));
});

await test("double-clicking recent chat row, /history row, or submitting bare session ID resumes chat", async () => {
  const saved = store.listChats();
  assert.ok(saved.length >= 2, "expected saved chats from earlier store test");
  const targetId = saved[1].id;
  const resumedIds = [];
  const makeEng = () => mockEngine({
    async resume(id) {
      resumedIds.push(id);
      this.chat = {
        id,
        title: "Resumed via double-click",
        messages: [{ role: "user", text: "hello" }, { role: "assistant", model: "Mac: Qwen4", text: "RESUMED_BODY_OK" }],
      };
    },
  });

  // 1) Startup Recent chats panel: DSR cursor row + SGR mouse double-click on row index 1 (row 5 when 2 items -> cursor row 11)
  const e1 = makeEng();
  const o1 = await drive(e1, async ({ stdin, stdout }) => {
    await waitFor(() => strip(stdout.out).includes("Recent chats"));
    assert.ok(stdout.out.includes("\x1b[?1000h\x1b[?1006h"), "mouse reporting should activate on Recent chats");
    const count = Math.min(5, saved.filter((c) => c.count > 0).length);
    const cursorRow = 1 + (3 + count) + 3 + 1 + 1; // hdr(1) + box(3+count) + composer(3) + status(1) + trailing newline(1)
    const item1Row = 4 + 1; // row 4 = item 0, row 5 = item 1
    stdin.write(`\x1b[${cursorRow};1R`);
    await sleep(15);
    stdin.write(`\x1b[<0;10;${item1Row}M\x1b[<0;10;${item1Row}m`);
    await sleep(30);
    stdin.write(`\x1b[<0;10;${item1Row}M\x1b[<0;10;${item1Row}m`);
    await waitFor(() => resumedIds.includes(targetId) && strip(stdout.out).includes("RESUMED_BODY_OK"));
    // Once resumed, mouse reporting turns OFF so normal text selection works
    await waitFor(() => stdout.out.lastIndexOf("\x1b[?1000l") > stdout.out.lastIndexOf("\x1b[?1000h"));
  }, { columns: 100 });
  assert.ok(strip(o1.out).includes("Resumed " + targetId));

  // 2) /history picker double-click + bare session ID submit
  const e2 = makeEng();
  await drive(e2, async ({ type, stdin, stdout }) => {
    await type(`${saved[0].id}\r`);
    await waitFor(() => resumedIds.filter((x) => x === saved[0].id).length === 1);
    await type("/history\r");
    await waitFor(() => strip(stdout.out).includes("Resume chat — double-click row"));
    stdin.write("\x1b[20;1R"); // statusRow = 19 -> boxBottomRow = 19 - 3 - 0 - 1 = 15 -> lastItemRow = 14
    await sleep(15);
    const visCount = Math.min(16, store.listChats().length);
    const firstRow = 14 - (visCount - 1);
    const rowForSecond = firstRow + 1;
    stdin.write(`\x1b[<0;12;${rowForSecond}M\x1b[<0;12;${rowForSecond}M`);
    await waitFor(() => resumedIds.length >= 3);
  }, { columns: 100 });
  assert.equal(resumedIds.at(-1), targetId);
});

await test("routeIfNew, scrubHosts & Mini-only pcc-brain never spawns locally off-Mini", async () => {
  assert.equal(lanes.prettyOllama("qwen3:8b"), "Qwen3-8B");
  assert.equal(lanes.routeIfNew("Mac: Qwen4-35B-A3B-4bit-text (mlx)", "mlx-community/Qwen4-35B-A3B-4bit-text"), null);
  assert.equal(lanes.routeIfNew("DeepSeek: deepseek (#deepseek)", "openai/gpt-oss-120b"), "openai/gpt-oss-120b");
  assert.equal(
    lanes.scrubHosts("remote: ssh: connect to host private-worker-01.example.ts.net port 22"),
    "remote: ssh: connect to host the remote machine port 22",
  );
  const res = await lanes.runLane({ kind: "brain", cmd: "pcc-brain", name: "Mini: PCC (#pcc)" }, "ping", {});
  assert.ok(res.error && res.error.includes("never pops open Terminal.app"), `unexpected: ${JSON.stringify(res)}`);
});

await test("/system full prompt display, cross-session ↑ recall, and resize re-wrap", async () => {
  const e = mockEngine({
    systemPrompt: "A detailed system persona prompt ending with FULL_TAIL_TOKEN.",
    async send(_t, { onToken }) {
      const x = "word ".repeat(60);
      onToken(x);
      return { text: x, stats: { tokens: 60, tokPerSec: 60, elapsedSec: 1 }, attachedFiles: [], skippedFiles: [] };
    },
  });
  await drive(e, async ({ type, key, stdout }) => {
    await key(UP);
    await waitFor(() => strip(stdout.out).includes("older question from another session"));
    await key("\x15");
    await type("/system\r");
    await waitFor(() => strip(stdout.out).includes("System prompt"));
    await key(DOWN);
    await waitFor(() => strip(stdout.out).includes("FULL_TAIL_TOKEN"));
    await key(ESC);
    await type("long\r");
    await waitFor(() => strip(stdout.out).includes("word word word"));
    const mark = stdout.chunks.length;
    stdout.columns = 50;
    stdout.emit("resize");
    await waitFor(() => stdout.since(mark).includes("\x1b[2J"));
    const widest = Math.max(...strip(stdout.since(mark)).split("\n").filter((l) => l.includes("word")).map((l) => [...l].length));
    assert.ok(widest <= 50, `wider than 50 after resize: ${widest}`);
  }, { columns: 100 });
});

// ───────────────────────── 4. CLI + Web Server over Mock OpenAI Brain ─────────────────────────
console.log("cli + web server");
const seenPayloads = [];
const mockSrv = http.createServer(async (req, res) => {
  if (req.url.endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-qwen4" }] }));
  }
  let b = "";
  for await (const c of req) b += c;
  const body = JSON.parse(b || "{}");
  seenPayloads.push(body);
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  for (const t of ["<think>hidden thought</think>\n", "Remote ", `OK (${body.model}) **bold**`]) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});
await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${mockSrv.address().port}/v1|mock-qwen4`;
const node = process.execPath;
const baseEnv = { ...process.env, CHAT_BRAIN: MOCK };
const runCli = (args, opts = {}) =>
  new Promise((ok) => {
    const c = spawn(node, args, { cwd: ROOT, env: opts.env || baseEnv });
    let o = "", er = "";
    c.stdout.on("data", (d) => (o += d));
    c.stderr.on("data", (d) => (er += d));
    const t = setTimeout(() => c.kill("SIGKILL"), 20000);
    c.on("close", (code) => { clearTimeout(t); ok({ code, o, er }); });
    if (opts.input != null) c.stdin.end(opts.input);
  });

await test("chat.mjs --help, server.mjs --help, and setup.mjs --check exit 0 cleanly", () => {
  for (const args of [["chat.mjs", "--help"], ["server.mjs", "--help"], ["setup.mjs", "--check"]]) {
    const r = spawnSync(node, args, { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.status, 0, `${args.join(" ")} failed: ${r.stderr}`);
  }
});

await test("--once and --remote format output and strip <think> blocks", async () => {
  const r = await runCli(["chat.mjs", "--remote", MOCK, "--once", "ping"]);
  assert.equal(r.code, 0, r.er);
  assert.ok(r.o.includes("Remote OK (mock-qwen4) bold") && !r.o.includes("**") && !r.o.includes("hidden thought"), r.o);
});

await test("auto-fallback walks chain when default is down, but never swaps explicit --model", async () => {
  const okFallback = await runCli(["chat.mjs", "--once", "ping"], {
    env: { ...baseEnv, CHAT_BRAIN: "http://127.0.0.1:9/v1|dead", CHAT_FALLBACK: `http://127.0.0.1:9/v1|dead,${MOCK}` },
  });
  assert.equal(okFallback.code, 0, okFallback.er);
  assert.ok(okFallback.o.includes("Remote OK (mock-qwen4)"));

  const pinnedFail = await runCli(["chat.mjs", "--model", "http://127.0.0.1:9/v1|dead", "--once", "ping"], {
    env: { ...baseEnv, CHAT_FALLBACK: MOCK },
  });
  assert.notEqual(pinnedFail.code, 0);
});

await test("piped multi-turn CLI saves session & --resume replays conversation", async () => {
  seenPayloads.length = 0;
  const r1 = await runCli(["chat.mjs", "--model", MOCK], { input: "turn one\nturn two\nquit\n" });
  assert.equal(r1.code, 0, r1.er);
  assert.equal(seenPayloads.at(-1).messages.filter((m) => m.role === "user").length, 2);
  const m = r1.o.match(/Session saved:\s*([A-Za-z0-9_-]+)/);
  assert.ok(m, "missing Session saved ID: " + r1.o);

  const r2 = await runCli(["chat.mjs", "--model", MOCK, "--resume", m[1]], { input: "quit\n" });
  assert.equal(r2.code, 0, r2.er);
  assert.ok(r2.o.includes("turn one") && r2.o.includes("Remote OK"));
});

await test("web server lifecycle: static, SSE chat/compare/combine, active-DELETE reset, /v1/chat/completions", async () => {
  const port = 3910 + Math.floor(Math.random() * 80);
  const srv = spawn(node, ["server.mjs", "--port", String(port), "--model", MOCK], { cwd: ROOT, env: baseEnv });
  try {
    const base = `http://127.0.0.1:${port}`;
    await waitFor(
      () => fetch(base + "/api/info").then((r) => r.ok, () => false),
      { timeoutMs: 8000, stepMs: 80, msg: "server.mjs never started" },
    );

    for (const p of ["/", "/vendor/marked.esm.js", "/vendor/latex-math.mjs"]) {
      assert.equal((await fetch(base + p)).status, 200, p);
    }

    const sseChat = await (await fetch(base + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hello web" }),
    })).text();
    assert.ok(sseChat.includes('"done":true') && sseChat.includes("Remote ") && !sseChat.includes("hidden thought"));

    const info1 = await (await fetch(base + "/api/info")).json();
    const activeId = info1.chatId;
    assert.ok(Array.isArray(info1.promptHistory));

    // Compare + Combine over SSE
    const sseCmp = await (await fetch(base + "/api/compare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "compare q", targets: [MOCK, MOCK], mode: "auto" }),
    })).text();
    assert.ok(sseCmp.includes('"allDone":true'));

    const sseCmb = await (await fetch(base + "/api/combine", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })).text();
    assert.ok(sseCmb.includes('"done":true'));

    // Export Markdown
    const exp = await fetch(base + "/api/export");
    assert.equal(exp.status, 200);
    assert.ok((await exp.text()).includes("hello web"));

    // Deleting active chat must reset server session to a fresh ID (§3.8)
    const delResp = await (await fetch(`${base}/api/chats/${activeId}`, { method: "DELETE" })).json();
    assert.equal(delResp.resetActive, true);
    assert.notEqual(delResp.info.chatId, activeId, "active chat ID was not reset on DELETE");

    // OpenAI-compatible /v1/models & /v1/chat/completions
    const modelsResp = await (await fetch(base + "/v1/models")).json();
    assert.equal(modelsResp.object, "list");
    const oa = await (await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "v1 ping" }] }),
    })).json();
    assert.ok(oa.choices[0].message.content.includes("Remote OK"));
  } finally {
    srv.kill();
  }
});

await test("web UI HTML contains all required parity controls", () => {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  for (const token of [
    "/vendor/marked.esm.js",
    "/vendor/latex-math.mjs",
    'id="modelSelect"',
    'id="systemSelect"',
    'id="tempSelect"',
    'id="statsBar"',
    'id="attachBar"',
    'id="attachBtn"',
    'id="queueBar"',
    'id="comparePick"',
    "Connect OpenAI URL...",
    "msg-copy",
    "ArrowUp",
    "laneColor",
    "MATH_MARK",
  ]) {
    assert.ok(html.includes(token), "public/index.html missing " + token);
  }
});

mockSrv.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
