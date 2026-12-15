// Ink TUI — React.createElement, no JSX build step.
import { fileReport, watchReplies } from "./report.mjs";
import { startCopyOnSelect } from "./copy-select.mjs";
import React from "react";
import fsKeylog from "node:fs";
import { render, Box, Text, Static, useInput, usePaste, useApp, useWindowSize, useStdout } from "ink";
import { lexBlocks, renderTokens, renderTerminalMarkdown, wrap } from "./terminal-markdown.mjs";
import { listChats, deleteChat } from "./chat-store.mjs";
import { slashMatches, loadPresets, savePreset, deletePreset, PRESETS, copyToClipboard, lastCodeBlock, exportChat, normalizePastedPaths, completeAtPath, completeSlash } from "./qol.mjs";

const h = React.createElement;

/**
 * CONTROLLER CONTRACT — the TUI is a pure view over this interface (lib/engine.mjs implements it; tests pass a mock).
 * The view never touches models, lanes, files or the network itself.
 *   props:   modelName, backend, temperature (rw), systemPrompt, used, contextSize, chat {id,title,messages}
 *   turns:   send(text,{onToken,signal}) → {text, stats, attachedFiles, skippedFiles, trimmed}
 *            compare(targets,text,{mode,signal,onLanes,onEvent}) → {results, attachedFiles, skippedFiles}
 *            combine(brain,{onToken,signal}) → {text, stats, model, from}
 *   state:   brains(), setModel(name), setSystem(prompt), reset(), resume(id), promptHistory()
 *   lanes:   laneNames(targets) → display names (optional; for the compare picker)
 */
export const CONTROLLER_METHODS = ["send", "compare", "combine", "brains", "setModel", "setSystem", "reset", "resume", "promptHistory"];
export function assertController(c) {
  const missing = CONTROLLER_METHODS.filter((m) => typeof c?.[m] !== "function");
  if (missing.length) throw new Error("controller is missing: " + missing.join(", "));
  return c;
}
const { useState, useRef, useEffect, useCallback } = React;
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
// Lane colours. In a compare, the lanes share ONE soft gradient (teal → blue → violet → rose) in their
// order, and a lane keeps its colour from "waiting…" to its finished answer. Outside a compare a brain
// gets its own fixed point on that same gradient (by its #tag), so colours never jump.
const hsl = (h, s, l) => { s /= 100; l /= 100; const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))).toString(16).padStart(2, "0");
  return `#${f(0)}${f(8)}${f(4)}`; };
export const gradient = (i, n) => hsl(175 + (n > 1 ? i / (n - 1) : 0.5) * 165, 62, 72); // 175° teal … 340° rose
const tagOf = (name) => /\((#?[\w:.-]+)\)\s*$/.exec(name)?.[1] || name.split(" ")[0];
let ORDER = [], SEEN = []; // the running compare's lanes, in order
export function setLaneOrder(names) { ORDER = names.map(tagOf); }
export function laneColor(name = "") {
  const tag = tagOf(name.replace(/^⊕ combined by /, ""));
  const i = ORDER.indexOf(tag);
  if (i >= 0) return gradient(i, ORDER.length);
  if (!SEEN.includes(tag)) SEEN.push(tag); // outside a compare: first-seen order, so no two brains collide
  return gradient(SEEN.indexOf(tag) % 12, 12);
}

const HELP = `**Commands**
- \`/history\` — pick & resume a saved chat (↑/↓, Enter, d/Del delete, Esc)
- \`/model\` — hot-swap the local .gguf
- \`/compare\` — pick brains (Space, Enter) · \`/compare #pcc #gemma\` — exactly those side by side · \`/compare off\`. Targets: \`#pcc\`, \`#mlx\`, \`#gemma\`… (any notes #tag brain), \`tags:all\`, \`mlx\`, \`convey:remote\`, \`convey:mlx\`, \`convey:apple-fm\`, \`convey:all\`, \`gw:<model>\`, \`gw:all\`, \`https://host/v1|model\`, \`all\`
- \`/combine [brain]\` — merge the last /compare's answers into one (default: current brain)
- \`/system [prompt]\` — picker (Enter use · e edit · ✎ Custom) · \`/system save <name>\` · \`/system delete <name>\`
- \`/temp <0..2>\` · \`/copy\` · \`/copy code\` · \`/print\` · \`/export\` · \`/clear\` · \`/help\` · \`/exit\`

**Keys** — Enter send (queues while generating) · Shift+Enter / Ctrl+J newline · ↑/↓ history · Tab complete \`@file\` / commands · Esc/Ctrl+C stop · Ctrl+C idle = quit`;

function userBlock(text, files, width) {
  return h(Box, { flexDirection: "column", borderStyle: "single", borderLeft: true, borderRight: false, borderTop: false, borderBottom: false, borderColor: "green", paddingLeft: 1 },
    h(Text, { bold: true, color: "green" }, "You" + (files?.length ? "  " + files.map((f) => `[ @${f} ]`).join(" ") : "")),
    h(Text, null, wrap(text, width - 4)));
}
function modelHeader(name, extra = "") {
  return h(Text, { bold: true, color: laneColor(name.replace(/^⊕ combined by /, "")), wrap: "truncate" }, name + (extra ? "  " : ""), h(Text, { color: "gray", bold: false }, extra));
}

function App({ engine, initialItems, onExit, initialCompare = null, copySelect = null, onRestart = () => {} }) {
  const { exit } = useApp();
  const { columns = 80, rows = 24 } = useWindowSize();
  const width = Math.max(30, columns);
  const [items, setItems] = useState(initialItems); // Static items: {key, node}
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState(null); // {text, flushedChars} or compare {lanes:[{name,text,done,result}]}
  const [queue, setQueue] = useState([]);
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState({ tokens: 0, tps: 0, t0: 0 });
  const [spin, setSpin] = useState(0);
  const [picker, setPicker] = useState(null); // {kind, items:[{label,value}], index, title}
  const [compareSpec, setCompareSpec] = useState(initialCompare); // {mode, targets}
  const [notice, setNotice] = useState("");
  // /fix: reports go to the Claude session building this chat; its reply restarts us on the fixed code
  const reportIds = useRef(new Set());
  const [restartPending, setRestartPending] = useState(false);
  useEffect(() => watchReplies(reportIds.current, (r) => {
    add(h(Text, { color: "green", bold: true }, `🛠 fixed: ${r.summary}${r.restart ? "  — restarting on the new code…" : ""}`));
    if (r.restart) setRestartPending(true);
  }), []);
  // copy-on-select: whatever you select in this chat's window lands on the clipboard (lib/copy-select.mjs)
  useEffect(() => {
    if (!copySelect) return;
    return startCopyOnSelect({ title: `convey chat · ${engine.chat.id}`, out: copySelect.out, copy: copyToClipboard,
      onCopy: (t) => setNotice(`copied selection ✓ (${t.length} chars)`), onError: setNotice });
  }, []);
  const [menuIdx, setMenuIdx] = useState(0);
  const menu = picker ? [] : slashMatches(input);
  const histRef = useRef(null); if (histRef.current === null) histRef.current = engine.promptHistory(); // cross-session ↑/↓
  const histIdx = useRef(-1);
  const abortRef = useRef(null);
  const lastReply = useRef("");
  const keyN = useRef(0);
  const add = useCallback((node) => setItems((xs) => [...xs, { key: "k" + keyN.current++, node }]), []);
  // Items are stored as render functions of the CURRENT width, so a resize can re-print them correctly.
  const addMd = useCallback((md) => add((w) => h(Text, null, renderTerminalMarkdown(md, { width: w - 2, color: true }))), []);
  const { stdout } = useStdout();
  const [epoch, setEpoch] = useState(0);
  const firstSize = useRef(true);
  useEffect(() => {
    if (firstSize.current) { firstSize.current = false; return; }
    const t = setTimeout(() => { stdout.write("\x1b[2J\x1b[3J\x1b[H"); setEpoch((e) => e + 1); }, 120); // debounce drag-resize
    return () => clearTimeout(t);
  }, [columns, rows]);

  useEffect(() => { if (!busy) return; const t = setInterval(() => setSpin((s) => s + 1), 100); return () => clearInterval(t); }, [busy]);

  const quit = useCallback(async () => { abortRef.current?.abort(); exit(); onExit?.(); }, []);

  const combineStep = async (brain, ctl) => {
    let acc = ""; setLive({ text: "" });
    const r = await engine.combine(brain, { signal: ctl.signal, onToken: (t) => { acc += t; setStatus((x) => ({ ...x, tokens: x.tokens + 1 })); setLive({ text: acc }); } });
    add(modelHeader("⊕ combined by " + r.model, `${r.from.length} answers · ${r.stats.elapsedSec}s`)); addMd(r.text); lastReply.current = r.text;
  };

  const runTurn = useCallback(async (text) => {
    const ctl = new AbortController(); abortRef.current = ctl;
    setBusy(true); setStatus({ tokens: 0, tps: 0, t0: Date.now() }); setNotice("");
    try {
      if (compareSpec) {
        const lanes = [];
        setLive({ compare: true, lanes });
        const many = compareSpec.targets.length > 3 || compareSpec.targets.some((t) => /all$/.test(t)) || !compareSpec.targets.length;
        if (many) { add((w) => userBlock(text + " [compare]", null, w)); add(h(Box, { height: 1 })); }
        const { results, attachedFiles, skippedFiles } = await engine.compare(compareSpec.targets, text, {
          mode: compareSpec.mode, signal: ctl.signal,
          onLanes: (names) => { setLaneOrder(names); names.forEach((n) => lanes.push({ name: n, text: "", done: false })); setLive({ compare: true, lanes: [...lanes] }); },
          onEvent: (ev) => {
            const l = lanes[ev.lane]; if (!l) return;
            if (ev.token) { l.text += ev.token; setStatus((s) => ({ ...s, tokens: s.tokens + 1 })); }
            if (ev.done) {
              l.done = true; l.result = ev.result;
              if (lanes.length > 3) { // many lanes: commit the full answer now, stacked & formatted
                if (!l.printedHeader) { l.printedHeader = true; }
                const r = ev.result;
                add((w) => h(Box, { flexDirection: "column", borderStyle: "single", borderLeft: true, borderRight: false, borderTop: false, borderBottom: false, borderColor: r.error ? "red" : laneColor(r.model), paddingLeft: 1, marginBottom: 1 },
                  modelHeader(r.model, `${r.route ? "→ " + r.route + " · " : ""}${r.tokens} tok · ${r.tokPerSec} tok/s · ${r.elapsedSec}s${r.stopped ? " · stopped" : ""}`),
                  h(Text, { color: r.error ? "red" : undefined }, r.error ? "ERROR: " + r.error : renderTerminalMarkdown(r.text, { width: w - 4, color: true }))));
                l.committed = true;
              }
            }
            setLive({ compare: true, lanes: [...lanes] });
          },
        });
        if (lanes.length <= 3) { add((w) => userBlock(text + " [compare]", attachedFiles, w)); add(h(Box, { height: 1 })); }
        for (const [ri, r] of results.entries()) {
          if (lanes[ri]?.committed) continue;
          add((w) => h(Box, { flexDirection: "column", borderStyle: "single", borderLeft: true, borderRight: false, borderTop: false, borderBottom: false, borderColor: r.error ? "red" : laneColor(r.model), paddingLeft: 1 },
            modelHeader(r.model, `${r.route ? "→ " + r.route + " · " : ""}${r.tokens} tok · ${r.tokPerSec} tok/s · ${r.elapsedSec}s${r.stopped ? " · stopped" : ""}`),
            h(Text, { color: r.error ? "red" : undefined }, r.error ? "ERROR: " + r.error : renderTerminalMarkdown(r.text, { width: w - 4, color: true }))));
        }
        lastReply.current = results.map((r) => `## ${r.model}\n\n${r.text}`).join("\n\n");
        if (skippedFiles.length) setNotice(skippedFiles.map((s) => `⚠ ${s.reason}: ${s.path}`).join("  "));
        if (compareSpec.combine && !ctl.signal.aborted) {
          if (results.some((r) => !r.error && r.text.trim())) await combineStep(null, ctl);
          else add(h(Text, { color: "red" }, "⊕ nothing to combine: every brain failed"));
        }
      } else {
        add((w) => userBlock(text, null, w));
        add(h(Box, { height: 1 }));
        add(modelHeader(engine.modelName));
        let acc = "", flushed = 0;
        setLive({ text: "" });
        const r = await engine.send(text, {
          signal: ctl.signal,
          onToken: (t) => {
            acc += t; setStatus((s) => ({ ...s, tokens: s.tokens + 1, tps: (s.tokens + 1) / ((Date.now() - s.t0) / 1000) }));
            // flush completed blocks into <Static> so scrollback works mid-stream
            const toks = lexBlocks(acc.slice(flushed));
            if (toks.length > 1) {
              const done = toks.slice(0, -1);
              const raw = done.map((x) => x.raw).join("");
              if (raw.trim()) addMd(raw);
              flushed += raw.length;
            }
            setLive({ text: acc.slice(flushed) });
          },
        });
        if (acc.slice(flushed).trim()) addMd(acc.slice(flushed));
        add(h(Text, { color: "gray" }, `${r.stats.route ? "→ " + r.stats.route + " · " : ""}${r.stats.tokens} tok · ${r.stats.tokPerSec} tok/s · ${r.stats.elapsedSec}s${r.stats.stopped ? " · stopped" : ""}`));
        lastReply.current = r.text;
        if (r.fellBackFrom) add(h(Text, { color: "yellow" }, `⚠ ${r.fellBackFrom} is unavailable (${r.fallbackReason}) — answered by ${engine.modelName}; it stays your brain until /model`));
        const warn = [...r.skippedFiles.map((s) => `⚠ ${s.reason}: ${s.path}`), r.trimmed ? "⚠ attached files trimmed to fit context" : ""].filter(Boolean);
        if (r.attachedFiles.length) warn.unshift("attached: " + r.attachedFiles.map((f) => `[ @${f} ]`).join(" "));
        setNotice(warn.join("  "));
      }
    } catch (e) {
      add(h(Text, { color: "red" }, "Error: " + (e?.message || e)));
    } finally {
      setLive(null); setBusy(false); abortRef.current = null;
      if (ctl.signal.aborted) setPaused(true);
    }
  }, [compareSpec, width]);

  useEffect(() => { // restart only between turns, never mid-answer
    if (restartPending && !busy) { const t = setTimeout(() => { onRestart(); quit(); }, 1200); return () => clearTimeout(t); }
  }, [restartPending, busy]);

  // auto-dispatch queue
  useEffect(() => {
    if (!busy && !paused && !picker && queue.length) { const [next, ...rest] = queue; setQueue(rest); runTurn(next); }
  }, [busy, paused, queue, picker]);

  const command = useCallback(async (line) => {
    const [cmd, ...rest] = line.trim().split(/\s+/); const arg = line.trim().slice(cmd.length).trim();
    const c = cmd.toLowerCase();
    try {
      if (c === "/help") addMd(HELP);
      else if (c === "/exit" || c === "/quit") await quit();
      else if (c === "/combine") {
        const ctl = new AbortController(); abortRef.current = ctl; setBusy(true); setStatus({ tokens: 0, tps: 0, t0: Date.now() });
        try { await combineStep(arg || null, ctl); } finally { setLive(null); setBusy(false); abortRef.current = null; }
      }
      else if (c === "/fix" || c === "/report") {
        if (!arg) { setNotice("usage: /fix <what is wrong> — goes to the Claude session building this chat"); return; }
        const id = fileReport({ text: arg, chatId: engine.chat.id, model: engine.modelName, messages: engine.chat.messages, screen: notice });
        reportIds.current.add(id);
        add(h(Text, { color: "yellow" }, `📨 reported (${id}): ${arg}\n   the chat restarts by itself when the fix lands; keep chatting meanwhile`));
      }
      else if (c === "/compcomb") { // compare AND combine every question
        if (rest[0] === "off") { setCompareSpec(null); setNotice("compcomb off"); return; }
        const t = rest.length ? rest : (engine.compareDefaults?.() || []);
        setCompareSpec({ mode: "simultaneous", targets: t, combine: true });
        setNotice(`compcomb: ${t.join("  ⇆  ")}  → ⊕ combined by ${engine.modelName}  (/compcomb off)`);
      }
      else if (c === "/clear") { await engine.reset(); setItems([]); add(h(Text, { color: "gray" }, `New session ${engine.chat.id}`)); }
      else if (c === "/temp") { const v = Number(rest[0]); if (v >= 0 && v <= 2) { engine.temperature = v; setNotice(`temperature = ${v}`); } else setNotice("usage: /temp <0..2>"); }
      else if (c === "/copy") {
        const txt = rest[0] === "code" ? lastCodeBlock(lastReply.current) : lastReply.current;
        setNotice(!txt ? "nothing to copy" : copyToClipboard(txt) ? "copied ✓" : "clipboard tool not found");
      } else if (c === "/print" || c === "/export") { const p = exportChat(engine.chat); setNotice(`exported → ${p}`); }
      else if (c === "/system") {
        const m = arg.match(/^save\s+(.+)$/i), d = arg.match(/^delete\s+(.+)$/i);
        if (m) { const f = savePreset(m[1].trim(), engine.systemPrompt); setNotice(`saved preset "${m[1].trim()}" → ${f}`); }
        else if (d) setNotice(deletePreset(d[1].trim()) ? `deleted preset "${d[1].trim()}"` : `no saved preset "${d[1].trim()}" (built-ins can't be deleted)`);
        else if (arg) { await engine.setSystem(arg); setNotice("system prompt set — /system save <name> keeps it as a preset"); }
        else setPicker({ kind: "system", title: "System prompt  (↑/↓ · Enter use · e edit · Esc)", index: 0, items: [
          { label: "✎ Custom… write your own", value: "__custom__", full: "Opens the input with /system — type any prompt, Enter to apply." },
          { label: "● Current", value: engine.systemPrompt, full: engine.systemPrompt },
          ...Object.entries(loadPresets()).map(([k, v]) => ({ label: k, value: v, full: v })) ] });
      } else if (c === "/model") {
        const ms = await engine.brains();
        const named = await engine.laneNames(ms).catch(() => ms);
        const labels = ms.map((m, i) => named[i] && named[i] !== m && !named[i].startsWith("#") ? named[i] : m);
        setPicker({ kind: "model", title: "Switch model", index: Math.max(0, ms.indexOf(engine.spec)), items: ms.map((m, i) => ({ label: labels[i], value: m })) });
      } else if (c === "/history") {
        const cs = listChats();
        if (!cs.length) setNotice("no saved chats");
        else setPicker({ kind: "history", title: "Resume chat (d = delete)", index: 0, items: cs.map((x) => ({ label: `${x.updatedAt?.slice(0, 16)}  ${x.title}  (${x.count})`, value: x.id })) });
      } else if (c === "/compare") {
        let mode = "simultaneous", targets = rest;
        if (["off"].includes(rest[0])) { setCompareSpec(null); setNotice("compare off"); return; }
        if (rest[0] === "default" && engine.compareDefaults) { const t = engine.compareDefaults(); setCompareSpec({ mode: "simultaneous", targets: t }); setNotice(`compare: ${t.join("  ⇆  ")}`); return; }
        if (!rest.length) { // no args → pick the brains
          const bs = await engine.brains();
          const named = engine.laneNames ? await engine.laneNames(bs) : bs;
          const pre = (engine.compareDefaults?.() || []).filter((d) => bs.includes(d));
          setPicker({ kind: "compare", title: "Compare — Space pick · Enter start · Esc", index: 0, checked: pre,
            items: bs.map((b, i) => ({ label: named[i], value: b })) });
          return;
        }
        if (["sim", "simultaneous"].includes(rest[0])) targets = rest.slice(1);
        if (["seq", "sequential"].includes(rest[0])) { mode = "sequential"; targets = rest.slice(1); }
        setCompareSpec({ mode, targets }); setNotice(`compare ${mode}: ${targets.length ? targets.join(", ") : "every #tag brain"} — next prompt goes to every lane`);
      } else setNotice(`unknown command ${cmd} — /help`);
    } catch (e) { setNotice("Error: " + (e?.message || e)); }
  }, [quit]);

  const submit = useCallback((raw) => {
    const text = raw.replace(/\s+$/, "");
    if (!text.trim()) { if (paused) { setPaused(false); } return; }
    histRef.current.push(text); histIdx.current = -1;
    setInput(""); setCursor(0);
    const t = text.trim().toLowerCase();
    if (t === "quit" || t === "exit") return quit();
    if (text.trim().startsWith("/")) return command(text.trim());
    setPaused(false);
    if (busy) setQueue((q) => [...q, text]); else runTurn(text);
  }, [busy, paused, command, runTurn]);

  const choose = useCallback(async (p, item, del) => {
    if (del && p.kind === "history") { deleteChat(item.value); const items = p.items.filter((x) => x.value !== item.value); setPicker(items.length ? { ...p, items, index: Math.min(p.index, items.length - 1) } : null); return; }
    setPicker(null);
    try {
      if (p.kind === "model") {
        setCompareSpec(null); // picking ONE brain means: talk to that brain, compare off
        setNotice("loading " + item.value + "…"); await engine.setModel(item.value);
        setNotice("brain: " + engine.modelName + " (compare off)");
      }
      if (p.kind === "system") { await engine.setSystem(item.value); setNotice("system preset set"); }
      if (p.kind === "history") {
        await engine.resume(item.value); setItems([]);
        add(h(Text, { color: "gray" }, `Resumed ${engine.chat.id} — ${engine.chat.title}`));
        for (const m of engine.chat.messages) {
          if (m.role === "user") { add((w) => userBlock(m.text, m.attachedFiles, w)); add(h(Box, { height: 1 })); }
          else if (m.role === "assistant") { add(modelHeader(m.model || engine.modelName)); addMd(m.text); }
          else if (m.role === "compare") for (const r of m.results) { add(modelHeader(r.model)); addMd(r.error ? "**ERROR** " + r.error : r.text); }
        }
      }
    } catch (e) { setNotice("Error: " + (e?.message || e)); }
  }, [width]);

  usePaste((text) => {
    if (picker) return;
    const t = normalizePastedPaths(text.replace(/\r\n?/g, "\n"));
    setInput((s) => s.slice(0, cursor) + t + s.slice(cursor)); setCursor((c) => c + t.length);
  });

  useInput((ch, key) => {
    if (key.eventType === "release") return;
    if (process.env.TUI_KEYLOG) fsKeylog.appendFileSync(process.env.TUI_KEYLOG, JSON.stringify({ ch, picker: picker?.kind, idx: picker?.index, checked: picker?.checked }) + "\n");
    if (picker) {
      if (key.escape) return setPicker(null);
      if (key.upArrow) return setPicker({ ...picker, index: Math.max(0, picker.index - 1) });
      if (key.downArrow) return setPicker({ ...picker, index: Math.min(picker.items.length - 1, picker.index + 1) });
      if (picker.kind === "system" && (key.return || ch === "e")) {
        const it = picker.items[picker.index];
        if (it.value === "__custom__" || ch === "e") {
          const t = "/system " + (it.value === "__custom__" ? "" : it.value);
          setPicker(null); setInput(t); setCursor(t.length);
          setNotice("edit the prompt, Enter applies it · Shift+Enter newline · /system save <name> afterwards to keep it");
          return;
        }
      }
      if (picker.kind === "compare") {
        if (ch === " ") { const v = picker.items[picker.index].value; const c = picker.checked.includes(v) ? picker.checked.filter((x) => x !== v) : [...picker.checked, v]; return setPicker({ ...picker, checked: c }); }
        if (key.return) {
          const targets = picker.checked.length ? picker.checked : [picker.items[picker.index].value];
          setPicker(null); setCompareSpec({ mode: "simultaneous", targets });
          setNotice(`compare: ${targets.join("  ⇆  ")} — your next question goes to ${targets.length > 1 ? "these side by side" : "this one"} · /compare off to stop`);
          return;
        }
        return;
      }
      if (key.return) return choose(picker, picker.items[picker.index]);
      if (ch === "d" || key.delete) return choose(picker, picker.items[picker.index], true);
      return;
    }
    if (key.ctrl && ch === "c") { if (busy) { abortRef.current?.abort(); return; } return quit(); }
    if (key.escape) {
      if (busy) { abortRef.current?.abort(); return; }
      if (input) { setInput(""); setCursor(0); return; }
      if (queue.length) { setQueue([]); setPaused(false); setNotice("queue cleared"); }
      return;
    }
    if (menu.length) {
      if (key.upArrow) return setMenuIdx((i) => (i - 1 + menu.length) % menu.length);
      if (key.downArrow) return setMenuIdx((i) => (i + 1) % menu.length);
      const pick = menu[Math.min(menuIdx, menu.length - 1)].cmd;
      if (key.tab) { setInput(pick + " "); setCursor(pick.length + 1); setMenuIdx(0); return; }
      if (key.return && !key.shift && input !== pick) {
        const needsArg = ["/temp", "/compare"].includes(pick);
        setMenuIdx(0);
        if (needsArg) { setInput(pick + " "); setCursor(pick.length + 1); return; }
        return submit(pick);
      }
    }
    if ((key.return && key.shift) || (key.ctrl && ch === "j") || ch === "\n") {
      setInput((s) => s.slice(0, cursor) + "\n" + s.slice(cursor)); setCursor((c) => c + 1); return;
    }
    if (key.return) return submit(input);
    if (ch && /\r/.test(ch) && !key.ctrl) { // typed text + Enter arriving in one chunk
      const [head] = ch.split("\r"); const full = input.slice(0, cursor) + head + input.slice(cursor);
      setInput(full); setCursor(cursor + head.length); return submit(full);
    }
    if (key.tab) {
      const n = completeSlash(input) ?? completeAtPath(input);
      if (n != null) { setInput(n); setCursor(n.length); }
      return;
    }
    if (key.leftArrow) return setCursor((c) => Math.max(0, c - 1));
    if (key.rightArrow) return setCursor((c) => Math.min(input.length, c + 1));
    if (key.home || (key.ctrl && ch === "a")) return setCursor(0);
    if (key.end || (key.ctrl && ch === "e")) return setCursor(input.length);
    if (key.ctrl && ch === "u") { setInput(input.slice(cursor)); setCursor(0); return; }
    if (key.upArrow || key.downArrow) {
      const hs = histRef.current; if (!hs.length) return;
      let i = histIdx.current === -1 ? hs.length : histIdx.current;
      i = key.upArrow ? Math.max(0, i - 1) : i + 1;
      if (i >= hs.length) { histIdx.current = -1; setInput(""); setCursor(0); return; }
      histIdx.current = i; setInput(hs[i]); setCursor(hs[i].length); return;
    }
    if (key.backspace) { if (cursor > 0) { setInput(input.slice(0, cursor - 1) + input.slice(cursor)); setCursor(cursor - 1); } return; }
    if (key.delete) { setInput(input.slice(0, cursor) + input.slice(cursor + 1)); return; }
    if (ch && !key.ctrl && !key.meta) { setInput(input.slice(0, cursor) + ch + input.slice(cursor)); setCursor(cursor + ch.length); }
  });

  // ---------- live region ----------
  const liveNodes = [];
  if (live?.compare && live.lanes.length > 3) {
    const running = live.lanes.filter((l) => !l.done);
    liveNodes.push(h(Text, { key: "cs", color: "gray" }, `compare · ${live.lanes.length - running.length}/${live.lanes.length} done — finished answers print above as they arrive`));
    // every lane name in full; "waiting…"/live text aligned after the longest (cut only when the window is too narrow)
    const nameW = Math.min(Math.max(...live.lanes.map((x) => x.name.length)), Math.max(20, width - 24));
    for (const [i, l] of running.slice(0, Math.max(1, rows - 10)).entries()) {
      const last = (l.text || "").replace(/\s+/g, " ").slice(-Math.max(10, width - nameW - 6));
      liveNodes.push(h(Text, { key: "cl" + i, wrap: "truncate" }, h(Text, { color: laneColor(l.name) }, SPIN[spin % 10] + " " + l.name.padEnd(nameW).slice(0, nameW)), h(Text, { color: "gray" }, " " + (l.text ? last : "waiting…"))));
    }
  } else if (live?.compare) {
    const n = Math.max(1, live.lanes.length);
    const cols = Math.min(n, Math.max(1, Math.floor(width / 28)));
    const colWidth = Math.floor(width / cols);
    const budget = Math.max(3, rows - 5 - 6); // stay strictly below viewport height
    const shown = live.lanes.slice(0, cols * Math.max(1, Math.floor(budget / 4)));
    const perRow = cols, laneRows = Math.ceil(shown.length / perRow);
    const laneH = Math.max(1, Math.floor(budget / laneRows) - 2);
    const grid = [];
    for (let r = 0; r < laneRows; r++) {
      grid.push(h(Box, { key: "r" + r }, ...shown.slice(r * perRow, (r + 1) * perRow).map((l, i) => {
        const cw = Math.max(16, colWidth - 4);
        const raw = l.text || (l.done ? (l.result?.error ? "**ERROR:** " + l.result.error : "") : "…");
        const body = renderTerminalMarkdown(raw, { width: cw, color: true }).split("\n");
        const above = body.length > laneH ? body.length - laneH : 0;
        const vis = body.slice(-laneH);
        return h(Box, { key: i, width: colWidth, flexDirection: "column", paddingRight: 1 },
          h(Text, { bold: true, color: l.result?.error ? "red" : laneColor(l.name), wrap: "truncate" }, (l.done ? "✓ " : SPIN[spin % 10] + " ") + l.name),
          above ? h(Text, { color: "gray", wrap: "truncate" }, `… (${above} lines above)`) : null,
          h(Text, { wrap: "truncate" }, vis.join("\n")));
      })));
    }
    if (live.lanes.length > shown.length) grid.push(h(Text, { key: "more", color: "gray" }, `+${live.lanes.length - shown.length} more lanes running · ${live.lanes.filter((l) => l.done).length}/${live.lanes.length} done`));
    liveNodes.push(...grid);
  } else if (live && live.text) {
    const lines = renderTerminalMarkdown(live.text, { width: width - 2, color: true }).split("\n");
    const cap = Math.max(3, rows - 8);
    liveNodes.push(h(Text, { key: "lt" }, lines.slice(-cap).join("\n")));
  }
  const elapsed = busy ? ((Date.now() - status.t0) / 1000).toFixed(1) : "0";
  const thinking = busy && status.tokens === 0;

  const before = input.slice(0, cursor), at = input[cursor] || " ", after = input.slice(cursor + 1);
  return h(Box, { flexDirection: "column" },
    h(Static, { key: "static" + epoch, items }, (it) => h(Box, { key: it.key, flexDirection: "column" }, typeof it.node === "function" ? it.node(width) : it.node)),
    ...liveNodes,
    thinking ? h(Text, { color: "yellow" }, `${SPIN[spin % 10]} Thinking... (${elapsed}s)`) : null,
    // every queued message in full, numbered, wrapped — never cut off
    queue.length ? h(Box, { flexDirection: "column" },
      h(Text, { color: "magenta", bold: true }, `Queued (${queue.length})${paused ? " — paused, Enter resumes" : ""}:`),
      ...queue.map((q, i) => h(Box, { key: "q" + i },
        h(Text, { color: "magenta" }, ` ${i + 1}. `),
        h(Box, { flexShrink: 1 }, h(Text, { color: "magenta", wrap: "wrap" }, q))))) : null,
    picker ? h(Box, { flexDirection: "column", borderStyle: "round", borderColor: "yellow", paddingX: 1 },
      h(Text, { bold: true }, picker.title + "  (↑/↓ Enter · Esc)"),
      ...picker.items.slice(Math.max(0, picker.index - 8), Math.max(0, picker.index - 8) + 16).map((it) =>
        h(Text, { key: it.label + it.value, color: it === picker.items[picker.index] ? "cyan" : undefined, wrap: "truncate" }, (it === picker.items[picker.index] ? "❯ " : "  ") + (picker.kind === "compare" ? (picker.checked.includes(it.value) ? "☑ " : "☐ ") : "") + it.label)),
      picker.kind === "compare" ? h(Text, { color: "gray" }, `picked: ${picker.checked.join(" · ") || "(none — Enter takes the highlighted one)"}`) : null,
      picker.items[picker.index]?.full ? h(Box, { marginTop: 1, borderStyle: "single", borderTop: true, borderBottom: false, borderLeft: false, borderRight: false, borderColor: "gray" },
        h(Text, { color: "gray" }, wrap(picker.items[picker.index].full, width - 6))) : null) : null,
    menu.length ? h(Box, { flexDirection: "column", borderStyle: "round", borderColor: "cyan", paddingX: 1 },
      ...menu.map((m, i) => h(Text, { key: m.cmd, wrap: "truncate", color: i === Math.min(menuIdx, menu.length - 1) ? "cyan" : undefined },
        (i === Math.min(menuIdx, menu.length - 1) ? "❯ " : "  ") + m.cmd.padEnd(10), h(Text, { color: "gray" }, m.help))),
      h(Text, { color: "gray" }, "↑/↓ choose · Tab complete · Enter run")) : null,
    notice ? h(Text, { color: "gray", wrap: "truncate" }, notice) : null,
    h(Box, { borderStyle: "round", borderColor: busy ? "gray" : "green", paddingX: 1 },
      h(Text, null, h(Text, { color: "green" }, "› "), before, h(Text, { inverse: true }, at === "\n" ? " \n" : at), after)),
    h(Text, { color: "gray", wrap: "truncate" },
      `${compareSpec ? `${compareSpec.combine ? "⚖⊕ COMPCOMB" : "⚖ COMPARE " + compareSpec.mode} → ${compareSpec.targets.length ? compareSpec.targets.join(" ") : "every #tag"} (/compare off)` : engine.modelName} · ${status.tokens} tok · ${busy ? (status.tps || 0).toFixed(1) : "0.0"} tok/s · ${engine.used}/${engine.contextSize} ctx · temp ${engine.temperature}${queue.length ? ` · queued ${queue.length}` : ""} · ${busy ? "Esc stop · Enter queue" : "/help"}`),
  );
}

/** Static scrollback for a chat, as DATA (render functions of width) so a resize re-prints it correctly. */
export function initialItemsFor(engine) {
    const initialItems = [{ key: "hdr", node: h(Text, { color: "gray" }, `convey chat · ${engine.modelName} · ${engine.backend} · session ${engine.chat.id} · /help`) }];
    for (const m of engine.chat.messages) {
      const k = () => "i" + initialItems.length;
      const md = (t) => (w) => h(Text, null, renderTerminalMarkdown(t, { width: w - 2, color: true }));
      if (m.role === "user") { initialItems.push({ key: k(), node: (w) => userBlock(m.text, m.attachedFiles, w) }); initialItems.push({ key: k(), node: h(Box, { height: 1 }) }); }
      else if (m.role === "assistant") { initialItems.push({ key: k(), node: modelHeader(m.model || engine.modelName) }); initialItems.push({ key: k(), node: md(m.text) }); }
      else if (m.role === "compare") for (const r of m.results) { initialItems.push({ key: k(), node: modelHeader(r.model) }); initialItems.push({ key: k(), node: md(r.error ? "**ERROR** " + r.error : r.text) }); }
    }
    return initialItems;
}

/** Mount the TUI. `io` = {stdin, stdout} lets tests drive it with mock streams. */
export function startTui(engine, io = {}, { compare = false } = {}) {
  assertController(engine);
  const initialCompare = compare && engine.compareDefaults ? { mode: "simultaneous", targets: engine.compareDefaults() } : null;
  const copySelect = io.stdout ? null : { out: process.stdout }; // real terminal only (tests pass a mock stdout)
  let restart = false;
  const inst = render(h(App, { engine, initialItems: initialItemsFor(engine), onExit: () => {}, initialCompare, copySelect, onRestart: () => { restart = true; } }), { exitOnCtrlC: false, patchConsole: false, ...io });
  return inst.waitUntilExit().then(() => ({ restart }));
}

export { App };
