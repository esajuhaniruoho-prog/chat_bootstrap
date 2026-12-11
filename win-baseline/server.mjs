import http from "http";
import fs from "fs/promises";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { getLlama, LlamaChatSession, LlamaLogLevel } from "node-llama-cpp";
import { ChatStore } from "./lib/chat-store.mjs";
import { SYSTEM_PRESETS, exportSessionMarkdown, formatSessionMarkdown } from "./lib/qol.mjs";
import {
    buildPromptOptions,
    createModelPool,
    createRemoteChatSession,
    discoverRemoteEndpoints,
    fitPromptToContext,
    formatCliHelp,
    listModelsBySize,
    parseCommonArgs,
    parseRemoteTarget,
    resolveCompareTargets,
    resolveEffectiveCompareMode,
    resolveModelPath,
    resolveRemoteTargetModel,
    runCompareLanes
} from "./lib/runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, "public", "index.html");
const MARKED_ESM_PATH = path.join(__dirname, "node_modules", "marked", "lib", "marked.esm.js");
const LATEX_MATH_PATH = path.join(__dirname, "lib", "latex-math.mjs");

function openBrowser(url) {
    if (process.platform === "win32") {
        spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
        spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
        spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
}

async function readJsonBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body)
    });
    res.end(body);
}

function listenWithFallback(server, port, host, explicitPort) {
    return new Promise((resolve, reject) => {
        const onError = (err) => {
            if (err?.code === "EADDRINUSE" && !explicitPort && port !== 0) {
                server.listen(0, host);
                return;
            }
            reject(err);
        };
        server.once("error", onError);
        server.listen(port, host, () => {
            server.off("error", onError);
            resolve(server.address());
        });
    });
}

async function main() {
    const rawArgs = process.argv.slice(2);
    const explicitPort = rawArgs.includes("--port");
    const opts = parseCommonArgs(rawArgs, __dirname);
    if (opts.help) {
        console.log(formatCliHelp("server"));
        return;
    }
    const store = new ChatStore(opts.chatsDir);
    let promptOpts = buildPromptOptions(opts);

    const [indexHtml, markedJs, latexMathJs] = await Promise.all([
        fs.readFile(INDEX_HTML_PATH, "utf8"),
        fs.readFile(MARKED_ESM_PATH, "utf8"),
        fs.readFile(LATEX_MATH_PATH, "utf8")
    ]);

    let llama = null;
    let pool = null;
    let gpuBackendName = "cpu";
    const ensureLocalPool = async () => {
        if (pool) return { llama, pool, backend: gpuBackendName };
        llama = await getLlama({
            ...(opts.cpu ? { gpu: false } : {}),
            logLevel: LlamaLogLevel.error
        });
        gpuBackendName = llama.gpu || "cpu";
        pool = createModelPool(llama, opts.contextSize);
        return { llama, pool, backend: gpuBackendName };
    };

    let modelPath = null;
    let modelName = "";
    let displayName = "";
    let backend = "cpu";
    let primary = null;
    let activeRemote = null;
    let session = null;

    const switchLoadedModel = async (found, systemPrompt = opts.systemPrompt) => {
        const local = await ensureLocalPool();
        const loaded = await local.pool.ensureLoaded(found.path);
        modelPath = found.path;
        modelName = found.name;
        displayName = found.displayName;
        backend = local.backend;
        primary = loaded;
        activeRemote = null;
        loaded.sequence.eraseContextTokenRanges([{ start: 0, end: loaded.sequence.nextTokenIndex }]);
        if (session) session.dispose({ disposeSequence: false });
        session = new LlamaChatSession({
            contextSequence: loaded.sequence,
            systemPrompt
        });
    };

    const switchRemoteModel = async (spec, systemPrompt = opts.systemPrompt) => {
        const parsed = parseRemoteTarget(spec, opts.apiKey);
        const resolved = await resolveRemoteTargetModel(parsed);
        if (session) session.dispose({ disposeSequence: false });
        modelPath = null;
        modelName = resolved.name;
        displayName = resolved.displayName;
        backend = "remote";
        primary = null;
        activeRemote = resolved;
        session = createRemoteChatSession({ target: resolved, systemPrompt });
    };

    if (opts.remote) {
        await switchRemoteModel(opts.remote);
    } else if (opts.modelPath) {
        await switchLoadedModel({ path: opts.modelPath, name: path.basename(opts.modelPath), displayName: path.basename(opts.modelPath).replace(/\.gguf$/i, "") });
    } else {
        const localModels = await listModelsBySize(opts.modelsDir);
        if (localModels.length > 0) {
            const newestPath = await resolveModelPath(null, opts.modelsDir);
            const newestName = path.basename(newestPath);
            await switchLoadedModel({ path: newestPath, name: newestName, displayName: newestName.replace(/\.gguf$/i, "") });
        } else {
            const discovered = await discoverRemoteEndpoints();
            if (discovered.length > 0) {
                await switchRemoteModel(discovered[0]);
            } else {
                throw new Error(`No .gguf files found in ${opts.modelsDir} and no local OpenAI server detected. Run: npm run setup   or pass --remote <url|model>.`);
            }
        }
    }

    let currentDoc = store.createSession(activeRemote ? activeRemote.model : modelName, opts.systemPrompt);
    if (activeRemote) currentDoc.remoteUrl = activeRemote.baseUrl;
    let activeAbort = null;
    let busy = false;

    const activateSession = async (id) => {
        const loaded = await store.loadSession(id);
        if (loaded.remoteUrl) {
            await switchRemoteModel({ url: loaded.remoteUrl, model: loaded.model, apiKey: opts.apiKey }, loaded.systemPrompt || opts.systemPrompt);
        } else if (loaded.model && loaded.model !== modelName) {
            const available = await listModelsBySize(opts.modelsDir);
            const match = available.find((m) => m.name === loaded.model || m.displayName === loaded.model);
            if (match) {
                await switchLoadedModel(match, loaded.systemPrompt || opts.systemPrompt);
            }
        }
        session.resetChatHistory();
        if (loaded.chatHistory) {
            session.setChatHistory(loaded.chatHistory);
        }
        currentDoc = loaded;
        return loaded;
    };

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

        try {
            if (req.method === "GET" && url.pathname === "/") {
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(indexHtml);
                return;
            }

            if (req.method === "GET" && url.pathname === "/vendor/marked.esm.js") {
                res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
                res.end(markedJs);
                return;
            }

            if (req.method === "GET" && url.pathname === "/vendor/latex-math.mjs") {
                res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
                res.end(latexMathJs);
                return;
            }

            if (req.method === "GET" && url.pathname === "/api/info") {
                const [availableLocal, availableRemote, promptHistory] = await Promise.all([
                    listModelsBySize(opts.modelsDir),
                    discoverRemoteEndpoints(),
                    store.getRecentUserPrompts(80)
                ]);
                const allModels = [
                    ...availableLocal.map((m) => ({
                        kind: "local",
                        name: m.name,
                        displayName: m.displayName,
                        sizeBytes: m.sizeBytes
                    })),
                    ...availableRemote.map((r) => ({
                        kind: "remote",
                        name: r.name,
                        displayName: r.displayName,
                        url: r.baseUrl,
                        model: r.model
                    }))
                ];
                if (activeRemote && !allModels.some((m) => m.name === activeRemote.name)) {
                    allModels.push({
                        kind: "remote",
                        name: activeRemote.name,
                        displayName: activeRemote.displayName,
                        url: activeRemote.baseUrl,
                        model: activeRemote.model
                    });
                }
                sendJson(res, 200, {
                    model: modelName,
                    displayName,
                    backend,
                    temperature: promptOpts.temperature,
                    systemPrompt: opts.systemPrompt,
                    systemPresets: SYSTEM_PRESETS,
                    contextUsed: primary?.sequence?.nextTokenIndex || 0,
                    contextSize: primary?.sequence?.contextSize || opts.contextSize,
                    activeSessionId: currentDoc.id,
                    promptHistory,
                    availableModels: allModels
                });
                return;
            }

            if (req.method === "GET" && url.pathname === "/api/chats") {
                const sessions = await store.listSessions();
                sendJson(res, 200, { sessions, activeSessionId: currentDoc.id });
                return;
            }

            if (req.method === "GET" && url.pathname === "/api/export") {
                const markdown = formatSessionMarkdown(currentDoc);
                if (url.searchParams.get("save") === "1") {
                    await exportSessionMarkdown(currentDoc, opts.chatsDir);
                }
                res.writeHead(200, {
                    "Content-Type": "text/markdown; charset=utf-8",
                    "Content-Disposition": `attachment; filename="${currentDoc.id}.md"`
                });
                res.end(markdown);
                return;
            }

            if (url.pathname.startsWith("/api/chats/")) {
                const id = decodeURIComponent(url.pathname.slice("/api/chats/".length));
                if (req.method === "GET") {
                    if (busy) {
                        sendJson(res, 409, { error: "Generation in progress" });
                        return;
                    }
                    const loaded = await activateSession(id);
                    sendJson(res, 200, {
                        session: {
                            id: loaded.id,
                            title: loaded.title,
                            model: loaded.model,
                            messages: loaded.messages || []
                        },
                        activeModel: modelName,
                        displayName
                    });
                    return;
                }
                if (req.method === "DELETE") {
                    if (busy) {
                        sendJson(res, 409, { error: "Generation in progress" });
                        return;
                    }
                    await store.deleteSession(id);
                    if (currentDoc.id === id) {
                        session.resetChatHistory();
                        currentDoc = store.createSession(modelName, opts.systemPrompt);
                    }
                    sendJson(res, 200, { ok: true, activeSessionId: currentDoc.id });
                    return;
                }
            }

            if (req.method === "POST" && url.pathname === "/api/reset") {
                if (activeAbort) activeAbort.abort();
                session.resetChatHistory();
                currentDoc = store.createSession(modelName, opts.systemPrompt);
                sendJson(res, 200, { ok: true, id: currentDoc.id });
                return;
            }

            if (req.method === "POST" && url.pathname === "/api/model") {
                if (busy) {
                    sendJson(res, 409, { error: "Generation in progress" });
                    return;
                }
                const body = await readJsonBody(req);
                const requested = typeof body.model === "string" ? body.model.trim() : "";
                if (body.url || /^remote:/i.test(requested)) {
                    const spec = body.url
                        ? { url: body.url, model: requested || "default", apiKey: body.apiKey || opts.apiKey }
                        : requested.slice(7);
                    await switchRemoteModel(spec);
                    if (currentDoc.messages.length === 0) {
                        currentDoc.model = activeRemote.model;
                        currentDoc.remoteUrl = activeRemote.baseUrl;
                    } else {
                        currentDoc = store.createSession(activeRemote.model, opts.systemPrompt);
                        currentDoc.remoteUrl = activeRemote.baseUrl;
                    }
                    sendJson(res, 200, {
                        model: modelName,
                        displayName,
                        backend,
                        contextUsed: 0,
                        contextSize: opts.contextSize,
                        activeSessionId: currentDoc.id
                    });
                    return;
                }
                if (!requested) {
                    sendJson(res, 400, { error: "Model name is required" });
                    return;
                }
                const available = await listModelsBySize(opts.modelsDir);
                const lowerReq = requested.toLowerCase();
                const found =
                    available.find((m) => m.name === requested || m.displayName === requested) ||
                    available.find((m) => m.name.toLowerCase().includes(lowerReq));
                if (!found) {
                    sendJson(res, 404, { error: `Model not found: ${requested}` });
                    return;
                }
                await switchLoadedModel(found);
                if (currentDoc.messages.length === 0) {
                    currentDoc.model = modelName;
                    delete currentDoc.remoteUrl;
                } else {
                    currentDoc = store.createSession(modelName, opts.systemPrompt);
                }
                sendJson(res, 200, {
                    model: modelName,
                    displayName,
                    backend,
                    contextUsed: primary?.sequence?.nextTokenIndex || 0,
                    contextSize: primary?.sequence?.contextSize || opts.contextSize,
                    activeSessionId: currentDoc.id
                });
                return;
            }

            if (req.method === "POST" && url.pathname === "/api/temp") {
                if (busy) {
                    sendJson(res, 409, { error: "Generation in progress" });
                    return;
                }
                const body = await readJsonBody(req);
                const val = Number(body.temperature);
                if (Number.isNaN(val) || val < 0 || val > 2) {
                    sendJson(res, 400, { error: "Temperature must be between 0 and 2" });
                    return;
                }
                opts.temperature = val;
                promptOpts = buildPromptOptions(opts);
                sendJson(res, 200, { temperature: promptOpts.temperature });
                return;
            }

            if (req.method === "POST" && url.pathname === "/api/system") {
                if (busy) {
                    sendJson(res, 409, { error: "Generation in progress" });
                    return;
                }
                const body = await readJsonBody(req);
                const nextSystem = typeof body.systemPrompt === "string" ? body.systemPrompt.trim() : "";
                if (!nextSystem) {
                    sendJson(res, 400, { error: "systemPrompt is required" });
                    return;
                }
                opts.systemPrompt = nextSystem;
                if (activeRemote) {
                    await switchRemoteModel(activeRemote, opts.systemPrompt);
                } else {
                    primary.sequence.eraseContextTokenRanges([{ start: 0, end: primary.sequence.nextTokenIndex }]);
                    session.dispose({ disposeSequence: false });
                    session = new LlamaChatSession({
                        contextSequence: primary.sequence,
                        systemPrompt: opts.systemPrompt
                    });
                }
                currentDoc = store.createSession(activeRemote ? activeRemote.model : modelName, opts.systemPrompt);
                if (activeRemote) currentDoc.remoteUrl = activeRemote.baseUrl;
                sendJson(res, 200, {
                    systemPrompt: opts.systemPrompt,
                    activeSessionId: currentDoc.id,
                    contextUsed: 0,
                    contextSize: primary?.sequence?.contextSize || opts.contextSize
                });
                return;
            }

            if (req.method === "GET" && url.pathname === "/v1/models") {
                const availableModels = await listModelsBySize(opts.modelsDir);
                sendJson(res, 200, {
                    object: "list",
                    data: availableModels.map((m) => ({
                        id: m.name,
                        object: "model",
                        owned_by: "local"
                    }))
                });
                return;
            }

            if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
                if (busy) {
                    sendJson(res, 409, { error: { message: "Generation already in progress" } });
                    return;
                }
                const body = await readJsonBody(req);
                const reqMessages = Array.isArray(body.messages) ? body.messages : [];
                const sysMsg = reqMessages.find((m) => m.role === "system")?.content || opts.systemPrompt;
                const lastUser = [...reqMessages].reverse().find((m) => m.role === "user")?.content;
                const promptText = typeof lastUser === "string" ? lastUser.trim() : "";
                if (!promptText) {
                    sendJson(res, 400, { error: { message: "User message is required" } });
                    return;
                }

                const available = await listModelsBySize(opts.modelsDir);
                const requestedModel = typeof body.model === "string" ? body.model : modelName;
                const found = available.find((m) => m.name === requestedModel || m.displayName === requestedModel) || { path: modelPath, name: modelName };
                const entry = await pool.ensureLoaded(found.path);

                entry.sequence.eraseContextTokenRanges([{ start: 0, end: entry.sequence.nextTokenIndex }]);
                const oaiSession = new LlamaChatSession({
                    contextSequence: entry.sequence,
                    systemPrompt: sysMsg
                });

                const abortController = new AbortController();
                activeAbort = abortController;
                busy = true;
                req.on("close", () => {
                    if (!res.writableEnded) abortController.abort();
                });

                const callOpts = {
                    ...promptOpts,
                    ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
                    ...(typeof body.max_tokens === "number" ? { maxTokens: body.max_tokens } : {}),
                    signal: abortController.signal,
                    stopOnAbortSignal: true
                };
                const completionId = `chatcmpl-${Date.now()}`;

                if (body.stream) {
                    res.writeHead(200, {
                        "Content-Type": "text/event-stream; charset=utf-8",
                        "Cache-Control": "no-cache, no-transform",
                        Connection: "keep-alive"
                    });
                    let streamErr = null;
                    try {
                        await oaiSession.prompt(promptText, {
                            ...callOpts,
                            onTextChunk(chunk) {
                                if (!res.writableEnded) {
                                    res.write(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", model: entry.name, choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] })}\n\n`);
                                }
                            }
                        });
                    } catch (err) {
                        streamErr = err;
                    } finally {
                        oaiSession.dispose({ disposeSequence: false });
                        busy = false;
                        activeAbort = null;
                        if (!res.writableEnded) {
                            if (streamErr && streamErr?.name !== "AbortError") {
                                res.write(`data: ${JSON.stringify({ error: { message: streamErr?.message || "Generation failed" } })}\n\n`);
                            } else {
                                res.write(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", model: entry.name, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
                            }
                            res.write("data: [DONE]\n\n");
                            res.end();
                        }
                    }
                    return;
                }

                try {
                    const reply = await oaiSession.prompt(promptText, callOpts);
                    oaiSession.dispose({ disposeSequence: false });
                    busy = false;
                    activeAbort = null;
                    sendJson(res, 200, {
                        id: completionId,
                        object: "chat.completion",
                        model: entry.name,
                        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }]
                    });
                } finally {
                    if (busy) {
                        oaiSession.dispose({ disposeSequence: false });
                        busy = false;
                        activeAbort = null;
                    }
                }
                return;
            }

            if (req.method === "POST" && url.pathname === "/api/compare") {
                if (busy) {
                    sendJson(res, 409, { error: "Generation already in progress" });
                    return;
                }

                const { message, mode = "simultaneous", targets: requestedTargets, models: requestedModels } = await readJsonBody(req);
                const promptText = typeof message === "string" ? message.trim() : "";
                if (!promptText) {
                    sendJson(res, 400, { error: "Message is required" });
                    return;
                }

                const available = await listModelsBySize(opts.modelsDir);
                const targets = resolveCompareTargets(requestedTargets || requestedModels, available);
                const effectiveMode = resolveEffectiveCompareMode(mode, targets);
                if (targets.length < 2) {
                    sendJson(res, 400, { error: "At least 2 compare targets (local GGUFs or remote endpoints) are required." });
                    return;
                }

                res.writeHead(200, {
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "no-cache, no-transform",
                    Connection: "keep-alive"
                });

                const abortController = new AbortController();
                activeAbort = abortController;
                busy = true;

                req.on("close", () => {
                    if (!res.writableEnded) abortController.abort();
                });

                const writeSse = (payload) => {
                    if (!res.writableEnded) {
                        res.write(`data: ${JSON.stringify(payload)}\n\n`);
                    }
                };

                let compareErr = null;
                try {
                    const { pool: comparePool } = targets.some((t) => t.kind !== "remote") ? await ensureLocalPool() : { pool: null };
                    const results = await runCompareLanes({
                        pool: comparePool,
                        targets,
                        promptText,
                        systemPrompt: opts.systemPrompt,
                        promptOpts,
                        mode: effectiveMode,
                        signal: abortController.signal,
                        onLaneEvent(laneIdx, evt) {
                            const { fullText: _ignored, ...clean } = evt;
                            writeSse({ lane: laneIdx, ...clean });
                        }
                    });

                    const now = new Date().toISOString();
                    currentDoc.messages.push({ role: "user", text: promptText, timestamp: now });
                    currentDoc.messages.push({ role: "compare", results, mode: effectiveMode, timestamp: now });
                    await store.saveSession(currentDoc);
                } catch (err) {
                    compareErr = err;
                } finally {
                    busy = false;
                    activeAbort = null;
                    if (compareErr) {
                        writeSse({ error: compareErr?.message || "Compare failed" });
                    } else {
                        writeSse({ allDone: true, mode: effectiveMode, sessionId: currentDoc.id });
                    }
                    if (!res.writableEnded) res.end();
                }
                return;
            }

            if (req.method === "POST" && url.pathname === "/api/chat") {
                if (busy) {
                    sendJson(res, 409, { error: "Generation already in progress" });
                    return;
                }

                const { message, sessionId } = await readJsonBody(req);
                const promptText = typeof message === "string" ? message.trim() : "";
                if (!promptText) {
                    sendJson(res, 400, { error: "Message is required" });
                    return;
                }

                if (sessionId && sessionId !== currentDoc.id) {
                    try {
                        await activateSession(sessionId);
                    } catch {
                        // Continue with current session if requested ID does not exist yet
                    }
                }

                res.writeHead(200, {
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "no-cache, no-transform",
                    Connection: "keep-alive"
                });

                const abortController = new AbortController();
                activeAbort = abortController;
                busy = true;
                let assistantText = "";
                let tokenCount = 0;
                const startMs = Date.now();

                req.on("close", () => {
                    if (!res.writableEnded) abortController.abort();
                });

                let chatErr = null;
                const fitted = primary ? fitPromptToContext(promptText, primary, promptOpts) : { prompt: promptText };
                try {
                    await session.prompt(fitted.prompt, {
                        ...promptOpts,
                        signal: abortController.signal,
                        stopOnAbortSignal: true,
                        onTextChunk(chunk) {
                            assistantText += chunk;
                            tokenCount += 1;
                            if (!res.writableEnded) {
                                res.write(`data: ${JSON.stringify({ token: chunk })}\n\n`);
                            }
                        }
                    });
                } catch (err) {
                    chatErr = err;
                } finally {
                    const elapsedSec = Number(Math.max(0.05, (Date.now() - startMs) / 1000).toFixed(2));
                    const tokPerSec = tokenCount > 0 ? Number((tokenCount / elapsedSec).toFixed(1)) : 0;
                    const now = new Date().toISOString();
                    currentDoc.messages.push({ role: "user", text: promptText, timestamp: now });
                    currentDoc.messages.push({
                        role: "assistant",
                        text: assistantText,
                        stopped: abortController.signal.aborted,
                        timestamp: now
                    });
                    currentDoc.chatHistory = session.getChatHistory();
                    await store.saveSession(currentDoc);
                    busy = false;
                    activeAbort = null;
                    if (!res.writableEnded) {
                        if (chatErr && chatErr?.name !== "AbortError") {
                            res.write(`data: ${JSON.stringify({ error: chatErr?.message || "Generation failed" })}\n\n`);
                        } else {
                            res.write(`data: ${JSON.stringify({
                                done: true,
                                sessionId: currentDoc.id,
                                tokens: tokenCount,
                                tokPerSec,
                                elapsedSec,
                                contextUsed: primary?.sequence?.nextTokenIndex || 0,
                                contextSize: primary?.sequence?.contextSize || opts.contextSize
                            })}\n\n`);
                        }
                        res.end();
                    }
                }
                return;
            }

            sendJson(res, 404, { error: "Not found" });
        } catch (err) {
            if (!res.headersSent) {
                const status = err?.code === "ENOENT" ? 404 : 500;
                sendJson(res, status, { error: err?.message || "Internal server error" });
            } else if (!res.writableEnded) {
                res.end();
            }
        }
    });

    const address = await listenWithFallback(server, opts.port, "127.0.0.1", explicitPort);
    const actualPort = typeof address === "object" && address ? address.port : opts.port;
    const appUrl = `http://127.0.0.1:${actualPort}`;
    console.log(`${modelName} (${backend}) -> ${appUrl}`);
    if (opts.open) openBrowser(appUrl);

    const shutdown = async () => {
        if (activeAbort) activeAbort.abort();
        server.close();
        if (pool) await pool.disposeAll();
        if (llama) await llama.dispose();
        process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
