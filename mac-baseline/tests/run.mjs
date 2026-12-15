// convey chat — acceptance suite (`npm test`). No model weights, no network beyond 127.0.0.1 mocks.
// Every TUI case here is a bug a human hit on 2026-12-10/11; the suite exists so the next one is caught by a test.
// Harness pattern (MockStdin/MockStdout driving Ink) adapted from esajuhaniruoho-prog/chat_bootstrap win-baseline/tests/run.mjs.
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "convey-chat-test-"));
process.env.CONVEY_CHAT_DIR = path.join(TMP, "chats"); // never touch the real chats/

const { renderTerminalMarkdown, visibleLength } = await import("../lib/terminal-markdown.mjs");
const { latexToUnicode } = await import("../lib/latex-math.mjs");
const store = await import("../lib/chat-store.mjs");
const qol = await import("../lib/qol.mjs");
const { startTui, laneColor, assertController } = await import("../lib/tui.mjs");

const strip = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("  ✓ " + name); }
  catch (e) { failed++; console.log("  ✗ " + name + "\n      " + String(e?.message || e).split("\n").slice(0, 6).join("\n      ")); }
}

// ───────────────────────── renderer ─────────────────────────
console.log("renderer");
const R = (md, width = 46) => renderTerminalMarkdown(md, { width, color: false });
const CASES = [
  ["display math stays inside its list item", "- **Active Power:**\n  \\[\n  P = V \\times I \\times \\cos(\\phi) \\approx \\frac{\\sqrt{2}}{2} \\, \\text{W}\n  \\]\n- next item",
    (o) => { assert.match(o, /• Active Power:\n {2}P = V × I × cos\(φ\) ≈ √2\/2 W\n• next item/); }],
  ["inline \\( \\) math", "Managing \\(Q\\) and \\(S^2 = P^2 + Q^2\\).", (o) => assert.ok(o.includes("S² = P² +") && !o.includes("\\("))],
  ["padded $ … $ is math", "resistance $ R = \\frac{V}{I} $ and $ V $", (o) => assert.ok(o.includes("R = V/I") && !o.includes("$"), o)],
  ["bare symbol outside $", "V \\uparrow → I \\downarrow, C:\\Users", (o) => assert.ok(o.includes("V ↑ → I ↓") && o.includes("C:\\Users"), o)],
  ["currency is not math", "It costs $50 and $100 today.", (o) => assert.ok(o.includes("$50 and $100"))],
  ["$..$ math, subscripts", "Energy $E = mc^2$ and $a_i$.", (o) => assert.ok(o.includes("E = mc²") && o.includes("a_i"))],
  ["function spacing: S sin φ, cos(φ)", "\\[ Q = S\\sin\\phi = V I \\cos(\\phi) \\]", (o) => assert.ok(o.includes("Q = S sin φ = V I cos(φ)"), o)],
  ["numeric subscripts → ₀ ₁", "\\( V_{rms} = V_0/\\sqrt{2} \\) and \\( x_1 \\)", (o) => assert.ok(o.includes("V_rms = V₀/√2") && o.includes("x₁"), o)],
  ["accents + mathcal never mangle", "\\( \\mathcal{L} = \\hat{H} + \\mathbb{R} \\)", (o) => assert.ok(o.includes("L = Ĥ + ℝ"), o)],
  ["unknown command stays visible", "\\( \\foo{x} \\)", (o) => assert.ok(o.includes("\\foo"), o)],
  ["math survives Markdown emphasis", "Here \\(a_1 * b_1 * c\\) ok", (o) => assert.ok(o.includes("a₁ * b₁ * c"), o)],
  ["fenced code keeps raw TeX, box aligned", "```tex\n\\frac{a}{b}\n```", (o) => {
    assert.ok(o.includes("\\frac{a}{b}"));
    const ls = o.split("\n"); assert.equal(new Set(ls.map((l) => visibleLength(l))).size, 1, "code box edges misaligned:\n" + o);
  }],
  ["table borders", "| A | B |\n|---|---|\n| **1** | 2 |", (o) => assert.ok(o.includes("┌") && o.includes("│ 1 ") && !o.includes("**"))],
  ["long word hard-wraps within width", "see /var/log/app/very-long-unbroken-diagnostic-filename-for-wrap-check.log ok",
    (o) => o.split("\n").forEach((l) => assert.ok(visibleLength(l) <= 46, l))],
  ["no raw markers anywhere", "# H\n\n**b** _i_ ~~s~~ \\(\\times\\)", (o) => assert.ok(!/\*\*|\\times|\\\(|~~/.test(o), o)],
];
for (const [name, md, check] of CASES) await test(name, () => check(R(md)));
await test("color output also clean", () => { const o = strip(renderTerminalMarkdown("**x** \\(\\alpha\\)", { width: 40, color: true })); assert.equal(o.trim(), "x α"); });
await test("latexToUnicode frac/sqrt atoms", () => { assert.equal(latexToUnicode("\\frac{\\sqrt{2}}{2}"), "√2/2"); assert.equal(latexToUnicode("\\frac{a+b}{2}"), "(a+b)/2"); });

// ───────────────────────── store / qol ─────────────────────────
console.log("store + qol");
await test("chat ids reject path escape", () => assert.throws(() => store.loadChat("../x"), /invalid/));
await test("cross-session prompt history (newest last, deduped)", () => {
  const a = store.newChat(); a.messages.push({ role: "user", text: "old q", timestamp: "2026-01-01T00:00:00Z" }); store.saveChat(a);
  const b = store.newChat(); b.messages.push({ role: "user", text: "new q", timestamp: "2026-01-02T00:00:00Z" },
    { role: "user", text: "old q", timestamp: "2026-01-01T00:00:00Z" }); store.saveChat(b);
  assert.deepEqual(store.recentUserPrompts(10), ["new q", "old q"]);
});
await test("@file: utf-8, utf-16 BOM, binary skipped, quoted spaces", () => {
  const d = path.join(TMP, "files"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "my file.txt"), "secret payload 42");
  fs.writeFileSync(path.join(d, "u16.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello utf16", "utf16le")]));
  fs.writeFileSync(path.join(d, "bin.dat"), Buffer.from([0, 1, 2]));
  const r = qol.expandFileRefs(`read @"${d}/my file.txt" and @${d}/u16.txt and @${d}/bin.dat`);
  assert.ok(r.prompt.includes("secret payload 42") && r.prompt.includes("hello utf16"));
  assert.deepEqual(r.attachedFiles, ["my file.txt", "u16.txt"]); assert.equal(r.skippedFiles.length, 1);
});
await test("drag-drop paste normalizes file:// and \\-escaped paths to @refs", () => {
  const f = path.join(TMP, "files", "my file.txt");
  assert.ok(qol.normalizePastedPaths(pathToFileURL(f).href).startsWith('@"'));
  assert.ok(qol.normalizePastedPaths(f.replace(/ /g, "\\ ")).startsWith('@"'));
  assert.equal(qol.normalizePastedPaths("plain text"), "plain text");
});
await test("typing '/' lists EVERY command with a description", () => {
  const m = qol.slashMatches("/"); assert.equal(m.length, qol.SLASH.length);
  for (const x of m) assert.ok(x.help, `no description for ${x.cmd}`);
});
await test("lane colours: 8 brains → 8 distinct colours (not 2)", () => {
  const names = ["#pcc", "#applefm", "#mlx", "#gemma", "#zbook", "#gemini", "#groq", "#deepseek"];
  assert.equal(new Set(names.map(laneColor)).size, names.length);
  assert.equal(laneColor("#gemma — gemma4"), laneColor("#gemma — gemma4"), "colour must be stable");
});

// ───────────────────────── TUI (mock controller, mock terminal) ─────────────────────────
console.log("tui");
class MockStdin extends PassThrough { constructor() { super(); this.isTTY = true; } setRawMode() {} ref() {} unref() {} }
class MockStdout extends EventEmitter {
  constructor(columns = 80, rows = 24) { super(); this.columns = columns; this.rows = rows; this.isTTY = true; this.chunks = []; }
  write(c, a, b) { this.chunks.push(String(c)); (typeof a === "function" ? a : b)?.(); return true; }
  get out() { return this.chunks.join(""); }
  since(i) { return this.chunks.slice(i).join(""); }
}
function mockEngine(over = {}) {
  const calls = [];
  const e = {
    calls, modelName: "#gemma — gemma4:e4b", backend: "remote", temperature: 0.6, systemPrompt: "Be helpful.", used: 0, contextSize: 32768,
    chat: { id: "t1", title: "t", messages: [] },
    async send(text, { onToken }) { calls.push(["send", text]); for (const t of ["**Bold** ", "and \\(x^2\\)"]) { onToken(t); await sleep(5); }
      return { text: "**Bold** and \\(x^2\\)", stats: { tokens: 2, tokPerSec: 1, elapsedSec: 0.1 }, attachedFiles: [], skippedFiles: [] }; },
    async compare(targets, text, { onLanes, onEvent }) {
      calls.push(["compare", targets, text]);
      const names = targets.map((t) => `${t} — model-of-${t.slice(1)}`); onLanes(names);
      for (let k = 0; k < 6; k++) { names.forEach((_, i) => onEvent({ lane: i, token: k === 0 ? "**Live** " : `\\(\\alpha_${k}\\) ` })); await sleep(15); }
      const results = names.map((n) => ({ model: n, text: "**Done** \\(\\beta\\)", tokens: 6, tokPerSec: 3, elapsedSec: 0.1 }));
      results.forEach((r, i) => onEvent({ lane: i, done: true, result: r }));
      return { results, attachedFiles: [], skippedFiles: [] };
    },
    async combine() { calls.push(["combine"]); return { text: "merged", stats: { elapsedSec: 0.1 }, model: "#gemma", from: ["a", "b"] }; },
    async brains() { return ["#gemma", "#pcc", "#zbook", "#mlx"]; },
    async laneNames(bs) { return bs.map((b) => b + " — model"); },
    async setModel(n) { calls.push(["setModel", n]); this.modelName = n; },
    async setSystem(p) { calls.push(["setSystem", p]); this.systemPrompt = p; },
    async reset() {}, async resume() {},
    promptHistory: () => ["older question from another session"],
    ...over,
  };
  return e;
}
async function drive(engine, steps, { columns = 80, rows = 24, timeout = 8000 } = {}) {
  const stdin = new MockStdin(), stdout = new MockStdout(columns, rows);
  const done = startTui(engine, { stdin, stdout, stderr: new MockStdout(), debug: false });
  const type = async (s, d = 6) => { for (const ch of s) { stdin.write(ch); await sleep(d); } };
  const key = async (seq) => { stdin.write(seq); await sleep(40); };
  const t = setTimeout(() => { stdin.write("\x03"); stdin.write("\x03"); }, timeout);
  await sleep(60);
  await steps({ type, key, stdin, stdout, settle: (ms = 80) => sleep(ms) });
  await type("quit\r"); await done; clearTimeout(t);
  return stdout;
}
const ENTER = "\r", UP = "\x1b[A", DOWN = "\x1b[B", ESC = "\x1b";

await test("assertController rejects an incomplete controller", () => assert.throws(() => assertController({ send() {} }), /missing/));
await test("'/' opens the command dropdown with descriptions", async () => {
  let shot = "";
  await drive(mockEngine(), async ({ type, stdout, settle }) => { await type("/"); await settle(); shot = strip(stdout.out); await type("\x15"); });
  for (const c of ["/compare", "/combine", "/system", "/model", "/history"]) assert.ok(shot.includes(c), "dropdown missing " + c);
  assert.ok(shot.includes("pick brains side by side"), "descriptions missing");
});
await test("single answer is formatted (no ** or \\( in output)", async () => {
  const o = await drive(mockEngine(), async ({ type, settle }) => { await type("hi\r"); await settle(250); });
  const s = strip(o.out); assert.ok(s.includes("Bold and x²"), s.slice(-400)); assert.ok(!s.includes("**Bold") && !s.includes("\\(x"));
});
await test("LIVE compare columns are formatted while streaming (not just at the end)", async () => {
  const e = mockEngine();
  const o = await drive(e, async ({ type, settle }) => { await type("/compare #pcc #gemma\r"); await settle(); await type("go\r"); await settle(400); });
  const s = strip(o.out);
  assert.ok(s.includes("Live α"), "live frame never showed formatted text"); assert.ok(!s.includes("**Live") && !s.includes("\\alpha"), "raw markdown/LaTeX leaked");
  assert.ok(s.includes("#pcc — model-of-pcc") && s.includes("#gemma — model-of-gemma"), "every lane must name its model");
  assert.ok(s.includes("Done β"));
});
await test("type-ahead queue: second prompt waits, then runs in order", async () => {
  const e = mockEngine({ async send(text, { onToken }) { this.calls.push(["send", text]); onToken("ok"); await sleep(250); return { text: "ok", stats: { tokens: 1, tokPerSec: 1, elapsedSec: 0.2 }, attachedFiles: [], skippedFiles: [] }; } });
  const o = await drive(e, async ({ type, settle }) => { await type("first\r"); await settle(40); await type("second\r", 3); await settle(80);
    for (let i = 0; i < 40 && e.calls.length < 2; i++) await settle(25); await settle(300); });
  assert.deepEqual(e.calls.map((c) => c[1]), ["first", "second"]); assert.ok(strip(o.out).includes("Queued (1)"));
});
await test("/model pick turns compare OFF and the next turn goes to that one brain", async () => {
  const e = mockEngine();
  const o = await drive(e, async ({ type, key, stdout, settle }) => {
    await type("/compare #pcc #gemma\r"); await settle();
    assert.ok(strip(stdout.out).includes("COMPARE"), "compare mode must be visible in the status bar");
    await type("/model\r"); await settle(); await key(DOWN); await key(ENTER); await settle();
    const mark = stdout.chunks.length; await type("solo\r"); await settle(250);
    assert.ok(!strip(stdout.since(mark)).includes("⚖ COMPARE"), "status bar still says COMPARE");
  });
  assert.deepEqual(e.calls.find((c) => c[0] === "setModel"), ["setModel", "#pcc"]);
  assert.ok(e.calls.some((c) => c[0] === "send" && c[1] === "solo") && !e.calls.some((c) => c[0] === "compare"), JSON.stringify(e.calls));
  void o;
});
await test("/compare picker: Space picks two specific brains, Enter arms them", async () => {
  const e = mockEngine();
  await drive(e, async ({ type, key, settle }) => {
    await type("/compare\r"); await settle(120); await key(" "); await key(DOWN); await key(DOWN); await key(" "); await key(ENTER); await settle();
    await type("q\r"); await settle(400);
  });
  assert.deepEqual(e.calls.find((c) => c[0] === "compare")?.[1], ["#gemma", "#zbook"]);
});
await test("/compare opens with the default set pre-ticked; Enter starts all of them", async () => {
  const e = mockEngine({ compareDefaults: () => ["#pcc", "#zbook", "#nope"] });
  await drive(e, async ({ type, key, settle }) => { await type("/compare\r"); await settle(120); await key(ENTER); await settle(); await type("q\r"); await settle(400); });
  assert.deepEqual(e.calls.find((c) => c[0] === "compare")?.[1], ["#pcc", "#zbook"], "pre-ticked = defaults that exist");
});
await test("/compcomb compares the default set, then combines automatically", async () => {
  const e = mockEngine({ compareDefaults: () => ["#pcc", "#zbook"] });
  const o = await drive(e, async ({ type, settle }) => { await type("/compcomb\r"); await settle(120); await type("why\r"); await settle(500); });
  const cmp = e.calls.findIndex((c) => c[0] === "compare"), cmb = e.calls.findIndex((c) => c[0] === "combine");
  assert.deepEqual(e.calls[cmp]?.[1], ["#pcc", "#zbook"], "compare set");
  assert.ok(cmb > cmp, "combine must run after compare");
  assert.ok(strip(o.out).includes("combined by"), "no combined answer shown");
});
await test("copy-on-select: selwatch builds, line decoding, off under a mock terminal", async () => {
  const C = await import(path.join(ROOT, "lib/copy-select.mjs"));
  assert.equal(C.decodeLine("a\\nb\\\\c"), "a\nb\\c");
  if (process.platform === "darwin") assert.ok(C.ensureSelwatch(), "selwatch did not compile");
  let spawned = false; const stop = C.startCopyOnSelect({ title: "t", out: { isTTY: false, write() {} }, copy: () => (spawned = true) });
  stop(); assert.equal(spawned, false);
});
await test("queued messages show in full, never cut", async () => {
  const long = "how close is radiant energy, to the energy of the aether as described by tesla and moray";
  const e = mockEngine({ async send(t, { onToken }) { await new Promise((ok) => setTimeout(ok, 2500)); onToken("x"); return { text: "x", stats: { tokens: 1, tokPerSec: 1, elapsedSec: 2.5 }, attachedFiles: [], skippedFiles: [] }; } });
  const o = await drive(e, async ({ type, settle }) => { await type("first\r"); await settle(80); await type(long + "\r"); await settle(150); });
  const flat = strip(o.out).replace(/\s+/g, " ");
  assert.ok(flat.includes("Queued (1)"), "no queue header");
  assert.ok(flat.includes("tesla and moray"), "queued text was cut off");
});
await test("/fix files a report; the reply shows and restarts the chat", async () => {
  process.env.CHAT_REPORTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chat-reports-"));
  const R = await import(path.join(ROOT, "lib/report.mjs"));
  const e = mockEngine();
  const o = await drive(e, async ({ type, settle }) => {
    await type("/fix queued text gets cut off\r"); await settle(150);
    const [r] = await R.waitReports({ pollMs: 50 });
    assert.ok(r.text.includes("queued text gets cut off") && r.text.includes("chat:"), "report body");
    R.replyReport(r.id, "queue shows full text");
    await settle(1500);
  });
  const flat = strip(o.out);
  assert.ok(flat.includes("📨 reported"), "no report confirmation");
  assert.ok(flat.includes("🛠 fixed: queue shows full text"), "reply not shown");
  delete process.env.CHAT_REPORTS_DIR;
});
await test("compare colours: one gradient in lane order, same colour live and finished", async () => {
  const T = await import(path.join(ROOT, "lib/tui.mjs"));
  const names = ["CloudcityMacMini: Apple Foundation Model (#applefm)", "CloudcityMacMini: Apple Foundation Model (Private Cloud Compute) (#pcc)", "Zbook: Qwen3-8B (#zb)", "CloudcityMacMini: Qwen3-4B-Instruct-2507-8bit (#mlx)"];
  T.setLaneOrder(names);
  const cols = names.map((n) => T.laneColor(n));
  assert.equal(new Set(cols).size, 4, "each lane its own colour");
  assert.deepEqual(cols, [0, 1, 2, 3].map((i) => T.gradient(i, 4)), "colours follow the gradient in order");
  assert.equal(T.laneColor("CloudcityMacMini: Apple Foundation Model (#applefm)"), cols[0], "stable for the same lane");
});
await test("fallback notice shows when the default brain was down", async () => {
  const e = mockEngine({ async send(t, { onToken }) { onToken("hi"); this.modelName = "#zb — qwen3:8b";
    return { text: "hi", stats: { tokens: 1, tokPerSec: 1, elapsedSec: 0.1 }, attachedFiles: [], skippedFiles: [], fellBackFrom: "#gemma — gemma4", fallbackReason: "ssh timed out" }; } });
  const o = await drive(e, async ({ type, settle }) => { await type("hello\r"); await settle(250); });
  assert.ok(strip(o.out).includes("#gemma — gemma4 is unavailable"), "no fallback notice");
});
await test("/system picker shows the FULL prompt text; /system <text> sets a custom one", async () => {
  const e = mockEngine({ systemPrompt: "A very long current system prompt that must be shown in full, ending with UNIQUE-TAIL-WORD." });
  const o = await drive(e, async ({ type, key, settle }) => { await type("/system\r"); await settle(120); await key(DOWN); await settle(); await key(ESC);
    await type("/system You are a pirate\r"); await settle(); }, { columns: 100 });
  assert.ok(strip(o.out).includes("UNIQUE-TAIL-WORD"), "full text not shown");
  assert.deepEqual(e.calls.find((c) => c[0] === "setSystem"), ["setSystem", "You are a pirate"]);
});
await test("↑ recalls prompts from OTHER sessions", async () => {
  const o = await drive(mockEngine(), async ({ key, settle }) => { await key(UP); await settle(); await key("\x15"); });
  assert.ok(strip(o.out).includes("older question from another session"));
});
await test("resize clears and re-prints scrollback at the NEW width", async () => {
  const e = mockEngine({ async send(t, { onToken }) { const x = "word ".repeat(60); onToken(x); return { text: x, stats: { tokens: 1, tokPerSec: 1, elapsedSec: 0.1 }, attachedFiles: [], skippedFiles: [] }; } });
  await drive(e, async ({ type, stdout, settle }) => {
    await type("long\r"); await settle(250);
    const mark = stdout.chunks.length; stdout.columns = 50; stdout.emit("resize"); await settle(400);
    const after = stdout.since(mark);
    assert.ok(after.includes("\x1b[2J"), "no clear on resize");
    const widest = Math.max(...strip(after).split("\n").filter((l) => l.includes("word")).map((l) => [...l].length));
    assert.ok(widest <= 50, "re-printed text wider than the new terminal: " + widest);
  });
});

// ───────────────────────── CLI + server over a mock OpenAI brain ─────────────────────────
console.log("cli + server");
const seen = [];
const mock = http.createServer(async (req, res) => {
  if (req.url.endsWith("/models")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "mock-7b" }] })); }
  let b = ""; for await (const c of req) b += c; const body = JSON.parse(b || "{}"); seen.push(body);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const t of ["Remote ", `OK (${body.model}) **x**`]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
  res.end("data: [DONE]\n\n");
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${mock.address().port}/v1|mock-7b`;
const node = process.execPath, env = { ...process.env, CHAT_BRAIN: MOCK };
const run = (args, opts = {}) => new Promise((ok) => { const c = spawn(node, args, { cwd: ROOT, env, ...opts }); let o = "", er = "";
  c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (er += d)); const t = setTimeout(() => c.kill("SIGKILL"), 20000);
  c.on("close", (code) => { clearTimeout(t); ok({ code, o, er }); }); if (opts.input != null) { c.stdin.end(opts.input); } });

await test("--help exits 0 without loading anything (chat, server)", () => {
  for (const f of ["chat.mjs", "server.mjs"]) assert.equal(spawnSync(node, [f, "--help"], { cwd: ROOT }).status, 0, f);
});
await test("--once against an OpenAI-compatible brain, formatted", async () => {
  const r = await run(["chat.mjs", "--model", MOCK, "--once", "ping"]);
  assert.equal(r.code, 0, r.er); assert.ok(r.o.includes("Remote OK (mock-7b) x") && !r.o.includes("**"), r.o);
});
await test("lane names read Machine: Model, private hosts scrubbed", async () => {
  const L = await import(path.join(ROOT, "lib/lanes.mjs"));
  assert.equal(L.prettyOllama("qwen3:8b"), "Qwen3-8B");
  assert.equal(L.routeIfNew("Zbook: Qwen3-8B (#zb)", "zb/qwen3:8b"), null);
  assert.equal(L.routeIfNew("CloudcityMacMini: Qwen3-4B-Instruct-2507-8bit (#mlx)", "mlx/Qwen3-4B-Instruct-2507-8bit"), null);
  assert.equal(L.routeIfNew("DeepSeek: deepseek (#deepseek)", "openai/gpt-oss-120b"), "openai/gpt-oss-120b");
  assert.equal(L.scrubHosts("remote: ssh: connect to host private-worker-01.example.ts.net port 22"), "remote: ssh: connect to host the remote machine port 22");
  for (const [tag, want] of [["#applefm", "CloudcityMacMini: Apple Foundation Model (#applefm)"], ["#pcc", "CloudcityMacMini: Apple Foundation Model (Private Cloud Compute) (#pcc)"], ["#zb", "Zbook: Qwen3-8B (#zb)"], ["#gemma", "Remote: Gemma4-26B-A4B (#gemma)"]]) {
    const [l] = await L.resolveTargets([tag]).catch(() => [null]); if (l) assert.equal(l.name, want);
  }
});
await test("default brain down → falls back to the next brain in the chain", async () => {
  const r = await run(["chat.mjs", "--once", "ping"], { env: { ...env, CHAT_BRAIN: "http://127.0.0.1:9/v1|dead", CHAT_FALLBACK: `http://127.0.0.1:9/v1|dead,${MOCK}` } });
  assert.equal(r.code, 0, r.er); assert.ok(r.o.includes("Remote OK (mock-7b)"), r.o + r.er);
});
await test("an explicitly chosen brain is never swapped", async () => {
  const r = await run(["chat.mjs", "--model", "http://127.0.0.1:9/v1|dead", "--once", "ping"], { env: { ...env, CHAT_FALLBACK: MOCK } });
  assert.notEqual(r.code, 0); assert.ok(!r.o.includes("Remote OK"));
});
await test("headless pipe keeps multi-turn history for remote brains", async () => {
  seen.length = 0;
  const r = await run(["chat.mjs", "--model", MOCK], { input: "one\ntwo\nquit\n" });
  assert.equal(r.code, 0, r.er); assert.equal(seen.at(-1).messages.filter((m) => m.role === "user").length, 2);
});
await test("web server: /, vendor, /api/info, /api/chat SSE, /v1/chat/completions", async () => {
  const port = 3900 + Math.floor(Math.random() * 90);
  const srv = spawn(node, ["server.mjs", "--port", String(port), "--model", MOCK], { cwd: ROOT, env });
  try {
    const base = `http://127.0.0.1:${port}`; let ok = false;
    for (let i = 0; i < 80 && !ok; i++) { await sleep(100); ok = await fetch(base + "/api/info").then((r) => r.ok, () => false); }
    assert.ok(ok, "server never came up");
    for (const p of ["/", "/vendor/marked.esm.js", "/vendor/latex-math.mjs"]) assert.equal((await fetch(base + p)).status, 200, p);
    const sse = await (await fetch(base + "/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "hi" }) })).text();
    assert.ok(sse.includes('"done":true') && sse.includes("Remote "), sse.slice(0, 300));
    const oa = await (await fetch(base + "/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }) })).json();
    assert.ok(oa.choices[0].message.content.includes("Remote OK"));
    const info = await (await fetch(base + "/api/info")).json();
    assert.ok(Array.isArray(info.promptHistory), "/api/info must carry cross-session promptHistory");
  } finally { srv.kill(); }
});
await test("web UI has the parity controls", () => {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  for (const id of ['id="systemSelect"', 'id="tempSelect"', 'id="statsBar"', "msg-copy", "ArrowUp", "laneColor", "MATH_MARK", 'id="comparePick"'])
    assert.ok(html.includes(id), "index.html missing " + id);
});
mock.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
