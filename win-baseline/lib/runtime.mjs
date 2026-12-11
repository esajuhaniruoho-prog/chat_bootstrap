import fs from "fs/promises";
import path from "path";
import { LlamaChatSession } from "node-llama-cpp";

export const DEFAULT_SYSTEM_PROMPT = "You are a helpful, concise assistant.";

export function parseCommonArgs(argv, rootDir) {
    const opts = {
        help: false,
        modelPath: null,
        remote: process.env.OPENAI_BASE_URL || null,
        apiKey: process.env.OPENAI_API_KEY || "",
        modelsDir: path.join(rootDir, "models"),
        chatsDir: path.join(rootDir, "chats"),
        port: Number(process.env.PORT) || 3456,
        cpu: false,
        open: false,
        color: false,
        once: null,
        resume: null,
        contextSize: 8192,
        temperature: 0.6,
        maxTokens: 1024,
        systemPrompt: DEFAULT_SYSTEM_PROMPT
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") opts.help = true;
        else if (arg === "--model" && argv[i + 1]) opts.modelPath = path.resolve(argv[++i]);
        else if (arg === "--remote" && argv[i + 1]) opts.remote = argv[++i];
        else if (arg === "--api-key" && argv[i + 1]) opts.apiKey = argv[++i];
        else if (arg === "--port" && argv[i + 1]) opts.port = Number(argv[++i]) || 3456;
        else if (arg === "--cpu") opts.cpu = true;
        else if (arg === "--open") opts.open = true;
        else if (arg === "--color") opts.color = true;
        else if (arg === "--once" && argv[i + 1]) opts.once = argv[++i];
        else if (arg === "--context-size" && argv[i + 1]) opts.contextSize = Number(argv[++i]) || 8192;
        else if (arg === "--temperature" && argv[i + 1]) {
            const parsed = Number(argv[++i]);
            if (!Number.isNaN(parsed) && parsed >= 0) opts.temperature = parsed;
        } else if (arg === "--max-tokens" && argv[i + 1]) {
            const parsed = Number(argv[++i]);
            if (!Number.isNaN(parsed) && parsed > 0) opts.maxTokens = parsed;
        } else if (arg === "--system" && argv[i + 1]) opts.systemPrompt = argv[++i];
        else if (arg === "--resume") {
            const next = argv[i + 1];
            if (next && !next.startsWith("--")) opts.resume = argv[++i];
            else opts.resume = "latest";
        }
    }

    return opts;
}

export function formatCliHelp(entry) {
    if (entry === "server") {
        return [
            "Usage: node server.mjs [options]",
            "",
            "Options:",
            "  --model <path>         Path to a .gguf model file (defaults to newest in models/)",
            "  --remote <url|model>   Use an OpenAI-compatible API as the active chat backend",
            "  --api-key <key>        Bearer API key for remote endpoints (or OPENAI_API_KEY)",
            "  --port <n>             HTTP port (default: 3456)",
            "  --open                 Open browser UI on startup",
            "  --cpu                  Force CPU inference (disable GPU offload)",
            "  --context-size <n>     Context window size (default: 8192)",
            "  --temperature <n>      Sampling temperature (default: 0.6)",
            "  --max-tokens <n>       Max output tokens per turn (default: 1024)",
            "  --system \"<prompt>\"    System prompt override",
            "  -h, --help             Show this help message"
        ].join("\n");
    }
    return [
        "Usage: node chat.mjs [options]",
        "",
        "Options:",
        "  --resume [id]          Resume latest chat or specific session ID from chats/",
        "  --model <path>         Path to a .gguf model file (defaults to session or newest)",
        "  --remote <url|model>   Use an OpenAI-compatible API (e.g. http://127.0.0.1:11434/v1|qwen2.5:7b)",
        "  --api-key <key>        Bearer API key for remote endpoints (or OPENAI_API_KEY)",
        "  --cpu                  Force CPU inference (disable GPU offload)",
        "  --once \"<prompt>\"      Run a single prompt headlessly and exit (not saved)",
        "  --color                Force ANSI colors in headless/piped output",
        "  --context-size <n>     Context window size (default: 8192)",
        "  --temperature <n>      Sampling temperature (default: 0.6)",
        "  --max-tokens <n>       Max output tokens per turn (default: 1024)",
        "  --system \"<prompt>\"    System prompt override",
        "  -h, --help             Show this help message",
        "",
        "In-chat commands: /clear · /compare · /history · /model · /remote · /system · /temp · /copy · /print · quit"
    ].join("\n");
}

export async function listModelsBySize(modelsDir) {
    try {
        const entries = await fs.readdir(modelsDir, { withFileTypes: true });
        const list = [];
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".gguf")) continue;
            const fullPath = path.join(modelsDir, entry.name);
            const stat = await fs.stat(fullPath);
            list.push({
                kind: "local",
                name: entry.name,
                displayName: entry.name.replace(/\.gguf$/i, ""),
                sizeBytes: stat.size,
                mtimeMs: stat.mtimeMs,
                path: fullPath
            });
        }
        list.sort((a, b) => a.sizeBytes - b.sizeBytes);
        return list;
    } catch {
        return [];
    }
}

/**
 * Resolves the model GGUF path from --model or auto-discovers the newest
 * .gguf file in models/.
 */
export async function resolveModelPath(explicitPath, modelsDir) {
    if (explicitPath) return explicitPath;
    const candidates = await listModelsBySize(modelsDir);
    if (candidates.length === 0) {
        throw new Error(`No .gguf files found in ${modelsDir}. Download a model or pass --model <path>.`);
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0].path;
}

export function buildPromptOptions(opts) {
    return {
        temperature: opts.temperature,
        minP: 0.05,
        topP: 0.9,
        maxTokens: opts.maxTokens,
        dryRepeatPenalty: { strength: 0.8 }
    };
}

const FILE_BLOCK_RE = /<file path="([^"\r\n]+)"([^>]*)>\n([\s\S]*?)\n<\/file>/g;

/**
 * Ensures an expanded prompt (with attached files) fits inside the model's
 * remaining context window so node-llama-cpp's contextShift never discards
 * the user's question when a large text file is attached.
 */
export function fitPromptToContext(promptText, entry, promptOpts, { erased = false } = {}) {
    const model = entry?.model;
    const seq = entry?.sequence;
    if (!model || typeof model.tokenize !== "function" || !seq) {
        return { prompt: promptText, trimmed: false };
    }

    const contextSize = seq.contextSize || 8192;
    const usedTokens = erased ? 0 : (seq.nextTokenIndex || 0);
    const outputReserve = Math.min(promptOpts?.maxTokens || 1024, Math.floor(contextSize / 3));
    const shiftMargin = Math.max(128, Math.floor(contextSize / 10) + 128);
    const budget = Math.max(384, contextSize - usedTokens - outputReserve - shiftMargin);

    if (model.tokenize(promptText).length <= budget) {
        return { prompt: promptText, trimmed: false };
    }

    const blocks = [...promptText.matchAll(FILE_BLOCK_RE)];
    if (blocks.length > 0) {
        const prefix = promptText.slice(0, blocks[0].index).trimEnd();
        const canGrow = typeof model.trainContextSize !== "number" || model.trainContextSize <= 0 || model.trainContextSize > contextSize;
        const noticeFor = (origLen) =>
            `\n... [truncated from ${origLen} chars to fit ${budget}-token context${canGrow ? "; use --context-size 16384 for more" : " limit"}]`;

        const buildCandidate = (ratio) => {
            const renderedBlocks = blocks.map((m) => {
                const body = m[3];
                const keep = Math.max(120, Math.floor(body.length * ratio));
                const nextBody = keep < body.length ? body.slice(0, keep) + noticeFor(body.length) : body;
                return `<file path="${m[1]}"${m[2]}>\n${nextBody}\n</file>`;
            });
            return `${prefix}\n\n${renderedBlocks.join("\n\n")}`;
        };

        let lo = 0.01;
        let hi = 1.0;
        let best = buildCandidate(lo);
        for (let iter = 0; iter < 8; iter++) {
            const mid = (lo + hi) / 2;
            const cand = buildCandidate(mid);
            if (model.tokenize(cand).length <= budget) {
                best = cand;
                lo = mid;
            } else {
                hi = mid;
            }
        }
        return { prompt: best, trimmed: true, budget, contextSize };
    }

    if (typeof model.detokenize === "function") {
        const sliced = model.detokenize(model.tokenize(promptText).slice(0, budget));
        return {
            prompt: `${sliced}\n\n[truncated to fit ${budget}-token context]`,
            trimmed: true,
            budget,
            contextSize
        };
    }

    return { prompt: promptText, trimmed: false };
}

export function clampContextSizeForModel(model, requestedContextSize) {
    const trained = typeof model?.trainContextSize === "number" && model.trainContextSize > 0
        ? model.trainContextSize
        : requestedContextSize;
    return Math.min(requestedContextSize, trained);
}

export function createModelPool(llama, contextSize) {
    const pool = new Map();

    async function loadEntryWithFallback(targetPath) {
        let model = null;
        try {
            model = await llama.loadModel({
                modelPath: targetPath,
                gpuLayers: { fitContext: { contextSize } }
            });
            const effectiveContext = clampContextSizeForModel(model, contextSize);
            const context = await model.createContext({ contextSize: effectiveContext });
            return { model, context };
        } catch (err) {
            if (model) await model.dispose().catch(() => {});
            if (!llama.gpu) throw err;
            // Fall back to CPU RAM when Vulkan VRAM is already occupied
            const cpuModel = await llama.loadModel({
                modelPath: targetPath,
                gpuLayers: 0
            });
            try {
                const effectiveContext = clampContextSizeForModel(cpuModel, contextSize);
                const cpuContext = await cpuModel.createContext({ contextSize: effectiveContext });
                return { model: cpuModel, context: cpuContext };
            } catch (ctxErr) {
                await cpuModel.dispose().catch(() => {});
                throw ctxErr;
            }
        }
    }

    return {
        async ensureLoaded(targetPath) {
            const name = path.basename(targetPath);
            if (pool.has(name)) return pool.get(name);
            const { model, context } = await loadEntryWithFallback(targetPath);
            const sequence = context.getSequence();
            const entry = {
                name,
                displayName: name.replace(/\.gguf$/i, ""),
                model,
                context,
                sequence
            };
            pool.set(name, entry);
            return entry;
        },
        async disposeAll() {
            for (const entry of pool.values()) {
                await entry.context.dispose().catch(() => {});
                await entry.model.dispose().catch(() => {});
            }
            pool.clear();
        }
    };
}

export function resolveCompareTargets(requestedTargets, availableLocal) {
    if (!Array.isArray(requestedTargets) || requestedTargets.length === 0) {
        return availableLocal;
    }

    const resolved = [];
    for (const item of requestedTargets) {
        if (typeof item === "string") {
            const q = item.trim();
            if (!q) continue;
            if (/^https?:\/\//i.test(q)) {
                const [urlPart, modelPart] = q.split("|");
                resolved.push({
                    kind: "remote",
                    endpoint: normalizeChatCompletionsUrl(urlPart),
                    model: modelPart || "default",
                    displayName: modelPart ? `${modelPart} (remote)` : urlPart
                });
                continue;
            }
            const exact = availableLocal.find((m) => m.name === q || m.displayName === q);
            const partial = exact || availableLocal.find((m) => m.name.toLowerCase().includes(q.toLowerCase()));
            if (partial) resolved.push(partial);
        } else if (item && typeof item === "object") {
            if (item.url) {
                const model = item.model || "default";
                resolved.push({
                    kind: "remote",
                    endpoint: normalizeChatCompletionsUrl(item.url),
                    model,
                    apiKey: item.apiKey || "",
                    displayName: item.label || `${model} (remote)`
                });
            } else if (item.name) {
                const found = availableLocal.find((m) => m.name === item.name || m.displayName === item.name);
                if (found) resolved.push(found);
            }
        }
    }

    return resolved;
}

function normalizeChatCompletionsUrl(rawUrl) {
    const trimmed = String(rawUrl).trim().replace(/\/+$/, "");
    if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
    if (/\/v1$/i.test(trimmed)) return `${trimmed}/chat/completions`;
    return `${trimmed}/v1/chat/completions`;
}

function normalizeModelsUrl(rawUrl) {
    return normalizeChatCompletionsUrl(rawUrl).replace(/\/chat\/completions$/i, "/models");
}

export function parseRemoteTarget(spec, defaultApiKey = "") {
    if (typeof spec === "string") {
        const trimmed = spec.trim();
        const pipeIdx = trimmed.indexOf("|");
        const urlPart = pipeIdx >= 0 ? trimmed.slice(0, pipeIdx).trim() : trimmed;
        const modelPart = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : "";
        const model = modelPart || "default";
        return {
            kind: "remote",
            baseUrl: urlPart.replace(/\/+$/, ""),
            endpoint: normalizeChatCompletionsUrl(urlPart),
            model,
            apiKey: defaultApiKey,
            name: `remote:${urlPart}|${model}`,
            displayName: modelPart ? `${modelPart} (remote)` : `${urlPart} (remote)`
        };
    }
    const urlPart = String(spec?.url || spec?.endpoint || "").trim();
    const model = String(spec?.model || "default").trim() || "default";
    return {
        kind: "remote",
        baseUrl: urlPart.replace(/\/+$/, ""),
        endpoint: normalizeChatCompletionsUrl(urlPart),
        model,
        apiKey: spec?.apiKey || defaultApiKey,
        name: `remote:${urlPart}|${model}`,
        displayName: spec?.label || `${model} (remote)`
    };
}

export async function discoverRemoteEndpoints({ timeoutMs = 450 } = {}) {
    const probes = [
        { label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
        { label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
        { label: "Local OpenAI", baseUrl: "http://127.0.0.1:8080/v1" }
    ];
    const discovered = [];
    await Promise.all(
        probes.map(async (p) => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), timeoutMs);
            try {
                const res = await fetch(`${p.baseUrl}/models`, { signal: ac.signal });
                if (!res.ok) return;
                const data = await res.json();
                const ids = Array.isArray(data?.data) ? data.data.map((m) => m?.id).filter(Boolean) : [];
                for (const id of ids.slice(0, 6)) {
                    discovered.push(parseRemoteTarget({ url: p.baseUrl, model: id, label: `${id} (${p.label})` }));
                }
            } catch {
                // Endpoint not running locally
            } finally {
                clearTimeout(timer);
            }
        })
    );
    return discovered;
}

export async function resolveRemoteTargetModel(target) {
    if (target.model && target.model !== "default") return target;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    try {
        const headers = {};
        if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
        const res = await fetch(normalizeModelsUrl(target.endpoint), { headers, signal: ac.signal });
        if (!res.ok) return target;
        const json = await res.json();
        const firstId = json?.data?.[0]?.id;
        if (firstId) {
            return parseRemoteTarget({ url: target.baseUrl || target.endpoint, model: firstId, apiKey: target.apiKey });
        }
    } catch {
        // Keep fallback "default"
    } finally {
        clearTimeout(timer);
    }
    return target;
}

export function resolveEffectiveCompareMode(requestedMode, targets) {
    if (requestedMode === "sequential" || requestedMode === "simultaneous") {
        return requestedMode;
    }
    const list = Array.isArray(targets) ? targets : [];
    const allLocal = list.length > 1 && list.every((t) => t.kind !== "remote");
    return allLocal ? "sequential" : "simultaneous";
}

function historyToOpenAiMessages(history, systemPrompt) {
    const out = [];
    if (systemPrompt) out.push({ role: "system", content: systemPrompt });
    for (const item of history || []) {
        if (!item) continue;
        if (item.type === "system") {
            const text = typeof item.text === "string" ? item.text : "";
            if (text && out.length === 0) out.push({ role: "system", content: text });
        } else if (item.type === "user") {
            const text = typeof item.text === "string" ? item.text : "";
            if (text) out.push({ role: "user", content: text });
        } else if (item.type === "model") {
            const text = Array.isArray(item.response)
                ? item.response.filter((r) => typeof r === "string").join("")
                : String(item.response || "");
            if (text) out.push({ role: "assistant", content: text });
        }
    }
    return out;
}

export function createRemoteChatSession({ target, systemPrompt = DEFAULT_SYSTEM_PROMPT }) {
    let history = systemPrompt ? [{ type: "system", text: systemPrompt }] : [];

    return {
        kind: "remote",
        async prompt(userText, { temperature = 0.6, maxTokens = 1024, signal, onTextChunk } = {}) {
            const messages = [...historyToOpenAiMessages(history, systemPrompt), { role: "user", content: userText }];
            let reply = "";
            await streamRemoteTarget({
                target,
                messages,
                promptOpts: { temperature, maxTokens },
                signal,
                onToken(chunk) {
                    reply += chunk;
                    onTextChunk?.(chunk);
                }
            });
            history.push({ type: "user", text: userText });
            history.push({ type: "model", response: [reply] });
            return reply;
        },
        getChatHistory() {
            return structuredClone(history);
        },
        setChatHistory(nextHistory) {
            history = Array.isArray(nextHistory) ? structuredClone(nextHistory) : [];
        },
        resetChatHistory() {
            history = systemPrompt ? [{ type: "system", text: systemPrompt }] : [];
        },
        dispose() {}
    };
}

async function streamRemoteTarget({ target, promptText, systemPrompt, messages, promptOpts, signal, onToken }) {
    const headers = { "Content-Type": "application/json" };
    if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
    const reqMessages = Array.isArray(messages)
        ? messages
        : [
              ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
              { role: "user", content: promptText }
          ];

    const res = await fetch(target.endpoint, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({
            model: target.model,
            stream: true,
            temperature: promptOpts.temperature,
            max_tokens: promptOpts.maxTokens,
            messages: reqMessages
        })
    });

    if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`);
    }

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("text/event-stream")) {
        const json = await res.json();
        const text = json?.choices?.[0]?.message?.content || "";
        if (text) onToken(text);
        return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const data = line.slice(6).trim();
            if (!data || data === "[DONE]") continue;
            try {
                const parsed = JSON.parse(data);
                const delta = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content;
                if (typeof delta === "string" && delta.length > 0) {
                    onToken(delta);
                }
            } catch {
                // Skip non-JSON SSE keepalives
            }
        }
    }
}

export async function runCompareLanes({
    pool,
    targets,
    promptText,
    systemPrompt,
    promptOpts,
    mode = "auto",
    signal,
    onLaneEvent
}) {
    const effectiveMode = resolveEffectiveCompareMode(mode, targets);
    const prepared = [];
    for (let i = 0; i < targets.length; i++) {
        onLaneEvent?.(i, { model: targets[i].displayName });
    }
    for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (t.kind === "remote") {
            prepared.push({ kind: "remote", target: t, displayName: t.displayName });
        } else {
            onLaneEvent?.(i, { model: t.displayName, status: "loading" });
            const entry = await pool.ensureLoaded(t.path);
            prepared.push({ kind: "local", entry, displayName: entry.displayName });
        }
    }

    const runLane = async (laneIdx) => {
        const item = prepared[laneIdx];
        const startMs = Date.now();
        let tokens = 0;
        let fullText = "";

        onLaneEvent?.(laneIdx, { model: item.displayName, status: "streaming" });
        try {
            if (item.kind === "remote") {
                await streamRemoteTarget({
                    target: item.target,
                    promptText,
                    systemPrompt,
                    promptOpts,
                    signal,
                    onToken(chunk) {
                        tokens += 1;
                        fullText += chunk;
                        onLaneEvent?.(laneIdx, { token: chunk, fullText });
                    }
                });
            } else {
                const { entry } = item;
                entry.sequence.eraseContextTokenRanges([{ start: 0, end: entry.sequence.nextTokenIndex }]);
                const laneSession = new LlamaChatSession({
                    contextSequence: entry.sequence,
                    systemPrompt
                });
                try {
                    const fitted = fitPromptToContext(promptText, entry, promptOpts, { erased: true });
                    await laneSession.prompt(fitted.prompt, {
                        ...promptOpts,
                        signal,
                        stopOnAbortSignal: true,
                        onTextChunk(chunk) {
                            tokens += 1;
                            fullText += chunk;
                            onLaneEvent?.(laneIdx, { token: chunk, fullText });
                        }
                    });
                } finally {
                    laneSession.dispose({ disposeSequence: false });
                }
            }
        } catch (err) {
            if (err?.name !== "AbortError") {
                onLaneEvent?.(laneIdx, { error: err?.message || "Generation failed" });
            }
        }

        const elapsedSec = Number(Math.max(0.05, (Date.now() - startMs) / 1000).toFixed(2));
        const tokPerSec = tokens > 0 ? Number((tokens / elapsedSec).toFixed(1)) : 0;
        onLaneEvent?.(laneIdx, { done: true, tokens, elapsedSec, tokPerSec });

        return {
            model: item.displayName,
            text: fullText,
            tokens,
            elapsedSec,
            tokPerSec,
            stopped: Boolean(signal?.aborted)
        };
    };

    if (effectiveMode === "sequential") {
        const results = [];
        for (let i = 0; i < prepared.length; i++) {
            results.push(await runLane(i));
        }
        return results;
    }

    return Promise.all(prepared.map((_, i) => runLane(i)));
}
