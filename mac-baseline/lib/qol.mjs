// Clipboard, @file attachment/completion, system presets, Markdown export.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { CHATS_DIR } from "./runtime.mjs";

export const PRESETS = {
  Concise: "You are a concise assistant. Answer briefly in Markdown; no filler.",
  Coder: "You are an expert programmer. Give correct, minimal, runnable code with a short explanation.",
  Reviewer: "You are a meticulous code and text reviewer. List concrete problems first, then suggestions.",
  "JSON Extractor": "Extract the requested data and reply with ONLY valid JSON, no prose, no code fences.",
};

const USER_PRESETS = path.join(os.homedir(), ".config/convey-chat/presets.json");
export function loadPresets() {
  let mine = {}; try { mine = JSON.parse(fs.readFileSync(USER_PRESETS, "utf8")); } catch {}
  return { ...PRESETS, ...mine };
}
export function savePreset(name, text) {
  let mine = {}; try { mine = JSON.parse(fs.readFileSync(USER_PRESETS, "utf8")); } catch {}
  mine[name] = text; fs.mkdirSync(path.dirname(USER_PRESETS), { recursive: true });
  fs.writeFileSync(USER_PRESETS, JSON.stringify(mine, null, 2)); return USER_PRESETS;
}
export function deletePreset(name) {
  let mine = {}; try { mine = JSON.parse(fs.readFileSync(USER_PRESETS, "utf8")); } catch {}
  if (!(name in mine)) return false; delete mine[name]; fs.writeFileSync(USER_PRESETS, JSON.stringify(mine, null, 2)); return true;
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
  const blocks = [...String(md).matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
  return blocks.length ? blocks[blocks.length - 1][1].replace(/\n$/, "") : null;
}

const MAX_FILE = 64 * 1024;

/** Normalize a dragged/pasted path: quotes, \-escaped spaces, file:// URIs, ~. */
export function normalizePath(raw) {
  let s = String(raw).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  if (s.startsWith("file://")) { try { s = decodeURIComponent(new URL(s).pathname); } catch {} }
  s = s.replace(/\\ /g, " ");
  if (s.startsWith("~")) s = path.join(os.homedir(), s.slice(1));
  return s;
}

const looksLikePath = (s) => /^(file:\/\/|\/|~\/|\.\.?\/|[A-Za-z]:\\)/.test(s);

/** On paste: if the pasted text is just one or more file paths, convert to @"path" refs. */
export function normalizePastedPaths(text) {
  const t = text.trim();
  if (!t || t.includes("\n") && !t.split("\n").every((l) => looksLikePath(l.trim()))) return text;
  const parts = t.includes("\n") ? t.split("\n") : (t.match(/"[^"]+"|'[^']+'|(?:\\ |\S)+/g) || []);
  if (!parts.length || !parts.every((p) => looksLikePath(normalizePath(p)) && fs.existsSync(normalizePath(p)))) return text;
  return parts.map((p) => { const n = normalizePath(p); return n.includes(" ") ? `@"${n}"` : `@${n}`; }).join(" ") + " ";
}

function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString("utf16le");
  if (buf[0] === 0xfe && buf[1] === 0xff) { const b = Buffer.from(buf.slice(2)); b.swap16(); return b.toString("utf16le"); }
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.slice(3);
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) return null; // binary
  const s = buf.toString("utf8");
  return /�/.test(s.slice(0, 4000)) ? null : s;
}

/** Expand @path / @"quoted path" refs into <file> blocks. Returns {prompt, attachedFiles, skippedFiles}. */
export function expandFileRefs(input, cwd = process.cwd()) {
  const attachedFiles = [], skippedFiles = [];
  let prompt = input, blocks = [];
  const re = /@"([^"]+)"|@'([^']+)'|@((?:\\ |[^\s])+)/g;
  prompt = input.replace(re, (m, q1, q2, bare) => {
    const p = path.resolve(cwd, normalizePath(q1 || q2 || bare));
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return m;
    let buf = fs.readFileSync(p);
    const text = decodeText(buf);
    if (text == null) { skippedFiles.push({ path: p, reason: "binary/image file skipped (text-only models)" }); return `[skipped binary: ${path.basename(p)}]`; }
    const body = text.length > MAX_FILE ? text.slice(0, MAX_FILE) + "\n…[truncated at 64 KB]" : text;
    blocks.push(`<file path="${p}">\n${body}\n</file>`);
    attachedFiles.push(path.basename(p));
    return `[@${path.basename(p)}]`;
  });
  if (blocks.length) prompt = blocks.join("\n\n") + "\n\n" + prompt;
  return { prompt, attachedFiles, skippedFiles };
}

/** Tab completion for a trailing @partial. Returns new input or null. */
export function completeAtPath(input, cwd = process.cwd()) {
  const m = input.match(/@((?:\\ |[^\s@])*)$/);
  if (!m) return null;
  const partial = normalizePath(m[1] || "./");
  const abs = path.resolve(cwd, partial);
  const dir = partial.endsWith("/") ? abs : path.dirname(abs);
  const base = partial.endsWith("/") ? "" : path.basename(abs);
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const hits = entries.filter((e) => e.name.startsWith(base) && !e.name.startsWith(".") || (base.startsWith(".") && e.name.startsWith(base)));
  if (!hits.length) return null;
  let common = hits[0].name;
  for (const h of hits) while (!h.name.startsWith(common)) common = common.slice(0, -1);
  const one = hits.length === 1 ? hits[0] : null;
  const rel = path.join(partial.endsWith("/") ? partial : path.dirname(partial) === "." && !m[1].includes("/") ? "" : path.dirname(partial), common)
    + (one?.isDirectory() ? "/" : "");
  return input.slice(0, m.index) + "@" + rel.replace(/ /g, "\\ ");
}

export const SLASH_HELP = {
  "/model": "pick the brain (#pcc #applefm #zbook #mlx #gemma …)",
  "/fix": "<what is wrong> — report it to the Claude session building this chat; restarts on the fix",
  "/compcomb": "compare AND combine every question (default set, or /compcomb #pcc #zb … · /compcomb off)",
  "/compare": "pick brains side by side (defaults pre-ticked · /compare default · /compare #pcc #gemma · /compare off)",
  "/combine": "[brain] — merge the last compare into one answer",
  "/history": "resume a saved chat",
  "/system": "[prompt] — preset picker or custom system prompt",
  "/temp": "<0..2> — sampling temperature",
  "/copy": "[code] — copy last reply / last code block",
  "/export": "write chats/<id>.md", "/print": "same as /export",
  "/clear": "new chat", "/help": "commands & keys", "/exit": "quit", "/quit": "quit",
};
export function slashMatches(input) {
  if (!input.startsWith("/") || /\s/.test(input)) return [];
  return SLASH.filter((c) => c.startsWith(input.toLowerCase())).map((c) => ({ cmd: c, help: SLASH_HELP[c] || "" }));
}
export const SLASH = ["/help", "/history", "/model", "/fix", "/compare", "/compcomb", "/combine", "/system", "/temp", "/copy", "/print", "/export", "/clear", "/exit", "/quit"];
export function completeSlash(input) {
  if (!input.startsWith("/") || input.includes(" ")) return null;
  const hits = SLASH.filter((c) => c.startsWith(input));
  return hits.length === 1 ? hits[0] + " " : null;
}

export function chatToMarkdown(chat) {
  const L = [`# ${chat.title || "Chat"}`, "", `- **Session:** \`${chat.id}\``, `- **Model:** ${chat.model || "-"}`,
    `- **System:** ${chat.systemPrompt || "(default)"}`, `- **Created:** ${chat.createdAt}`, `- **Updated:** ${chat.updatedAt}`, ""];
  for (const m of chat.messages) {
    const ts = m.timestamp ? ` _(${m.timestamp})_` : "";
    if (m.role === "user") {
      L.push(`## 🧑 You${ts}`, "");
      if (m.attachedFiles?.length) L.push(`Attached: ${m.attachedFiles.map((f) => `\`@${f}\``).join(", ")}`, "");
      L.push(m.text, "");
    } else if (m.role === "assistant") {
      L.push(`## 🤖 ${m.model || chat.model}${ts}`, "");
      if (m.stats) L.push(`_${m.stats.tokens} tokens · ${m.stats.tokPerSec} tok/s · ${m.stats.elapsedSec}s${m.stats.stopped ? " · stopped" : ""}_`, "");
      L.push(m.text, "");
    } else if (m.role === "compare") {
      L.push(`## ⚖️ Compare (${m.mode})${ts}`, "");
      for (const r of m.results) {
        L.push(`### ${r.model}${r.route ? ` → ${r.route}` : ""}`, "",
          `_${r.tokens} tokens · ${r.tokPerSec} tok/s · ${r.elapsedSec}s${r.stopped ? " · stopped" : ""}${r.error ? " · ERROR" : ""}_`, "",
          r.error ? `> ${r.error}` : r.text, "");
      }
    }
  }
  return L.join("\n");
}

export function exportChat(chat) {
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  const p = path.join(CHATS_DIR, `${chat.id}.md`);
  fs.writeFileSync(p, chatToMarkdown(chat));
  return p;
}

export function openFile(p) {
  const [c, a] = process.platform === "darwin" ? ["open", [p]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", p]] : ["xdg-open", [p]];
  spawn(c, a, { stdio: "ignore", detached: true }).unref();
}
