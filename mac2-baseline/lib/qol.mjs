// Clipboard, @file attachment/completion + live dropdown candidates, system presets, Markdown export.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CHATS_DIR } from "./runtime.mjs";

export const PRESETS = {
  Concise: "You are a concise assistant. Answer briefly in Markdown; no filler.",
  Coder: "You are an expert programmer. Give correct, minimal, runnable code with a short explanation.",
  Reviewer: "You are a meticulous code and text reviewer. List concrete problems first, then suggestions.",
  "JSON Extractor": "Extract the requested data and reply with ONLY valid JSON, no prose, no code fences.",
};

const presetsPath = () => process.env.CHAT_PRESETS_FILE || path.join(os.homedir(), ".config/mac2-chat/presets.json");

export function loadPresets() {
  let mine = {};
  try { mine = JSON.parse(fs.readFileSync(presetsPath(), "utf8")); } catch {}
  return { ...PRESETS, ...mine };
}

export function savePreset(name, text) {
  const p = presetsPath();
  let mine = {};
  try { mine = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
  mine[name] = text;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(mine, null, 2));
  return p;
}

export function deletePreset(name) {
  const p = presetsPath();
  let mine = {};
  try { mine = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
  if (!(name in mine)) return false;
  delete mine[name];
  fs.writeFileSync(p, JSON.stringify(mine, null, 2));
  return true;
}

export function copyToClipboard(text) {
  const plat = process.platform;
  const tries = plat === "darwin" ? [["pbcopy", []]]
    : plat === "win32" ? [["clip.exe", []]]
    : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  for (const [cmd, args] of tries) {
    const input = plat === "win32" ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]) : text;
    const r = spawnSync(cmd, args, { input });
    if (r.status === 0) return true;
  }
  return false;
}

export function lastCodeBlock(md) {
  const blocks = [...String(md || "").matchAll(/```[^\n]*\r?\n([\s\S]*?)```/g)];
  return blocks.length ? blocks[blocks.length - 1][1].replace(/\r?\n$/, "") : null;
}

const MAX_FILE = 64 * 1024;
const IGNORED_DIRS = new Set(["node_modules", ".git", "models", "chats", "package-lock.json"]);

/** Normalize a dragged/pasted path: quotes, \-escaped spaces, file:// URIs, ~. */
export function normalizePath(raw) {
  let s = String(raw || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  if (/^file:\/\//i.test(s)) {
    try { s = fileURLToPath(s); } catch {
      try { s = decodeURIComponent(new URL(s).pathname); } catch {}
    }
  }
  if (!/^[A-Za-z]:[\\/]|^\\\\/.test(s)) {
    s = s.replace(/\\([ '"()&;<>|*?[\]$`!#])/g, "$1");
  }
  if (s.startsWith("~/") || s === "~") s = path.join(os.homedir(), s.slice(1));
  return s;
}

const looksLikePath = (s) => /^(file:\/\/|\/|~\/|\.\.?[\\/]|[A-Za-z]:[\\/]|\\\\)/i.test(s);

/** On paste: if the pasted text is solely one or more existing file paths, convert to @path / @"path" refs. */
export function normalizePastedPaths(text, cwd = process.cwd()) {
  const t = String(text || "").trim();
  if (!t || /^https?:\/\//i.test(t)) return text;

  const singleClean = normalizePath(t);
  if (!t.includes("\n") && looksLikePath(t.replace(/^["']|["']$/g, ""))) {
    try {
      const full = path.resolve(cwd, singleClean);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return (singleClean.includes(" ") ? `@"${singleClean}"` : `@${singleClean}`) + " ";
      }
    } catch {}
  }

  const parts = t.includes("\n")
    ? t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    : (t.match(/"[^"]+"|'[^']+'|(?:\\.|[^\s])+/g) || []);
  if (!parts.length) return text;
  const out = [];
  for (const p of parts) {
    const rawNoQuotes = p.replace(/^["']|["']$/g, "");
    const n = normalizePath(p);
    if (!looksLikePath(rawNoQuotes)) return text;
    const full = path.resolve(cwd, n);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return text;
    out.push(n.includes(" ") ? `@"${n}"` : `@${n}`);
  }
  return out.join(" ") + " ";
}

function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const b = Buffer.from(buf.subarray(2));
    b.swap16();
    return b.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) return null;
  const s = buf.toString("utf8");
  return /\uFFFD/.test(s.slice(0, 4000)) ? null : s;
}

/**
 * Expand @path / @"quoted path", bare quoted paths ("/tmp/my file.txt"), file:// URIs,
 * and unquoted absolute paths inside prompts into <file path="..."> context blocks.
 */
export function expandFileRefs(input, cwd = process.cwd()) {
  const attachedFiles = [], skippedFiles = [], blocks = [];
  const seen = new Set();
  const str = String(input || "");

  const attachOne = (rawRef, explicitQuoted = false) => {
    const cleaned = normalizePath(rawRef);
    if (!cleaned) return null;
    const target = explicitQuoted ? cleaned : cleaned.replace(/[),.;:!?]+$/, "");
    if (!target) return null;
    const full = path.resolve(cwd, target);
    if (!fs.existsSync(full)) return null;
    let st;
    try { st = fs.statSync(full); } catch { return null; }
    if (!st.isFile()) return null;
    if (seen.has(full)) return path.basename(full);
    seen.add(full);
    const buf = fs.readFileSync(full);
    const text = decodeText(buf);
    const base = path.basename(full);
    if (text == null) {
      skippedFiles.push({ path: full, ref: base, reason: "binary/image file skipped (text-only models)" });
      return { skipped: true, base };
    }
    const body = text.length > MAX_FILE ? text.slice(0, MAX_FILE) + "\n…[truncated at 64 KB]" : text;
    blocks.push(`<file path="${full}">\n${body}\n</file>`);
    attachedFiles.push(base);
    return { skipped: false, base };
  };

  // 1. Explicit @refs
  let prompt = str.replace(/@"([^"\r\n]+)"|@'([^'\r\n]+)'|@((?:\\ |[^\s])+)/g, (m, q1, q2, bare) => {
    const r = attachOne(q1 ?? q2 ?? bare, Boolean(q1 || q2));
    if (!r) return m;
    if (typeof r === "string") return `[@${r}]`;
    return r.skipped ? `[skipped binary: ${r.base}]` : `[@${r.base}]`;
  });

  // 2. Quoted file paths & file:// URIs inside prose
  for (const m of str.matchAll(/(?:"((?:[A-Za-z]:[\\/]|file:\/\/|\\\\|\/|~\/)[^"\r\n]+)")|(?:'((?:[A-Za-z]:[\\/]|file:\/\/|\\\\|\/|~\/)[^'\r\n]+)')|(file:\/\/[^\s]+)/gi)) {
    attachOne(m[1] ?? m[2] ?? m[3], Boolean(m[1] || m[2]));
  }

  // 3. Unquoted absolute file paths inside prose (including spaces via progressive prefix check)
  for (const line of str.split(/\r?\n/)) {
    for (const m of line.matchAll(/(?:^|\s)((?:[A-Za-z]:[\\/]|\\\\|\/)[^\r\n]*)/g)) {
      const slice = m[1];
      if (/^https?:\/\//i.test(slice)) continue;
      const words = slice.split(/(?<!\\)\s+/);
      for (let len = words.length; len >= 1; len--) {
        if (attachOne(words.slice(0, len).join(" "), false)) break;
      }
    }
  }

  if (blocks.length) prompt = blocks.join("\n\n") + "\n\n" + prompt;
  return { prompt, attachedFiles, skippedFiles };
}

/** Return matching local file/dir candidates for a trailing @partial token (for live @ dropdown). */
export function atMatches(input, cwd = process.cwd(), limit = 8) {
  const m = String(input || "").match(/(?:^|\s)@(?:"([^"]*)|'([^']*)|((?:\\ |[^\s@])*))$/);
  if (!m) return [];
  const rawPartial = m[1] ?? m[2] ?? m[3] ?? "";
  const clean = normalizePath(rawPartial || "./");
  const isTrailingSlash = rawPartial.endsWith("/") || rawPartial === "";
  const abs = path.resolve(cwd, clean);
  const dir = isTrailingSlash ? abs : path.dirname(abs);
  const base = isTrailingSlash ? "" : path.basename(abs);
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const dirPrefix = isTrailingSlash
    ? rawPartial
    : (path.dirname(rawPartial) === "." && !rawPartial.includes("/") ? "" : path.dirname(rawPartial) + "/");
  const hits = entries
    .filter((e) => {
      if (!dirPrefix && IGNORED_DIRS.has(e.name)) return false;
      if (!base.startsWith(".") && e.name.startsWith(".")) return false;
      return e.name.toLowerCase().startsWith(base.toLowerCase());
    })
    .map((e) => {
      const rel = `${dirPrefix}${e.name}${e.isDirectory() ? "/" : ""}`;
      return { name: e.name, rel, isDir: e.isDirectory(), tokenStart: m.index + (m[0].startsWith(" ") ? 1 : 0) };
    })
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.rel.localeCompare(b.rel));
  return hits.slice(0, limit);
}

/** Apply a chosen @ candidate or compute common-prefix Tab completion for a trailing @partial. */
export function applyAtCandidate(input, cand) {
  const formatted = cand.rel.includes(" ") ? `@"${cand.rel}"` : `@${cand.rel}`;
  return input.slice(0, cand.tokenStart) + formatted + (cand.isDir ? "" : " ");
}

export function completeAtPath(input, cwd = process.cwd()) {
  const hits = atMatches(input, cwd, 50);
  if (!hits.length) return null;
  if (hits.length === 1) return applyAtCandidate(input, hits[0]).replace(/\s+$/, hits[0].isDir ? "" : " ");
  let common = hits[0].name;
  for (const h of hits) {
    while (common && !h.name.toLowerCase().startsWith(common.toLowerCase())) common = common.slice(0, -1);
  }
  if (!common) return null;
  const m = String(input).match(/(?:^|\s)@((?:\\ |[^\s@])*)$/);
  if (!m) return null;
  const rawPartial = m[1] || "";
  const dirPrefix = rawPartial.endsWith("/")
    ? rawPartial
    : (path.dirname(rawPartial) === "." && !rawPartial.includes("/") ? "" : path.dirname(rawPartial) + "/");
  const tokenStart = m.index + (m[0].startsWith(" ") ? 1 : 0);
  const rel = `${dirPrefix}${common}`;
  return input.slice(0, tokenStart) + (rel.includes(" ") ? `@"${rel}` : `@${rel}`);
}

export const SLASH_HELP = {
  "/model": "pick active brain (mlx, apple-fm, apple-fm-pcc, remote, local .gguf…)",
  "/remote": "<url|model> — connect directly to an OpenAI-compatible server",
  "/compare": "pick brains side by side (Space/Enter picker · /compare auto|sim|seq … · /compare off)",
  "/compcomb": "compare AND auto-combine every question (/compcomb [targets…] · /compcomb off)",
  "/combine": "[brain] — merge the last /compare answers into one synthesized answer",
  "/history": "pick & resume a saved chat (double-click row, Enter, or d = delete)",
  "/resume": "[id] — resume latest or given saved chat (or open /history)",
  "/system": "[prompt | save <name> | delete <name>] — persona presets & custom editor",
  "/temp": "<0..2> — adjust sampling temperature",
  "/copy": "[code] — copy last reply or last fenced code block to clipboard",
  "/export": "write session Markdown transcript to chats/<id>.md",
  "/print": "alias for /export",
  "/fix": "<issue> — file an issue report & auto-restart when fixed",
  "/restart": "hot-restart chat on latest code, keeping this conversation",
  "/clear": "start a fresh chat session",
  "/help": "show commands & keyboard shortcuts",
  "/exit": "save & quit",
  "/quit": "save & quit",
};

export const SLASH = Object.keys(SLASH_HELP);

export function slashMatches(input) {
  if (!input.startsWith("/") || /\s/.test(input)) return [];
  return SLASH.filter((c) => c.startsWith(input.toLowerCase())).map((c) => ({ cmd: c, help: SLASH_HELP[c] || "" }));
}

export function completeSlash(input) {
  if (!input.startsWith("/") || input.includes(" ")) return null;
  const hits = SLASH.filter((c) => c.startsWith(input.toLowerCase()));
  return hits.length === 1 ? hits[0] + " " : null;
}

function fmtStamp(iso) {
  if (!iso) return "";
  return String(iso).replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

export function chatToMarkdown(chat) {
  const L = [
    `# ${chat.title || "Chat"}`,
    "",
    `- **Session:** \`${chat.id}\``,
    `- **Model:** ${chat.model || "-"}`,
    `- **System:** ${chat.systemPrompt || "(default)"}`,
    `- **Created:** ${fmtStamp(chat.createdAt)}`,
    `- **Updated:** ${fmtStamp(chat.updatedAt)}`,
    "",
    "---",
    "",
  ];
  for (const m of chat.messages || []) {
    const ts = m.timestamp ? ` — ${fmtStamp(m.timestamp)}` : "";
    if (m.role === "user") {
      L.push(`## You${ts}`, "");
      if (m.attachedFiles?.length) L.push(`Attached: ${m.attachedFiles.map((f) => `\`@${f}\``).join(", ")}`, "");
      L.push(m.text || "", "");
    } else if (m.role === "assistant") {
      L.push(`## ${m.model || chat.model || "Assistant"}${ts}`, "");
      if (m.stats) {
        L.push(`_${m.stats.tokens ?? 0} tokens · ${m.stats.tokPerSec ?? 0} tok/s · ${m.stats.elapsedSec ?? 0}s${m.stats.stopped ? " · stopped" : ""}_`, "");
      }
      L.push(m.text || "", "");
    } else if (m.role === "compare") {
      L.push(`## Compare (${m.mode || "auto"})${ts}`, "");
      for (const r of m.results || []) {
        L.push(
          `### ${r.model}${r.route ? ` → ${r.route}` : ""}`,
          "",
          `_${r.tokens ?? 0} tokens · ${r.tokPerSec ?? 0} tok/s · ${r.elapsedSec ?? 0}s${r.stopped ? " · stopped" : ""}${r.error ? " · ERROR" : ""}_`,
          "",
          r.error ? `> ${r.error}` : (r.text || ""),
          "",
        );
      }
    }
  }
  return L.join("\n");
}

export function exportChat(chat, dir = CHATS_DIR()) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${chat.id}.md`);
  fs.writeFileSync(p, chatToMarkdown(chat), "utf8");
  return p;
}

export function openFile(p) {
  const [c, a] = process.platform === "darwin" ? ["open", [p]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", p]] : ["xdg-open", [p]];
  spawn(c, a, { stdio: "ignore", detached: true }).unref();
}
