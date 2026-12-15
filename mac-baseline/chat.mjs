#!/usr/bin/env node
// Terminal chat: Ink TUI on a TTY; headless Markdown when piped or --once.
import readline from "node:readline";
import { parseArgs, USAGE_COMMON } from "./lib/runtime.mjs";
import { latestChatId, validId } from "./lib/chat-store.mjs";
import { renderTerminalMarkdown } from "./lib/terminal-markdown.mjs";

const USAGE = `Usage: node chat.mjs [options]
  npm run chat | chat:cpu | chat:resume [-- <id>]

${USAGE_COMMON}
  --once "<prompt>"       one-shot answer (headless, not saved)
  --color                 force ANSI colour in headless mode
  --resume [id]           resume latest (or given) saved chat
  --compare               start in compare mode with the default set (CHAT_COMPARE, default #applefm,#pcc,#zb,#mlx)
  --check [targets…]      health table: does every brain answer, how fast, which model (npm run check)
`;

const args = parseArgs(process.argv.slice(2));
if (args.help) { process.stdout.write(USAGE); process.exit(0); }
if (args.check) {
  const { healthCheck } = await import("./lib/check.mjs");
  const rows = await healthCheck({ targets: args._ });
  process.exit(rows.some((r) => r.ok) ? 0 : 1);
}

let resumeId = null;
if (args.resume !== undefined) {
  resumeId = args.resume === true ? latestChatId() : args.resume;
  if (resumeId && !validId(resumeId)) { console.error("invalid chat id"); process.exit(2); }
  if (!resumeId) console.error("No saved chats to resume — starting a new one.");
}

const { Engine } = await import("./lib/engine.mjs");
const engine = new Engine({ ...args, persist: !args.once });
await engine.init({ resumeId });

const color = args.color || !!process.stdout.isTTY;
const md = (s) => renderTerminalMarkdown(s, { color, width: process.stdout.columns || 100 });

function resumeHint() {
  if (!engine.chat?.messages.length) return;
  const id = engine.chat.id;
  console.log(`\nSession saved: ${id}\nResume this chat: npm run chat:resume -- ${id}\n                  (or: node chat.mjs --resume ${id})\nResume latest chat: npm run chat:resume`);
}

if (args.reportsWait || args.reportsReply) { // the Claude-session side of /fix (lib/report.mjs)
  const R = await import("./lib/report.mjs");
  if (args.reportsReply) { console.log(R.replyReport(args.reportsReply, args._summary || "fixed", { restart: !args.noRestart })); process.exit(0); }
  for (const r of await R.waitReports()) console.log(`===== REPORT ${r.id} =====\n${r.text}`);
  process.exit(0);
}

if (args.once) {
  await engine.send(args.once, { onToken: () => {} }).then((r) => console.log(md(r.text)));
  await engine.dispose(); process.exit(0);
}

if (process.stdin.isTTY && process.stdout.isTTY) {
  const { startTui } = await import("./lib/tui.mjs");
  const { restart } = await startTui(engine, {}, { compare: !!args.compare });
  if (restart) { // /fix landed: start again on the new code, same conversation
    await engine.dispose();
    const { spawnSync } = await import("node:child_process");
    const rest = process.argv.slice(2).filter((a, i, all) => a !== "--resume" && all[i - 1] !== "--resume" && a !== "--compare");
    const r = spawnSync(process.execPath, [process.argv[1], ...rest, "--resume", engine.chat.id, ...(args.compare ? ["--compare"] : [])], { stdio: "inherit" });
    process.exit(r.status ?? 0);
  }
  resumeHint();
  await engine.dispose(); process.exit(0);
}

// ---- headless (piped) ----
if (resumeId) {
  console.log(`Resumed ${engine.chat.id} — ${engine.chat.title}`);
  for (const m of engine.chat.messages) {
    if (m.role === "user") console.log(`\n${color ? "\x1b[32m" : ""}You:${color ? "\x1b[39m" : ""} ${m.text}`);
    else if (m.role === "assistant") console.log(`\n[${m.model}]\n` + md(m.text));
    else if (m.role === "compare") for (const r of m.results) console.log(`\n[${r.model}]\n` + md(r.error ? "ERROR: " + r.error : r.text));
  }
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
for await (const line of rl) {
  const t = line.trim();
  if (!t) continue;
  if (["quit", "exit", "/quit", "/exit"].includes(t.toLowerCase())) break;
  if (t.startsWith("/compare ")) {
    const [, ...targets] = t.split(/\s+/);
    const mode = targets[0] === "seq" ? (targets.shift(), "sequential") : targets[0] === "sim" ? (targets.shift(), "simultaneous") : "simultaneous";
    console.error(`(compare ${mode} armed for next line: ${targets.join(", ")})`);
    globalThis.__cmp = { mode, targets }; continue;
  }
  if (t.startsWith("/combine")) {
    const r = await engine.combine(t.slice(8).trim() || null);
    console.log(`\n[⊕ combined by ${r.model} from ${r.from.length}]\n` + md(r.text)); continue;
  }
  console.log(`\nYou: ${t}`);
  if (globalThis.__cmp) {
    const { results } = await engine.compare(globalThis.__cmp.targets, t, { mode: globalThis.__cmp.mode });
    for (const r of results) console.log(`\n[${r.model}] ${r.tokens} tok · ${r.tokPerSec} tok/s · ${r.elapsedSec}s\n` + md(r.error ? "ERROR: " + r.error : r.text));
    continue;
  }
  const r = await engine.send(t);
  for (const s of r.skippedFiles) console.error(`⚠ ${s.reason}: ${s.path}`);
  console.log(`\n[${engine.modelName}]\n` + md(r.text) + `\n(${r.stats.tokens} tok · ${r.stats.tokPerSec} tok/s)`);
}
resumeHint();
await engine.dispose();
process.exit(0);
