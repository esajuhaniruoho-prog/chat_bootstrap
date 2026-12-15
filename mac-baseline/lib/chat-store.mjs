// JSON conversation persistence under chats/.
import fs from "node:fs";
import path from "node:path";
import { CHATS_DIR } from "./runtime.mjs";

export const ID_RE = /^[a-zA-Z0-9_-]+$/;
export const validId = (id) => typeof id === "string" && ID_RE.test(id);

export function newId() {
  const d = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  return `${d}-${Math.random().toString(36).slice(2, 6)}`;
}

export function newChat({ model = null, systemPrompt = null } = {}) {
  const now = new Date().toISOString();
  return { id: newId(), title: "New chat", model, systemPrompt, createdAt: now, updatedAt: now, messages: [], chatHistory: [] };
}

const file = (id) => path.join(CHATS_DIR, `${id}.json`);

export function saveChat(chat) {
  if (!validId(chat.id)) throw new Error("invalid chat id");
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  chat.updatedAt = new Date().toISOString();
  if ((!chat.title || chat.title === "New chat")) {
    const first = chat.messages.find((m) => m.role === "user");
    if (first) chat.title = first.text.replace(/\s+/g, " ").slice(0, 60);
  }
  const tmp = file(chat.id) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(chat, null, 2));
  fs.renameSync(tmp, file(chat.id));
  return chat;
}

export function loadChat(id) {
  if (!validId(id)) throw new Error("invalid chat id");
  return JSON.parse(fs.readFileSync(file(id), "utf8"));
}

export function deleteChat(id) {
  if (!validId(id)) throw new Error("invalid chat id");
  for (const f of [file(id), path.join(CHATS_DIR, `${id}.md`)]) { try { fs.unlinkSync(f); } catch {} }
}

export function listChats() {
  if (!fs.existsSync(CHATS_DIR)) return [];
  return fs.readdirSync(CHATS_DIR).filter((f) => f.endsWith(".json"))
    .map((f) => { try { const c = JSON.parse(fs.readFileSync(path.join(CHATS_DIR, f), "utf8"));
      return { id: c.id, title: c.title, model: c.model, updatedAt: c.updatedAt, count: c.messages?.length || 0 }; } catch { return null; } })
    .filter(Boolean).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

export const latestChatId = () => listChats()[0]?.id || null;

/** Cross-session prompt history: newest-first unique user prompts across ALL saved chats (for ↑/↓). */
export function recentUserPrompts(limit = 200) {
  if (!fs.existsSync(CHATS_DIR)) return [];
  const seen = [];
  for (const f of fs.readdirSync(CHATS_DIR).filter((x) => x.endsWith(".json"))) {
    try { for (const m of JSON.parse(fs.readFileSync(path.join(CHATS_DIR, f), "utf8")).messages || [])
      if (m.role === "user" && m.text && !m.text.startsWith("/combine")) seen.push([m.timestamp || "", m.text]); } catch {}
  }
  seen.sort((a, b) => b[0].localeCompare(a[0]));
  const out = [];
  for (const [, t] of seen) { if (!out.includes(t)) out.push(t); if (out.length >= limit) break; }
  return out;
}
