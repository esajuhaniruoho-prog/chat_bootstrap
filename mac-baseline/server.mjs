#!/usr/bin/env node
// Web Chat server: offline UI + SSE + compare + OpenAI-compatible API, over every convey brain.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { parseArgs, USAGE_COMMON, ROOT, openBrowser } from "./lib/runtime.mjs";
import { listChats, loadChat, deleteChat, validId } from "./lib/chat-store.mjs";
import { chatToMarkdown } from "./lib/qol.mjs";

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(`Usage: node server.mjs [--port N] [--host H] [--open]\n${USAGE_COMMON}\n  --port <n>              port (default 3456; falls back to a free port if busy and not explicit)\n  --open                  open the browser\n`);
  process.exit(0);
}
const HOST = (args._ || []).includes("--lan") ? "0.0.0.0" : process.env.CHAT_HOST || "127.0.0.1";

const { Engine } = await import("./lib/engine.mjs");
const engine = await new Engine(args).init();
let busy = false;

const send = (res, code, body, type = "application/json") => {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const readBody = (req) => new Promise((ok, bad) => {
  let b = ""; req.on("data", (d) => { b += d; if (b.length > 4e6) req.destroy(); });
  req.on("end", () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { bad(e); } });
});
function sse(res) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  return (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
const info = async () => ({ model: engine.modelName, brains: await engine.brains(), contextSize: engine.contextSize,
  temperature: engine.temperature, maxTokens: engine.maxTokens, systemPrompt: engine.systemPrompt, chatId: engine.chat.id, busy,
  promptHistory: engine.promptHistory(100), compareDefaults: engine.compareDefaults(), presets: (await import("./lib/qol.mjs")).loadPresets(), used: engine.used });

const STATIC = {
  "/": [path.join(ROOT, "public/index.html"), "text/html; charset=utf-8"],
  "/vendor/marked.esm.js": [path.join(ROOT, "node_modules/marked/lib/marked.esm.js"), "text/javascript"],
  "/vendor/latex-math.mjs": [path.join(ROOT, "lib/latex-math.mjs"), "text/javascript"],
};

function lastUserText(messages) {
  const m = [...(messages || [])].reverse().find((x) => x.role === "user");
  return typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((c) => c.text || "").join("") : "";
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && STATIC[p]) return send(res, 200, fs.readFileSync(STATIC[p][0]), STATIC[p][1]);
    if (req.method === "GET" && p === "/api/info") return send(res, 200, await info());
    if (req.method === "GET" && p === "/api/chats") return send(res, 200, listChats());
    if (p.startsWith("/api/chats/")) {
      const id = decodeURIComponent(p.slice(11));
      if (!validId(id)) return send(res, 400, { error: "invalid id" });
      if (req.method === "DELETE") { deleteChat(id); return send(res, 200, { ok: true }); }
      if (busy) return send(res, 409, { error: "busy" });
      await engine.resume(id);
      return send(res, 200, { chat: engine.chat, info: await info() });
    }
    if (req.method === "GET" && p === "/api/export") {
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="${engine.chat.id}.md"` });
      return res.end(chatToMarkdown(engine.chat));
    }
    if (req.method === "POST" && p === "/api/model") {
      if (busy) return send(res, 409, { error: "busy" });
      const b = await readBody(req); await engine.setModel(b.model); return send(res, 200, await info());
    }
    if (req.method === "POST" && p === "/api/system") {
      const b = await readBody(req); await engine.setSystem(b.systemPrompt || ""); return send(res, 200, await info());
    }
    if (req.method === "POST" && p === "/api/temp") {
      const b = await readBody(req); const t = Number(b.temperature);
      if (!(t >= 0 && t <= 2)) return send(res, 400, { error: "temperature must be 0..2" });
      engine.temperature = t; return send(res, 200, await info());
    }
    if (req.method === "POST" && p === "/api/presets") { // save (text) or delete (no text) a user system preset
      const b = await readBody(req); const q = await import("./lib/qol.mjs");
      if (!b.name) return send(res, 400, { error: "name required" });
      if (b.text) q.savePreset(String(b.name), String(b.text)); else q.deletePreset(String(b.name));
      return send(res, 200, await info());
    }
    if (req.method === "POST" && p === "/api/reset") {
      if (busy) return send(res, 409, { error: "busy" });
      await engine.reset(); return send(res, 200, await info());
    }
    if (req.method === "POST" && p === "/api/chat") {
      if (busy) return send(res, 409, { error: "busy" });
      const b = await readBody(req); busy = true;
      const ctl = new AbortController(); res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
      const emit = sse(res);
      try {
        if (b.temperature != null) engine.temperature = Number(b.temperature);
        const r = await engine.send(String(b.message || ""), { signal: ctl.signal, onToken: (token) => emit({ token }) });
        busy = false;
        emit({ done: true, stats: r.stats, model: engine.modelName, chatId: engine.chat.id, skippedFiles: r.skippedFiles,
          fellBackFrom: r.fellBackFrom, fallbackReason: r.fallbackReason });
      } catch (e) { busy = false; emit({ error: String(e?.message || e) }); }
      return res.end();
    }
    if (req.method === "POST" && p === "/api/combine") {
      if (busy) return send(res, 409, { error: "busy" });
      const b = await readBody(req); busy = true;
      const ctl = new AbortController(); res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
      const emit = sse(res);
      try {
        const r = await engine.combine(b.brain || null, { signal: ctl.signal, onToken: (token) => emit({ token }) });
        busy = false; emit({ done: true, stats: r.stats, model: "⊕ combined by " + r.model, from: r.from });
      } catch (e) { busy = false; emit({ error: String(e?.message || e) }); }
      return res.end();
    }
    if (req.method === "POST" && p === "/api/compare") {
      if (busy) return send(res, 409, { error: "busy" });
      const b = await readBody(req); busy = true;
      const ctl = new AbortController(); res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
      const emit = sse(res);
      try {
        const { results } = await engine.compare(b.targets || [], String(b.message || ""), {
          mode: b.mode === "sequential" ? "sequential" : "simultaneous", signal: ctl.signal,
          onLanes: (names) => emit({ lanes: names }),
          onEvent: (ev) => ev.token ? emit({ lane: ev.lane, token: ev.token }) : emit({ lane: ev.lane, done: true, result: ev.result }),
        });
        busy = false;
        emit({ allDone: true, results, chatId: engine.chat.id });
      } catch (e) { busy = false; emit({ error: String(e?.message || e) }); }
      return res.end();
    }
    // ---- OpenAI-compatible ----
    if (req.method === "GET" && p === "/v1/models") {
      return send(res, 200, { object: "list", data: (await engine.brains()).map((id) => ({ id, object: "model", owned_by: "convey" })) });
    }
    if (req.method === "POST" && p === "/v1/chat/completions") {
      const b = await readBody(req);
      const { resolveTargets, runLane } = await import("./lib/lanes.mjs");
      // no model named → the current chat brain itself (its lane object; display names don't re-resolve)
      const [lane] = b.model && b.model !== "default" ? await resolveTargets([b.model])
        : engine.lane ? [engine.lane] : await resolveTargets([engine.modelPath]);
      const msgs = b.messages || [];
      const system = msgs.filter((m) => m.role === "system").map((m) => m.content).join("\n") || engine.systemPrompt;
      const convo = msgs.filter((m) => m.role !== "system");
      const prompt = lastUserText(convo);
      const history = convo.slice(0, -1).map((m) => ({ role: m.role, content: m.content }));
      const ctl = new AbortController(); res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
      const ctx = { pool: engine.pool, systemPrompt: system, temperature: b.temperature ?? engine.temperature,
        maxTokens: b.max_tokens ?? engine.maxTokens, signal: ctl.signal, history: lane.kind === "openai" ? history : [] };
      const id = "chatcmpl-" + Date.now().toString(36), created = Math.floor(Date.now() / 1000);
      const usePrompt = lane.kind === "openai" || !history.length ? prompt
        : history.map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.content}`).join("\n\n") + `\n\nUser: ${prompt}`;
      if (b.stream) {
        const emit = sse(res);
        const r = await runLane(lane, usePrompt, ctx, (t) => emit({ id, object: "chat.completion.chunk", created, model: lane.name, choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }));
        if (r.error) emit({ error: { message: r.error } });
        emit({ id, object: "chat.completion.chunk", created, model: lane.name, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        res.write("data: [DONE]\n\n"); return res.end();
      }
      const r = await runLane(lane, usePrompt, ctx);
      if (r.error) return send(res, 502, { error: { message: r.error } });
      return send(res, 200, { id, object: "chat.completion", created, model: lane.name,
        choices: [{ index: 0, message: { role: "assistant", content: r.text }, finish_reason: "stop" }],
        usage: { completion_tokens: r.tokens } });
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    busy = false;
    if (!res.headersSent) send(res, 500, { error: String(e?.message || e) }); else res.end();
  }
});

const want = args.port ?? 3456;
server.on("error", (e) => {
  if (e.code === "EADDRINUSE" && args.port == null) { console.error(`port ${want} busy — using a free port`); server.listen(0, HOST); }
  else { console.error(e.message); process.exit(1); }
});
server.on("listening", () => {
  const url = `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${server.address().port}`;
  console.log(`Convey chat on ${url}  (brain: ${engine.modelName})`);
  if (args.open) openBrowser(url);
});
server.listen(want, HOST);
const stop = async () => { server.close(); await engine.dispose(); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
