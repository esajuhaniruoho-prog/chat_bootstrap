// /fix — report an issue from the chat to the coding agent session and auto-restart when fixed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const reportsDir = () => process.env.CHAT_REPORTS_DIR || path.join(os.homedir(), ".cache", "mac2-chat", "reports");
const sub = (d) => { const p = path.join(reportsDir(), d); fs.mkdirSync(p, { recursive: true }); return p; };
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");

export function fileReport({ text, chatId, model, messages = [], screen = "" }) {
  const id = `${stamp()}-${Math.random().toString(36).slice(2, 6)}`;
  const recent = messages.slice(-4).map((m) => {
    const who = m.role === "user" ? "USER" : m.role === "compare" ? "COMPARE" : `ASSISTANT (${m.model || model})`;
    const body = m.role === "compare"
      ? (m.results || []).map((r) => `--- ${r.model}${r.error ? " ERROR: " + r.error : ""}\n${r.text || ""}`).join("\n")
      : m.text;
    return `### ${who}\n\n${String(body || "").slice(0, 6000)}`;
  }).join("\n\n");
  const md = `# chat issue ${id}\n\n- chat: ${chatId}\n- brain: ${model}\n- reported: ${new Date().toISOString()}\n\n## Issue\n\n${text}\n\n`
    + (screen ? `## Status line at report time\n\n${screen}\n\n` : "") + `## Last messages\n\n${recent || "(none)"}\n`;
  fs.writeFileSync(path.join(sub("inbox"), id + ".md"), md);
  return id;
}

export async function waitReports({ pollMs = 1500, signal } = {}) {
  const inbox = sub("inbox"), seen = sub("seen");
  for (;;) {
    const files = fs.readdirSync(inbox).filter((f) => f.endsWith(".md")).sort();
    if (files.length) {
      return files.map((f) => {
        const text = fs.readFileSync(path.join(inbox, f), "utf8");
        fs.renameSync(path.join(inbox, f), path.join(seen, f));
        return { id: f.replace(/\.md$/, ""), text };
      });
    }
    if (signal?.aborted) return [];
    await new Promise((ok) => setTimeout(ok, pollMs));
  }
}

export function replyReport(id, summary, { restart = true } = {}) {
  const f = path.join(sub("replies"), `${id}.json`);
  fs.writeFileSync(f, JSON.stringify({ id, summary, restart, at: new Date().toISOString() }));
  return f;
}

export function watchReplies(ids, onReply, { pollMs = 1000 } = {}) {
  const dir = sub("replies");
  const t = setInterval(() => {
    for (const id of [...ids]) {
      const f = path.join(dir, `${id}.json`);
      if (!fs.existsSync(f)) continue;
      ids.delete(id);
      let r;
      try { r = JSON.parse(fs.readFileSync(f, "utf8")); } catch { continue; }
      try { fs.renameSync(f, path.join(sub("seen"), `${id}.reply.json`)); } catch {}
      onReply(r);
    }
  }, pollMs);
  t.unref?.();
  return () => clearInterval(t);
}
