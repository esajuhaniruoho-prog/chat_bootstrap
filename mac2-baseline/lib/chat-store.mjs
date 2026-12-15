// JSON conversation persistence under chats/.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CHATS_DIR, ROOT } from "./runtime.mjs";

export const ID_RE = /^[a-zA-Z0-9_-]+$/;
export const validId = (id) => typeof id === "string" && ID_RE.test(id);

export function newId() {
  const d = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "_");
  return `${d}_${Math.random().toString(36).slice(2, 6)}`;
}

export function newChat({ model = null, remoteUrl = null, systemPrompt = null } = {}) {
  const now = new Date().toISOString();
  const doc = { id: newId(), title: "New chat", model, systemPrompt, createdAt: now, updatedAt: now, messages: [], chatHistory: [] };
  if (remoteUrl) doc.remoteUrl = remoteUrl;
  return doc;
}

const file = (id, dir = CHATS_DIR()) => path.join(dir, `${id}.json`);
const launcherPath = (id, dir = CHATS_DIR()) => path.join(dir, "launchers", `resume-${id}.command`);

export const chatExists = (id, dir = CHATS_DIR()) => validId(id) && fs.existsSync(file(id, dir));

export function writeResumeLauncher(id, dir = CHATS_DIR(), cwd = process.cwd()) {
  if (!validId(id) || process.platform !== "darwin") return null;
  try {
    const p = launcherPath(id, dir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const chatScript = path.join(ROOT, "chat.mjs");
    const q = (s) => `"${String(s).replace(/(["\\$`])/g, "\\$1")}"`;
    // Run chat.mjs as a foreground child (NOT exec) and then exec an interactive login shell
    // so quitting chat leaves the Terminal.app window open at a live shell prompt instead of hitting
    // Terminal.app's `.command ; exit;` auto-close.
    const script = [
      "#!/bin/bash",
      `cd ${q(cwd)} 2>/dev/null || cd "$HOME" || exit 1`,
      "printf '\\033[2J\\033[3J\\033[H'",
      `${q(process.execPath)} ${q(chatScript)} --resume ${q(id)}`,
      'exec "${SHELL:-/bin/zsh}" -il',
      "",
    ].join("\n");
    fs.writeFileSync(p, script, { mode: 0o755 });
    fs.chmodSync(p, 0o755);
    return pathToFileURL(p).href;
  } catch {
    return null;
  }
}

export function saveChat(chat, dir = CHATS_DIR()) {
  if (!validId(chat.id)) throw new Error("invalid chat id");
  fs.mkdirSync(dir, { recursive: true });
  chat.updatedAt = new Date().toISOString();
  if (!chat.title || chat.title === "New chat") {
    const first = chat.messages.find((m) => m.role === "user");
    if (first) chat.title = first.text.replace(/\s+/g, " ").slice(0, 60);
  }
  const target = file(chat.id, dir);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(chat, null, 2));
  fs.renameSync(tmp, target);
  if (chat.messages?.length) writeResumeLauncher(chat.id, dir);
  return chat;
}

export function loadChat(id, dir = CHATS_DIR()) {
  if (!validId(id)) throw new Error("invalid chat id");
  return JSON.parse(fs.readFileSync(file(id, dir), "utf8"));
}

export function deleteChat(id, dir = CHATS_DIR()) {
  if (!validId(id)) throw new Error("invalid chat id");
  for (const f of [file(id, dir), path.join(dir, `${id}.md`), launcherPath(id, dir)]) {
    try { fs.unlinkSync(f); } catch {}
  }
}

export function listChats(dir = CHATS_DIR()) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        const c = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        return { id: c.id, title: c.title, model: c.model, updatedAt: c.updatedAt, count: c.messages?.length || 0 };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

export const latestChatId = (dir = CHATS_DIR()) => listChats(dir)[0]?.id || null;

/** Cross-session prompt history: newest-first unique user prompts across ALL saved chats. */
export function recentUserPrompts(limit = 200, dir = CHATS_DIR()) {
  if (!fs.existsSync(dir)) return [];
  const seen = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try {
      for (const m of JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).messages || []) {
        if (m.role === "user" && m.text && !m.text.startsWith("/combine")) {
          seen.push([m.timestamp || "", m.text]);
        }
      }
    } catch {}
  }
  seen.sort((a, b) => b[0].localeCompare(a[0]));
  const out = [];
  for (const [, t] of seen) {
    if (!out.includes(t)) out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}
