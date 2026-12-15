// Ink TUI — React.createElement, pure ESM, zero JSX build step.
import { fileReport, watchReplies } from "./report.mjs";
import { startCopyOnSelect } from "./copy-select.mjs";
import React from "react";
import fsKeylog from "node:fs";
import { render, Box, Text, Static, useInput, usePaste, useApp, useWindowSize, useStdout, useStdin } from "ink";
import { lexBlocks, renderTokens, renderTerminalMarkdown, wrap } from "./terminal-markdown.mjs";
import { listChats, deleteChat, chatExists, latestChatId } from "./chat-store.mjs";
import {
  slashMatches,
  atMatches,
  applyAtCandidate,
  loadPresets,
  savePreset,
  deletePreset,
  copyToClipboard,
  lastCodeBlock,
  exportChat,
  normalizePastedPaths,
  completeAtPath,
  completeSlash,
  expandFileRefs,
} from "./qol.mjs";

const h = React.createElement;
const { useState, useRef, useEffect, useCallback } = React;

export const CONTROLLER_METHODS = ["send", "compare", "combine", "brains", "setModel", "setSystem", "reset", "resume", "promptHistory"];
export function assertController(c) {
  const missing = CONTROLLER_METHODS.filter((m) => typeof c?.[m] !== "function");
  if (missing.length) throw new Error("controller is missing: " + missing.join(", "));
  return c;
}

const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

// High-contrast 12-colour lane palette aligned to xterm-256 cube coordinates so every vertical
// ruler and model header renders as an unmistakably different colour in both TrueColor and 256-colour
// terminals (e.g. macOS Terminal.app), never collapsing adjacent lanes into the same cyan shade.
export const LANE_PALETTE = [
  "#00d7ff", // 0: electric cyan
  "#ffaf00", // 1: warm amber / gold
  "#ff5fff", // 2: vivid magenta / pink
  "#af87ff", // 3: royal violet / purple
  "#ff875f", // 4: coral / tangerine
  "#d7ff00", // 5: lime / chartreuse
  "#5f87ff", // 6: dodger blue
  "#ff5f87", // 7: hot rose
  "#00ffaf", // 8: mint / aquamarine
  "#ffd787", // 9: champagne / peach
  "#d787ff", // 10: orchid
  "#87d7ff", // 11: sky blue
];
export const gradient = (i) => LANE_PALETTE[((i % LANE_PALETTE.length) + LANE_PALETTE.length) % LANE_PALETTE.length];
const tagOf = (name = "") => {
  const s = String(name).trim();
  if (/^⊕\s*combined/i.test(s)) return "__combined__";
  const m = /\((#?[^()]+)\)\s*$/.exec(s);
  if (m) return m[1].trim().toLowerCase();
  return s.replace(/\s+→.*$/, "").toLowerCase();
};
let ORDER = [], SEEN = [];
export function setLaneOrder(names) { ORDER = names.map(tagOf); }
export function laneColor(name = "") {
  const tag = tagOf(name);
  if (tag === "__combined__") return "#ffd700";
  const i = ORDER.indexOf(tag);
  if (i >= 0) return gradient(i);
  if (!SEEN.includes(tag)) SEEN.push(tag);
  return gradient(SEEN.indexOf(tag));
}

const HELP = `**Commands**
- \`/model\` — switch active brain (\`mlx\`, \`mlx:<repo>\`, \`apple-fm\`, \`apple-fm-pcc\`, \`#tags\`, local \`.gguf\`)
- \`/remote <url|model>\` — connect directly to any OpenAI-compatible server
- \`/compare [auto|sim|seq|off] [targets…]\` — Space/Enter picker or explicit side-by-side compare
- \`/compcomb [targets…|off]\` — compare AND automatically synthesize one combined answer
- \`/combine [brain]\` — merge the last \`/compare\` answers into one synthesized answer
- \`/history\` — pick & resume a saved chat (\`↑/↓\`, \`Enter\`, \`d/Del\` delete, \`Esc\`)
- \`/system [prompt | save <name> | delete <name>]\` — persona presets & custom prompt editor (\`e\` edit)
- \`/temp <0..2>\` · \`/copy [code]\` · \`/print\` · \`/export\` · \`/fix <issue>\` · \`/restart\` · \`/clear\` · \`/help\` · \`/exit\`

**Keys** — \`Enter\` send (queues while generating) · \`Shift+Enter\` / \`Ctrl+J\` newline · \`↑/↓\` cross-session history · \`Tab\` complete \`/cmd\` or \`@file\` · \`Esc\`/\`Ctrl+C\` stop`;

function fencesBalanced(s) {
  const ticks = (s.match(/```/g) || []).length;
  if (ticks % 2 !== 0) return false;
  const openBr = (s.match(/\\\[/g) || []).length;
  const closeBr = (s.match(/\\\]/g) || []).length;
  if (openBr !== closeBr) return false;
  const dblDollar = (s.match(/\$\$/g) || []).length;
  return dblDollar % 2 === 0;
}

function userBlock(text, files, width) {
  return h(
    Box,
    { flexDirection: "column", borderStyle: "single", borderLeft: true, borderRight: false, borderTop: false, borderBottom: false, borderColor: "greenBright", paddingLeft: 1 },
    h(Text, { bold: true, color: "greenBright" }, "You" + (files?.length ? "  " + files.map((f) => `[ @${f} ]`).join(" ") : "")),
    h(Text, null, wrap(text, Math.max(16, width - 4))),
  );
}

function assistantBlock(name, mdText, statsStr, width, errText = null) {
  return h(
    Box,
    {
      flexDirection: "column",
      borderStyle: "single",
      borderLeft: true,
      borderRight: false,
      borderTop: false,
      borderBottom: false,
      borderColor: errText ? "red" : laneColor(name),
      paddingLeft: 1,
      marginBottom: 1,
    },
    modelHeader(name),
    h(
      Text,
      { color: errText ? "red" : undefined },
      errText ? "ERROR: " + errText : renderTerminalMarkdown(mdText, { width: Math.max(20, width - 4), color: true }),
    ),
    statsStr ? h(Text, { color: "gray" }, statsStr) : null,
  );
}

export function compareBlock(results, width) {
  const list = results || [];
  if (!list.length) return null;
  const gap = 1;
  const maxCols = Math.min(list.length, Math.max(1, Math.floor((width + gap) / (28 + gap))));
  const rowCount = Math.ceil(list.length / maxCols);
  const perRow = Math.ceil(list.length / rowCount);
  const colWidth = Math.max(20, Math.floor((width - gap * (perRow - 1)) / perRow));
  const textW = Math.max(16, colWidth - 3);
  const rows = [];
  for (let r = 0; r < list.length; r += perRow) {
    const slice = list.slice(r, r + perRow);
    rows.push(
      h(
        Box,
        { key: "cr" + r, flexDirection: "row", gap, marginBottom: 1 },
        ...slice.map((res, i) => {
          const stats = (res.tokens !== undefined || res.elapsedSec !== undefined)
            ? `${res.route ? "→ " + res.route + " · " : ""}${res.tokens ?? 0} tok · ${res.tokPerSec ?? 0} tok/s · ${res.elapsedSec ?? 0}s${res.stopped ? " · stopped" : ""}`
            : null;
          return h(
            Box,
            {
              key: "cc" + i,
              width: colWidth,
              flexDirection: "column",
              borderStyle: "single",
              borderLeft: true,
              borderRight: false,
              borderTop: false,
              borderBottom: false,
              borderColor: res.error ? "red" : laneColor(res.model),
              paddingLeft: 1,
            },
            h(Text, { bold: true, color: res.error ? "red" : laneColor(res.model), wrap: "truncate" }, res.model),
            h(
              Text,
              { color: res.error ? "red" : undefined },
              res.error ? wrap("ERROR: " + res.error, textW) : renderTerminalMarkdown(res.text || "(empty)", { width: textW, color: true }),
            ),
            stats ? h(Text, { color: "gray", wrap: "truncate" }, stats) : null,
          );
        }),
      ),
    );
  }
  return h(Box, { flexDirection: "column" }, ...rows);
}

function modelHeader(name, extra = "") {
  return h(
    Text,
    { bold: true, color: laneColor(name), wrap: "truncate" },
    name + (extra ? "  " : ""),
    h(Text, { color: "gray", bold: false }, extra),
  );
}

function App({ engine, initialItems, onExit, initialCompare = null, copySelect = null, onRestart = () => {} }) {
  const { exit } = useApp();
  const { columns = 80, rows = 24 } = useWindowSize();
  const width = Math.max(30, columns);
  const [items, setItems] = useState(initialItems);
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState(null);
  const [queue, setQueue] = useState([]);
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState({ tokens: 0, tps: 0, t0: 0 });
  const [spin, setSpin] = useState(0);
  const [picker, setPicker] = useState(null);
  const [compareSpec, setCompareSpec] = useState(initialCompare);
  const [notice, setNotice] = useState("");
  const [recentChats, setRecentChats] = useState(() =>
    engine.chat?.messages?.length ? [] : listChats().filter((c) => c.count > 0 && c.id !== engine.chat?.id).slice(0, 5),
  );
  const [recentOpen, setRecentOpen] = useState(() => !engine.chat?.messages?.length);
  const [recentIdx, setRecentIdx] = useState(-1);

  const reportIds = useRef(new Set());
  const [restartPending, setRestartPending] = useState(false);
  const keyN = useRef(0);
  const add = useCallback((node) => setItems((xs) => [...xs, { key: "k" + keyN.current++, node }]), []);
  const addMd = useCallback((md) => add((w) => h(Text, null, renderTerminalMarkdown(md, { width: Math.max(20, w - 2), color: true }))), [add]);
  const addTokens = useCallback((toks) => add((w) => h(Text, null, renderTokens(toks, { width: Math.max(20, w - 2), color: true }))), [add]);

  useEffect(() => watchReplies(reportIds.current, (r) => {
    add(h(Text, { color: "green", bold: true }, `🛠 fixed: ${r.summary}${r.restart ? "  — restarting on the new code…" : ""}`));
    if (r.restart) setRestartPending(true);
  }), [add]);

  useEffect(() => {
    if (!copySelect) return;
    return startCopyOnSelect({
      title: `mac2 chat · ${engine.chat.id}`,
      out: copySelect.out,
      copy: copyToClipboard,
      onCopy: (t) => setNotice(`copied selection ✓ (${t.length} chars)`),
      onError: setNotice,
    });
  }, []);

  const [menuIdx, setMenuIdx] = useState(0);
  const slashMenu = picker ? [] : slashMatches(input);
  const fileMenu = picker || slashMenu.length ? [] : atMatches(input);
  const histRef = useRef(null);
  if (histRef.current === null) histRef.current = engine.promptHistory();
  const histIdx = useRef(-1);
  const abortRef = useRef(null);
  const lastReply = useRef("");

  const { stdout } = useStdout();
  const { stdin } = useStdin();
  const [epoch, setEpoch] = useState(0);
  const firstSize = useRef(true);
  useEffect(() => {
    if (firstSize.current) { firstSize.current = false; return; }
    const t = setTimeout(() => {
      stdout.write("\x1b[2J\x1b[3J\x1b[H");
      setEpoch((e) => e + 1);
    }, 120);
    return () => clearTimeout(t);
  }, [columns, rows]);

  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setSpin((s) => s + 1), 100);
    return () => clearInterval(t);
  }, [busy]);

  const quit = useCallback(async () => {
    abortRef.current?.abort();
    try { stdout.write("\x1b[?1000l\x1b[?1006l"); } catch {}
    exit();
    onExit?.();
  }, [exit, onExit, stdout]);

  const combineStep = async (brain, ctl) => {
    let acc = "";
    setLive({ modelName: "⊕ combining…", text: "" });
    const r = await engine.combine(brain, {
      signal: ctl.signal,
      onToken: (t) => {
        acc += t;
        setStatus((x) => ({ ...x, tokens: x.tokens + 1 }));
        setLive({ modelName: "⊕ combining…", text: acc });
      },
    });
    add((w) => assistantBlock("⊕ combined by " + r.model, r.text, `${r.from.length} answers · ${r.stats.elapsedSec}s`, w));
    lastReply.current = r.text;
  };

  const runTurn = useCallback(async (text) => {
    const ctl = new AbortController();
    abortRef.current = ctl;
    setBusy(true);
    setStatus({ tokens: 0, tps: 0, t0: Date.now() });
    setNotice("");
    const previewFiles = expandFileRefs(text).attachedFiles;

    try {
      if (compareSpec) {
        // Commit user prompt & @file badges BEFORE generation starts (§3.5)
        add((w) => userBlock(text + " [compare]", previewFiles, w));
        add(h(Box, { height: 1 }));
        const lanes = [];
        const turnStart = Date.now();
        setLive({ compare: true, lanes, startedAt: turnStart });

        const { results, attachedFiles = [], skippedFiles = [] } = await engine.compare(compareSpec.targets, text, {
          mode: compareSpec.mode,
          signal: ctl.signal,
          onLanes: (names) => {
            setLaneOrder(names);
            names.forEach((n) => lanes.push({ name: n, text: "", done: false, startedAt: Date.now() }));
            setLive({ compare: true, lanes: [...lanes], startedAt: turnStart });
          },
          onEvent: (ev) => {
            const l = lanes[ev.lane];
            if (!l) return;
            if (ev.token) {
              l.text += ev.token;
              setStatus((s) => ({ ...s, tokens: s.tokens + 1, tps: (s.tokens + 1) / Math.max(0.05, (Date.now() - s.t0) / 1000) }));
            }
            if (ev.done) {
              l.done = true;
              l.result = ev.result;
              if (lanes.length > 6) {
                const r = ev.result;
                add((w) => assistantBlock(
                  r.model,
                  r.text,
                  `${r.route ? "→ " + r.route + " · " : ""}${r.tokens} tok · ${r.tokPerSec} tok/s · ${r.elapsedSec}s${r.stopped ? " · stopped" : ""}`,
                  w,
                  r.error,
                ));
                l.committed = true;
              }
            }
            setLive({ compare: true, lanes: [...lanes], startedAt: turnStart });
          },
        });

        const extraAttached = attachedFiles.filter((f) => !previewFiles.includes(f));
        if (extraAttached.length) {
          add(h(Text, { color: "green" }, "Attached: " + extraAttached.map((f) => `[ @${f} ]`).join(" ")));
        }
        const pendingResults = results.filter((_, ri) => !lanes[ri]?.committed);
        if (pendingResults.length) {
          add((w) => compareBlock(pendingResults, w));
        }
        lastReply.current = results.map((r) => `## ${r.model}\n\n${r.text}`).join("\n\n");
        const warns = skippedFiles.map((s) => `⚠ ${s.reason}: ${s.path || s.ref}`);
        if (attachedFiles.length) warns.unshift("attached: " + attachedFiles.map((f) => `[ @${f} ]`).join(" "));
        if (warns.length) setNotice(warns.join("  "));
        if (compareSpec.combine && !ctl.signal.aborted) {
          if (results.some((r) => !r.error && r.text?.trim())) await combineStep(null, ctl);
          else add(h(Text, { color: "red" }, "⊕ nothing to combine: every brain failed"));
        }
      } else {
        add((w) => userBlock(text, previewFiles, w));
        add(h(Box, { height: 1 }));
        let acc = "";
        const activeName = engine.modelName;
        setLive({ modelName: activeName, text: "" });
        const r = await engine.send(text, {
          signal: ctl.signal,
          onToken: (t) => {
            acc += t;
            setStatus((s) => ({ ...s, tokens: s.tokens + 1, tps: (s.tokens + 1) / Math.max(0.05, (Date.now() - s.t0) / 1000) }));
            setLive({ modelName: engine.modelName, text: acc });
          },
        });
        const finalSource = acc || r.text || "";
        const statsLine = `${r.stats.route ? "→ " + r.stats.route + " · " : ""}${r.stats.tokens} tok · ${r.stats.tokPerSec} tok/s · ${r.stats.elapsedSec}s${r.stats.stopped ? " · stopped" : ""}`;
        add((w) => assistantBlock(engine.modelName, finalSource, statsLine, w));
        lastReply.current = r.text;
        if (r.fellBackFrom) {
          add(h(Text, { color: "yellow" }, `⚠ ${r.fellBackFrom} is unavailable (${r.fallbackReason}) — answered by ${engine.modelName}; it stays your brain until /model`));
        }
        const warn = [...(r.skippedFiles || []).map((s) => `⚠ ${s.reason}: ${s.path || s.ref}`), r.trimmed ? "⚠ attached files trimmed to fit context" : ""].filter(Boolean);
        if (r.attachedFiles?.length) warn.unshift("attached: " + r.attachedFiles.map((f) => `[ @${f} ]`).join(" "));
        setNotice(warn.join("  "));
      }
    } catch (e) {
      add(h(Text, { color: "red" }, "Error: " + (e?.message || e)));
    } finally {
      setLive(null);
      setBusy(false);
      abortRef.current = null;
      if (ctl.signal.aborted) setPaused(true);
    }
  }, [compareSpec, add, addMd, addTokens]);

  useEffect(() => {
    if (restartPending && !busy) {
      const t = setTimeout(() => { onRestart(compareSpec); quit(); }, 1200);
      return () => clearTimeout(t);
    }
  }, [restartPending, busy, onRestart, quit, compareSpec]);

  useEffect(() => {
    if (!busy && !paused && !picker && queue.length) {
      const [next, ...rest] = queue;
      setQueue(rest);
      runTurn(next);
    }
  }, [busy, paused, queue, picker, runTurn]);

  const choose = useCallback(async (p, item, del) => {
    if (del && p.kind === "history") {
      deleteChat(item.value);
      const nextItems = p.items.filter((x) => x.value !== item.value);
      setPicker(nextItems.length ? { ...p, items: nextItems, index: Math.min(p.index, nextItems.length - 1) } : null);
      return;
    }
    setPicker(null);
    try {
      if (p.kind === "model") {
        setCompareSpec(null);
        setNotice("loading " + item.value + "…");
        await engine.setModel(item.value);
        setNotice("brain: " + engine.modelName + " (compare off)");
      }
      if (p.kind === "system") {
        await engine.setSystem(item.value);
        setNotice("system preset set");
      }
      if (p.kind === "history") {
        await engine.resume(item.value);
        setRecentOpen(false);
        setItems([]);
        setEpoch((e) => e + 1);
        add(h(Text, { color: "gray" }, `Resumed ${engine.chat.id} — ${engine.chat.title}`));
        for (const m of engine.chat.messages) {
          if (m.role === "user") { add((w) => userBlock(m.text, m.attachedFiles, w)); add(h(Box, { height: 1 })); }
          else if (m.role === "assistant") { add((w) => assistantBlock(m.model || engine.modelName, m.text, null, w)); }
          else if (m.role === "compare") {
            add((w) => compareBlock(m.results, w));
          }
        }
      }
    } catch (e) {
      setNotice("Error: " + (e?.message || e));
    }
  }, [add, addMd]);

  const command = useCallback(async (line) => {
    const [cmd, ...rest] = line.trim().split(/\s+/);
    const arg = line.trim().slice(cmd.length).trim();
    const c = cmd.toLowerCase();
    try {
      if (c === "/help") addMd(HELP);
      else if (c === "/exit" || c === "/quit") await quit();
      else if (c === "/restart" || c === "/reload") {
        add(h(Text, { color: "cyan" }, `↻ restarting session ${engine.chat.id}…`));
        onRestart(compareSpec);
        await quit();
      } else if (c === "/remote") {
        if (!arg) { setNotice("usage: /remote <http(s)://host/v1|model>"); return; }
        setCompareSpec(null);
        await engine.setModel(arg);
        setNotice(`connected remote brain: ${engine.modelName} (compare off)`);
      } else if (c === "/combine") {
        const ctl = new AbortController();
        abortRef.current = ctl;
        setBusy(true);
        setStatus({ tokens: 0, tps: 0, t0: Date.now() });
        try { await combineStep(arg || null, ctl); } finally { setLive(null); setBusy(false); abortRef.current = null; }
      } else if (c === "/fix" || c === "/report") {
        if (!arg) { setNotice("usage: /fix <what is wrong>"); return; }
        const id = fileReport({ text: arg, chatId: engine.chat.id, model: engine.modelName, messages: engine.chat.messages, screen: notice });
        reportIds.current.add(id);
        add(h(Text, { color: "yellow" }, `📨 reported (${id}): ${arg}\n   the chat restarts automatically when the fix lands; keep chatting meanwhile`));
      } else if (c === "/compcomb") {
        if (rest[0] === "off") { setCompareSpec(null); setNotice("compcomb off"); return; }
        const t = rest.length ? rest : (engine.compareDefaults?.() || []);
        setCompareSpec({ mode: "auto", targets: t, combine: true });
        setNotice(`compcomb: ${t.join("  ⇆  ")}  → ⊕ combined by ${engine.modelName}  (/compcomb off)`);
      } else if (c === "/clear") {
        await engine.reset();
        setItems([{ key: "hdr" + keyN.current++, node: h(Text, { color: "gray" }, `New session ${engine.chat.id}`) }]);
        setEpoch((e) => e + 1);
        setRecentChats(listChats().filter((x) => x.count > 0 && x.id !== engine.chat?.id).slice(0, 5));
        setRecentOpen(true);
        setRecentIdx(-1);
      } else if (c === "/temp") {
        const v = Number(rest[0]);
        if (v >= 0 && v <= 2) { engine.temperature = v; setNotice(`temperature = ${v}`); } else setNotice("usage: /temp <0..2>");
      } else if (c === "/copy") {
        const txt = rest[0] === "code" ? lastCodeBlock(lastReply.current) : lastReply.current;
        setNotice(!txt ? "nothing to copy" : copyToClipboard(txt) ? "copied ✓" : "clipboard tool not found");
      } else if (c === "/print" || c === "/export") {
        const p = exportChat(engine.chat);
        setNotice(`exported → ${p}`);
      } else if (c === "/system") {
        const m = arg.match(/^save\s+(.+)$/i), d = arg.match(/^delete\s+(.+)$/i);
        if (m) { const f = savePreset(m[1].trim(), engine.systemPrompt); setNotice(`saved preset "${m[1].trim()}" → ${f}`); }
        else if (d) setNotice(deletePreset(d[1].trim()) ? `deleted preset "${d[1].trim()}"` : `no saved preset "${d[1].trim()}" (built-ins can't be deleted)`);
        else if (arg) { await engine.setSystem(arg); setNotice("system prompt set — /system save <name> keeps it as a preset"); }
        else {
          setPicker({
            kind: "system",
            title: "System prompt  (↑/↓ · Enter use · e edit · Esc)",
            index: 0,
            items: [
              { label: "✎ Custom… write your own", value: "__custom__", full: "Opens the input with /system — type any prompt, Enter to apply." },
              { label: "● Current", value: engine.systemPrompt, full: engine.systemPrompt },
              ...Object.entries(loadPresets()).map(([k, v]) => ({ label: k, value: v, full: v })),
            ],
          });
        }
      } else if (c === "/model") {
        const ms = await engine.brains();
        const named = engine.laneNames ? await engine.laneNames(ms).catch(() => ms) : ms;
        const labels = ms.map((m, i) => (named[i] && named[i] !== m && !named[i].startsWith("#") ? named[i] : m));
        setPicker({ kind: "model", title: "Switch model", index: Math.max(0, ms.indexOf(engine.spec)), items: ms.map((m, i) => ({ label: labels[i], value: m })) });
      } else if (c === "/history" || c === "/resume") {
        if (c === "/resume" && arg && chatExists(arg)) {
          setRecentOpen(false);
          await choose({ kind: "history", items: [] }, { value: arg });
          return;
        }
        const cs = listChats();
        if (!cs.length) setNotice("no saved chats");
        else {
          setPicker({
            kind: "history",
            title: "Resume chat — double-click row or Enter  (d = delete)",
            index: 0,
            items: cs.map((x) => ({
              label: `${x.id}  ·  ${(x.updatedAt || "").replace("T", " ").slice(0, 16)}  ·  ${x.title}  (${x.count})`,
              value: x.id,
            })),
          });
        }
      } else if (c === "/compare") {
        let mode = "auto", targets = rest;
        if (rest[0] === "off") { setCompareSpec(null); setNotice("compare off"); return; }
        if (rest[0] === "default" && engine.compareDefaults) {
          const t = engine.compareDefaults();
          setCompareSpec({ mode: "auto", targets: t });
          setNotice(`compare: ${t.join("  ⇆  ")}`);
          return;
        }
        if (!rest.length) {
          const bs = await engine.brains();
          const named = engine.laneNames ? await engine.laneNames(bs) : bs;
          const pre = (engine.compareDefaults?.() || []).filter((d) => bs.includes(d));
          setPicker({ kind: "compare", title: "Compare — Space pick · Enter start · Esc", index: 0, checked: pre, items: bs.map((b, i) => ({ label: named[i], value: b })) });
          return;
        }
        if (["auto"].includes(rest[0])) { mode = "auto"; targets = rest.slice(1); }
        else if (["sim", "simultaneous"].includes(rest[0])) { mode = "simultaneous"; targets = rest.slice(1); }
        else if (["seq", "sequential"].includes(rest[0])) { mode = "sequential"; targets = rest.slice(1); }
        setCompareSpec({ mode, targets });
        setNotice(`compare ${mode}: ${targets.length ? targets.join(", ") : "default brains"} — next prompt goes to every lane`);
      } else setNotice(`unknown command ${cmd} — /help`);
    } catch (e) {
      setNotice("Error: " + (e?.message || e));
    }
  }, [quit, add, addMd, notice, choose, compareSpec, onRestart]);

  const submit = useCallback((raw) => {
    const text = raw.replace(/\s+$/, "");
    if (!text.trim()) { if (paused) setPaused(false); return; }
    histRef.current.push(text);
    histIdx.current = -1;
    setInput("");
    setCursor(0);
    setRecentOpen(false);
    const trimmed = text.trim();
    const t = trimmed.toLowerCase();
    if (t === "quit" || t === "exit") return quit();
    if (trimmed.startsWith("/")) return command(trimmed);
    if (chatExists(trimmed)) return choose({ kind: "history", items: [] }, { value: trimmed });
    setPaused(false);
    if (busy) setQueue((q) => [...q, text]);
    else runTurn(text);
  }, [busy, paused, command, runTurn, quit, choose]);

  usePaste((text) => {
    if (picker) return;
    const t = normalizePastedPaths(text.replace(/\r\n?/g, "\n"));
    setInput((s) => s.slice(0, cursor) + t + s.slice(cursor));
    setCursor((c) => c + t.length);
  });

  useInput((ch, key) => {
    if (key.eventType === "release") return;
    if (process.env.TUI_KEYLOG) {
      fsKeylog.appendFileSync(process.env.TUI_KEYLOG, JSON.stringify({ ch, picker: picker?.kind, idx: picker?.index, checked: picker?.checked }) + "\n");
    }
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
        if (ch === " ") {
          const v = picker.items[picker.index].value;
          const c = picker.checked.includes(v) ? picker.checked.filter((x) => x !== v) : [...picker.checked, v];
          return setPicker({ ...picker, checked: c });
        }
        if (key.return) {
          const targets = picker.checked.length ? picker.checked : [picker.items[picker.index].value];
          setPicker(null);
          setCompareSpec({ mode: "auto", targets });
          setNotice(`compare: ${targets.join("  ⇆  ")} — your next question goes to ${targets.length > 1 ? "these side by side" : "this one"} · /compare off to stop`);
          return;
        }
        return;
      }
      if (key.return) return choose(picker, picker.items[picker.index]);
      if (ch === "d" || key.delete) return choose(picker, picker.items[picker.index], true);
      return;
    }

    if (key.ctrl && ch === "c") {
      if (busy) { abortRef.current?.abort(); return; }
      return quit();
    }
    if (key.escape) {
      if (busy) { abortRef.current?.abort(); return; }
      if (input) { setInput(""); setCursor(0); return; }
      if (queue.length) { setQueue([]); setPaused(false); setNotice("queue cleared"); return; }
      if (recentOpen) { setRecentOpen(false); return; }
      return;
    }

    if (slashMenu.length) {
      if (key.upArrow) return setMenuIdx((i) => (i - 1 + slashMenu.length) % slashMenu.length);
      if (key.downArrow) return setMenuIdx((i) => (i + 1) % slashMenu.length);
      const pick = slashMenu[Math.min(menuIdx, slashMenu.length - 1)].cmd;
      if (key.tab) { setInput(pick + " "); setCursor(pick.length + 1); setMenuIdx(0); return; }
      if (key.return && !key.shift && input !== pick) {
        const needsArg = ["/temp", "/remote", "/fix"].includes(pick);
        setMenuIdx(0);
        if (needsArg) { setInput(pick + " "); setCursor(pick.length + 1); return; }
        return submit(pick);
      }
    }

    if (fileMenu.length) {
      if (key.upArrow) return setMenuIdx((i) => (i - 1 + fileMenu.length) % fileMenu.length);
      if (key.downArrow) return setMenuIdx((i) => (i + 1) % fileMenu.length);
      if (key.tab) {
        const cand = fileMenu[Math.min(menuIdx, fileMenu.length - 1)];
        const nextStr = applyAtCandidate(input, cand);
        setInput(nextStr);
        setCursor(nextStr.length);
        setMenuIdx(0);
        return;
      }
    }

    if ((key.return && key.shift) || (key.ctrl && ch === "j") || ch === "\n") {
      setInput((s) => s.slice(0, cursor) + "\n" + s.slice(cursor));
      setCursor((c) => c + 1);
      return;
    }
    if (key.return) return submit(input);
    if (ch && /\r/.test(ch) && !key.ctrl) {
      const [head] = ch.split("\r");
      const full = input.slice(0, cursor) + head + input.slice(cursor);
      setInput(full);
      setCursor(cursor + head.length);
      return submit(full);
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
      const hs = histRef.current;
      if (!hs.length) return;
      let i = histIdx.current === -1 ? hs.length : histIdx.current;
      i = key.upArrow ? Math.max(0, i - 1) : i + 1;
      if (i >= hs.length) { histIdx.current = -1; setInput(""); setCursor(0); return; }
      histIdx.current = i;
      setInput(hs[i]);
      setCursor(hs[i].length);
      return;
    }
    if (key.backspace) {
      if (cursor > 0) { setInput(input.slice(0, cursor - 1) + input.slice(cursor)); setCursor(cursor - 1); }
      return;
    }
    if (key.delete) {
      setInput(input.slice(0, cursor) + input.slice(cursor + 1));
      return;
    }
    if (ch && !key.ctrl && !key.meta) {
      setInput(input.slice(0, cursor) + ch + input.slice(cursor));
      setCursor(cursor + ch.length);
      setMenuIdx(0);
    }
  });

  const showRecent = recentOpen && recentChats.length > 0 && !picker && !slashMenu.length && !fileMenu.length && !input && !busy && items.length <= 1;
  const mouseActive = Boolean(picker || showRecent);
  const inputLines = (input.slice(0, cursor) + (input[cursor] || " ") + input.slice(cursor + 1)).split("\n").length;
  const cursorRowRef = useRef(0);
  const lastClickRef = useRef({ target: "", index: -1, at: 0 });
  const uiRef = useRef(null);
  uiRef.current = { picker, showRecent, recentChats, recentIdx, choose, width, rows, notice, inputLines, itemsCount: items.length };

  useEffect(() => {
    if (!mouseActive || !stdin || !stdout?.isTTY) return;
    cursorRowRef.current = 0;
    try { stdout.write("\x1b[?1000h\x1b[?1006h\x1b[6n"); } catch {}
    const onData = (chunk) => {
      const s = String(chunk);
      for (const m of s.matchAll(/\x1b\[(\d+);(\d+)R/g)) {
        cursorRowRef.current = Number(m[1]);
      }
      for (const m of s.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
        const btn = Number(m[1]), mouseRow = Number(m[3]), isPress = m[4] === "M";
        if (!isPress || (btn & 32)) continue;
        const u = uiRef.current;
        if (!u) continue;
        if (btn === 64 || btn === 65) {
          const delta = btn === 64 ? -1 : 1;
          if (u.picker) setPicker((p) => p ? { ...p, index: Math.max(0, Math.min(p.items.length - 1, p.index + delta)) } : p);
          else if (u.showRecent) setRecentIdx((idx) => Math.max(0, Math.min(u.recentChats.length - 1, (idx < 0 ? 0 : idx) + delta)));
          continue;
        }
        if (btn !== 0) continue;
        const composerLines = 2 + u.inputLines;
        const noticeLines = u.notice ? 1 : 0;
        if (u.picker) {
          const visStart = Math.max(0, u.picker.index - 8);
          const visItems = u.picker.items.slice(visStart, visStart + 16);
          const compareFooter = u.picker.kind === "compare" ? 1 : 0;
          const fullPreview = u.picker.items[u.picker.index]?.full
            ? 2 + wrap(u.picker.items[u.picker.index].full, u.width - 6).split("\n").length
            : 0;
          const boxLines = 3 + visItems.length + compareFooter + fullPreview;
          const statusRow = cursorRowRef.current > 0
            ? Math.max(1, cursorRowRef.current - 1)
            : Math.min(u.rows - 1, u.itemsCount + boxLines + noticeLines + composerLines + 1);
          const boxBottomRow = statusRow - composerLines - noticeLines - 1;
          const lastItemRow = boxBottomRow - 1 - compareFooter - fullPreview;
          const firstItemRow = lastItemRow - (visItems.length - 1);
          const rel = mouseRow - firstItemRow;
          if (rel < 0 || rel >= visItems.length) continue;
          const hitIdx = visStart + rel;
          const now = Date.now();
          const prev = lastClickRef.current;
          const isDouble = prev.target === u.picker.kind && prev.index === hitIdx && (now - prev.at) <= 500;
          lastClickRef.current = isDouble ? { target: "", index: -1, at: 0 } : { target: u.picker.kind, index: hitIdx, at: now };
          if (u.picker.kind === "compare") {
            if (isDouble) {
              const targets = u.picker.checked.length ? u.picker.checked : [u.picker.items[hitIdx].value];
              setPicker(null);
              setCompareSpec({ mode: "auto", targets });
              setNotice(`compare: ${targets.join("  ⇆  ")} — your next question goes to ${targets.length > 1 ? "these side by side" : "this one"} · /compare off to stop`);
            } else {
              const v = u.picker.items[hitIdx].value;
              const c = u.picker.checked.includes(v) ? u.picker.checked.filter((x) => x !== v) : [...u.picker.checked, v];
              setPicker({ ...u.picker, index: hitIdx, checked: c });
            }
          } else if (isDouble) {
            const it = u.picker.items[hitIdx];
            if (u.picker.kind === "system" && it.value === "__custom__") {
              setPicker(null); setInput("/system "); setCursor(8);
              setNotice("edit the prompt, Enter applies it · Shift+Enter newline · /system save <name> afterwards to keep it");
            } else {
              u.choose(u.picker, it);
            }
          } else {
            setPicker({ ...u.picker, index: hitIdx });
          }
        } else if (u.showRecent) {
          const boxLines = 3 + u.recentChats.length;
          const statusRow = cursorRowRef.current > 0
            ? Math.max(1, cursorRowRef.current - 1)
            : Math.min(u.rows - 1, u.itemsCount + boxLines + noticeLines + composerLines + 1);
          const boxBottomRow = statusRow - composerLines - noticeLines - 1;
          const lastItemRow = boxBottomRow - 1;
          const firstItemRow = lastItemRow - (u.recentChats.length - 1);
          const hitIdx = mouseRow - firstItemRow;
          if (hitIdx < 0 || hitIdx >= u.recentChats.length) continue;
          const now = Date.now();
          const prev = lastClickRef.current;
          const isDouble = prev.target === "recent" && prev.index === hitIdx && (now - prev.at) <= 500;
          lastClickRef.current = isDouble ? { target: "", index: -1, at: 0 } : { target: "recent", index: hitIdx, at: now };
          if (isDouble) {
            setRecentOpen(false);
            u.choose({ kind: "history", items: [] }, { value: u.recentChats[hitIdx].id });
          } else {
            setRecentIdx(hitIdx);
          }
        }
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
      try { stdout.write("\x1b[?1000l\x1b[?1006l"); } catch {}
    };
  }, [mouseActive, stdin, stdout]);

  useEffect(() => {
    if (!mouseActive || !stdout?.isTTY) return;
    const t = setTimeout(() => { try { stdout.write("\x1b[6n"); } catch {} }, 15);
    return () => clearTimeout(t);
  }, [mouseActive, picker?.kind, picker?.index, picker?.items.length, showRecent, recentChats.length, notice, rows, stdout]);

  // ---------- live region ----------
  const now = Date.now();
  const liveNodes = [];
  if (live?.compare && live.lanes.length > 6) {
    const running = live.lanes.filter((l) => !l.done);
    liveNodes.push(h(Text, { key: "cs", color: "gray" }, `compare · ${live.lanes.length - running.length}/${live.lanes.length} done — finished answers print above as they arrive`));
    const nameW = Math.min(Math.max(...live.lanes.map((x) => x.name.length)), Math.max(20, width - 24));
    for (const [i, l] of running.slice(0, Math.max(1, rows - 10)).entries()) {
      const waitSec = ((now - (l.startedAt || live.startedAt || now)) / 1000).toFixed(1);
      const last = (l.text || "").replace(/\s+/g, " ").slice(-Math.max(10, width - nameW - 6));
      liveNodes.push(
        h(
          Text,
          { key: "cl" + i, wrap: "truncate" },
          h(Text, { color: laneColor(l.name) }, SPIN[spin % 10] + " " + l.name.padEnd(nameW).slice(0, nameW)),
          h(Text, { color: "gray" }, " " + (l.text ? last : `waiting ${waitSec}s…`)),
        ),
      );
    }
  } else if (live?.compare) {
    const n = Math.max(1, live.lanes.length);
    const gap = 1;
    const maxCols = Math.min(n, Math.max(1, Math.floor((width + gap) / (28 + gap))));
    const totalRows = Math.ceil(n / maxCols);
    const perRow = Math.ceil(n / totalRows);
    const colWidth = Math.max(20, Math.floor((width - gap * (perRow - 1)) / perRow));
    const budget = Math.max(3, rows - 5 - 6);
    const shown = live.lanes.slice(0, perRow * Math.max(1, Math.floor(budget / 4)));
    const laneRows = Math.ceil(shown.length / perRow);
    const laneH = Math.max(1, Math.floor(budget / laneRows) - 2);
    const grid = [];
    for (let r = 0; r < laneRows; r++) {
      grid.push(
        h(
          Box,
          { key: "r" + r, flexDirection: "row", gap },
          ...shown.slice(r * perRow, (r + 1) * perRow).map((l, i) => {
            const cw = Math.max(16, colWidth - 3);
            const waitSec = ((now - (l.startedAt || live.startedAt || now)) / 1000).toFixed(1);
            const raw = l.text || (l.done ? (l.result?.error ? "**ERROR:** " + l.result.error : "") : `_waiting ${waitSec}s…_`);
            const body = renderTerminalMarkdown(raw, { width: cw, color: true }).split("\n");
            const above = body.length > laneH ? body.length - laneH : 0;
            const vis = body.slice(-laneH);
            return h(
              Box,
              {
                key: i,
                width: colWidth,
                flexDirection: "column",
                borderStyle: "single",
                borderLeft: true,
                borderRight: false,
                borderTop: false,
                borderBottom: false,
                borderColor: l.result?.error ? "red" : laneColor(l.name),
                paddingLeft: 1,
              },
              h(Text, { bold: true, color: l.result?.error ? "red" : laneColor(l.name), wrap: "truncate" }, (l.done ? "✓ " : SPIN[spin % 10] + " ") + l.name),
              above ? h(Text, { color: "gray", wrap: "truncate" }, `… (${above} lines above)`) : null,
              h(Text, { wrap: "truncate" }, vis.join("\n")),
            );
          }),
        ),
      );
    }
    if (live.lanes.length > shown.length) {
      grid.push(h(Text, { key: "more", color: "gray" }, `+${live.lanes.length - shown.length} more lanes running · ${live.lanes.filter((l) => l.done).length}/${live.lanes.length} done`));
    }
    liveNodes.push(...grid);
  } else if (live && (live.text || live.modelName)) {
    const rendered = live.text ? renderTerminalMarkdown(live.text, { width: Math.max(20, width - 4), color: true }) : "";
    const lines = rendered ? rendered.split("\n") : [];
    const cap = Math.max(3, rows - 9);
    liveNodes.push(
      h(
        Box,
        {
          key: "live-bot",
          flexDirection: "column",
          borderStyle: "single",
          borderLeft: true,
          borderRight: false,
          borderTop: false,
          borderBottom: false,
          borderColor: laneColor(live.modelName || engine.modelName),
          paddingLeft: 1,
        },
        modelHeader(live.modelName || engine.modelName),
        lines.length > cap ? h(Text, { color: "gray" }, `… (${lines.length - cap} lines above)`) : null,
        rendered ? h(Text, null, lines.slice(-cap).join("\n")) : null,
      ),
    );
  }

  const elapsed = busy ? ((Date.now() - status.t0) / 1000).toFixed(1) : "0";
  const thinking = busy && status.tokens === 0;
  const before = input.slice(0, cursor), at = input[cursor] || " ", after = input.slice(cursor + 1);

  return h(
    Box,
    { flexDirection: "column" },
    h(Static, { key: "static" + epoch, items }, (it) => h(Box, { key: it.key, flexDirection: "column" }, typeof it.node === "function" ? it.node(width) : it.node)),
    ...liveNodes,
    thinking ? h(Text, { color: "yellow" }, `${SPIN[spin % 10]} Thinking... (${elapsed}s)`) : null,
    queue.length
      ? h(
          Box,
          { flexDirection: "column" },
          h(Text, { color: "magenta", bold: true }, `Queued (${queue.length})${paused ? " — paused, Enter resumes" : ""}:`),
          ...queue.map((q, i) => h(Box, { key: "q" + i }, h(Text, { color: "magenta" }, ` ${i + 1}. `), h(Box, { flexShrink: 1 }, h(Text, { color: "magenta", wrap: "wrap" }, q)))),
        )
      : null,
    picker
      ? h(
          Box,
          { flexDirection: "column", borderStyle: "round", borderColor: "yellow", paddingX: 1 },
          h(Text, { bold: true, wrap: "truncate" }, picker.title + "  (↑/↓ · double-click / Enter · Esc)"),
          ...picker.items.slice(Math.max(0, picker.index - 8), Math.max(0, picker.index - 8) + 16).map((it) =>
            h(
              Text,
              { key: it.label + it.value, color: it === picker.items[picker.index] ? "cyan" : undefined, wrap: "truncate" },
              (it === picker.items[picker.index] ? "❯ " : "  ") + (picker.kind === "compare" ? (picker.checked.includes(it.value) ? "☑ " : "☐ ") : "") + it.label,
            )),
          picker.kind === "compare" ? h(Text, { color: "gray", wrap: "truncate" }, `picked: ${picker.checked.join(" · ") || "(none — Enter takes the highlighted one)"}`) : null,
          picker.items[picker.index]?.full
            ? h(Box, { marginTop: 1, borderStyle: "single", borderTop: true, borderBottom: false, borderLeft: false, borderRight: false, borderColor: "gray" }, h(Text, { color: "gray" }, wrap(picker.items[picker.index].full, width - 6)))
            : null,
        )
      : showRecent
        ? h(
            Box,
            { flexDirection: "column", borderStyle: "round", borderColor: "gray", paddingX: 1 },
            h(Text, { bold: true, color: "cyan", wrap: "truncate" }, "Recent chats  (double-click a row to resume · /history for all · or just start typing)"),
            ...recentChats.map((c, i) =>
              h(
                Text,
                { key: c.id, color: i === recentIdx ? "cyan" : undefined, wrap: "truncate" },
                (i === recentIdx ? "❯ " : "  "),
                h(Text, { color: i === recentIdx ? "cyan" : "yellow" }, c.id),
                h(Text, { color: "gray" }, `  ${(c.updatedAt || "").replace("T", " ").slice(0, 16)}  `),
                `${c.title}  (${c.count})`,
              )),
          )
        : null,
    slashMenu.length
      ? h(
          Box,
          { flexDirection: "column", borderStyle: "round", borderColor: "cyan", paddingX: 1 },
          ...slashMenu.map((m, i) =>
            h(
              Text,
              { key: m.cmd, wrap: "truncate", color: i === Math.min(menuIdx, slashMenu.length - 1) ? "cyan" : undefined },
              (i === Math.min(menuIdx, slashMenu.length - 1) ? "❯ " : "  ") + m.cmd.padEnd(11),
              h(Text, { color: "gray" }, m.help),
            )),
          h(Text, { color: "gray" }, "↑/↓ choose · Tab complete · Enter run"),
        )
      : null,
    fileMenu.length
      ? h(
          Box,
          { flexDirection: "column", borderStyle: "round", borderColor: "cyan", paddingX: 1 },
          ...fileMenu.map((f, i) =>
            h(
              Text,
              { key: f.rel, wrap: "truncate", color: i === Math.min(menuIdx, fileMenu.length - 1) ? "cyan" : undefined },
              (i === Math.min(menuIdx, fileMenu.length - 1) ? "❯ " : "  ") + (f.isDir ? "📁 " : "📄 ") + f.rel,
            )),
          h(Text, { color: "gray" }, "↑/↓ choose · Tab attach file/folder"),
        )
      : null,
    notice ? h(Text, { color: "gray", wrap: "truncate" }, notice) : null,
    h(
      Box,
      { borderStyle: "round", borderColor: busy ? "gray" : "green", paddingX: 1 },
      h(Text, null, h(Text, { color: "green" }, "› "), before, h(Text, { inverse: true }, at === "\n" ? " \n" : at), after),
    ),
    h(
      Text,
      { color: "gray", wrap: "truncate" },
      `${compareSpec ? `${compareSpec.combine ? "⚖⊕ COMPCOMB" : "⚖ COMPARE " + compareSpec.mode} → ${compareSpec.targets.length ? compareSpec.targets.join(" ") : "default brains"} (/compare off)` : engine.modelName} · ${status.tokens} tok · ${busy ? (status.tps || 0).toFixed(1) : "0.0"} tok/s · ${engine.used}/${engine.contextSize} ctx · temp ${engine.temperature}${queue.length ? ` · queued ${queue.length}` : ""} · ${busy ? "Esc stop · Enter queue" : "/help"}`,
    ),
  );
}

export function initialItemsFor(engine) {
  const initialItems = [{ key: "hdr", node: h(Text, { color: "gray" }, `mac2 chat · ${engine.modelName} · ${engine.backend} · session ${engine.chat.id} · /help`) }];
  for (const m of engine.chat.messages) {
    const k = () => "i" + initialItems.length;
    const md = (t) => (w) => h(Text, null, renderTerminalMarkdown(t, { width: Math.max(20, w - 2), color: true }));
    if (m.role === "user") {
      initialItems.push({ key: k(), node: (w) => userBlock(m.text, m.attachedFiles, w) });
      initialItems.push({ key: k(), node: h(Box, { height: 1 }) });
    } else if (m.role === "assistant") {
      initialItems.push({ key: k(), node: (w) => assistantBlock(m.model || engine.modelName, m.text, null, w) });
    } else if (m.role === "compare") {
      initialItems.push({ key: k(), node: (w) => compareBlock(m.results, w) });
    }
  }
  return initialItems;
}

export function startTui(engine, io = {}, { compare = false } = {}) {
  assertController(engine);
  let restoredCompare = null;
  if (process.env.CHAT_RESTART_COMPARE) {
    try { restoredCompare = JSON.parse(process.env.CHAT_RESTART_COMPARE); } catch {}
    delete process.env.CHAT_RESTART_COMPARE;
  }
  const initialCompare = restoredCompare ?? (compare && engine.compareDefaults ? { mode: "auto", targets: engine.compareDefaults() } : null);
  const copySelect = io.stdout ? null : { out: process.stdout };
  let restart = false, restartCompare = null;
  const inst = render(
    h(App, {
      engine,
      initialItems: initialItemsFor(engine),
      onExit: () => {},
      initialCompare,
      copySelect,
      onRestart: (cmp) => { restart = true; restartCompare = cmp ?? null; },
    }),
    { exitOnCtrlC: false, patchConsole: false, ...io },
  );
  return inst.waitUntilExit().then(() => ({ restart, compareSpec: restartCompare }));
}

export { App };
