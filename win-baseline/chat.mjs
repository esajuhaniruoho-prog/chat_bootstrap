import path from "path";
import { fileURLToPath } from "url";
import { getLlama, LlamaChatSession, LlamaLogLevel } from "node-llama-cpp";
import { ChatStore } from "./lib/chat-store.mjs";
import { expandAtFiles, exportSessionMarkdown } from "./lib/qol.mjs";
import {
    buildPromptOptions,
    createModelPool,
    fitPromptToContext,
    formatCliHelp,
    listModelsBySize,
    parseCommonArgs,
    resolveCompareTargets,
    resolveModelPath,
    runCompareLanes
} from "./lib/runtime.mjs";
import { renderTerminalMarkdown } from "./lib/terminal-markdown.mjs";
import { startChatTui } from "./lib/tui.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function buildStaticFromDoc(doc, backend) {
    const items = [
        {
            id: `banner_${doc.id}`,
            kind: "banner",
            modelName: doc.model,
            backend,
            sessionId: doc.id
        }
    ];

    const msgs = doc.messages || [];
    for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i];
        if (msg.role === "user") {
            const next = msgs[i + 1];
            if (next && next.role === "compare") {
                items.push({
                    id: `restored_${i}`,
                    kind: "compare",
                    userText: msg.text,
                    attachedFiles: msg.attachedFiles || [],
                    mode: next.mode,
                    results: next.results || []
                });
                i++;
            } else if (next && next.role === "assistant") {
                items.push({
                    id: `restored_${i}`,
                    kind: "turn",
                    userText: msg.text,
                    attachedFiles: msg.attachedFiles || [],
                    assistantText: next.text,
                    stopped: Boolean(next.stopped)
                });
                i++;
            }
        }
    }
    return items;
}

async function runHeadless({ opts, session, store, currentDoc, modelName, backend, promptOpts, activeEntry }) {
    const width = Math.max(40, (process.stdout.columns || 80) - 2);
    const useColor = Boolean(process.stdout.isTTY) || opts.color;

    if (opts.once !== null) {
        const { expandedPrompt } = await expandAtFiles(opts.once, process.cwd());
        const fitted = fitPromptToContext(expandedPrompt, activeEntry, promptOpts);
        const reply = await session.prompt(fitted.prompt, promptOpts);
        console.log(renderTerminalMarkdown(reply, { width, color: useColor }));
        return;
    }

    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const lines = Buffer.concat(chunks).toString("utf8").split(/\r?\n/);
    const EXIT_COMMANDS = new Set(["/exit", "/quit", "exit", "quit"]);

    console.log(`${modelName} (${backend})  [session: ${currentDoc.id}]\n`);
    if (opts.resume && currentDoc.messages.length > 0) {
        for (const msg of currentDoc.messages) {
            if (msg.role === "user") {
                console.log(`You:\n${msg.text}\n`);
            } else if (msg.role === "compare") {
                console.log(`Compare (${msg.mode || "simultaneous"}):`);
                for (const r of msg.results || []) {
                    console.log(`- ${r.model}:\n${renderTerminalMarkdown(r.text || "", { width, color: useColor })}\n`);
                }
            } else if (msg.role === "assistant") {
                console.log(`${modelName}:\n${renderTerminalMarkdown(msg.text, { width, color: useColor })}\n`);
            }
        }
    }

    for (const raw of lines) {
        const userInput = raw.trim();
        if (!userInput) continue;
        if (EXIT_COMMANDS.has(userInput.toLowerCase())) break;

        const { expandedPrompt, attachedFiles } = await expandAtFiles(userInput, process.cwd());
        const fitted = fitPromptToContext(expandedPrompt, activeEntry, promptOpts);
        const reply = await session.prompt(fitted.prompt, promptOpts);
        const now = new Date().toISOString();
        currentDoc.messages.push({ role: "user", text: userInput, attachedFiles, timestamp: now });
        currentDoc.messages.push({ role: "assistant", text: reply, stopped: false, timestamp: now });
        currentDoc.chatHistory = session.getChatHistory();
        await store.saveSession(currentDoc);

        console.log(`You:\n${userInput}\n`);
        console.log(`${modelName}:\n${renderTerminalMarkdown(reply, { width, color: useColor })}\n`);
    }
}

function printResumeHint(doc) {
    if (!doc || !Array.isArray(doc.messages) || doc.messages.length === 0) return;
    console.log(`\nSession saved:      ${doc.id}`);
    console.log(`Resume this chat:   npm run chat:resume -- ${doc.id}   (or: node chat.mjs --resume ${doc.id})`);
    console.log("Resume latest chat: npm run chat:resume");
}

async function main() {
    const opts = parseCommonArgs(process.argv.slice(2), __dirname);
    if (opts.help) {
        console.log(formatCliHelp("chat"));
        return;
    }

    const store = new ChatStore(opts.chatsDir);
    let currentDoc = null;
    if (opts.resume) {
        currentDoc = opts.resume === "latest"
            ? await store.getLatestSession()
            : await store.loadSession(opts.resume);
    }

    let explicitModel = opts.modelPath;
    if (!explicitModel && currentDoc?.model) {
        const available = await listModelsBySize(opts.modelsDir);
        const match = available.find((m) => m.name === currentDoc.model || m.displayName === currentDoc.model);
        if (match) explicitModel = match.path;
    }

    let modelPath = await resolveModelPath(explicitModel, opts.modelsDir);
    let modelName = path.basename(modelPath);
    let promptOpts = buildPromptOptions(opts);

    const llama = await getLlama({
        ...(opts.cpu ? { gpu: false } : {}),
        logLevel: LlamaLogLevel.error
    });
    const backend = llama.gpu || "cpu";
    const pool = createModelPool(llama, opts.contextSize);

    let activeEntry = await pool.ensureLoaded(modelPath);
    let session = new LlamaChatSession({
        contextSequence: activeEntry.sequence,
        systemPrompt: opts.systemPrompt
    });

    if (currentDoc?.chatHistory) {
        session.setChatHistory(currentDoc.chatHistory);
    }
    if (!currentDoc) {
        currentDoc = store.createSession(modelName, opts.systemPrompt);
    }
    const crossSessionPrompts = await store.getRecentUserPrompts(100);

    const isHeadless = opts.once !== null || !process.stdin.isTTY || !process.stdout.isTTY;
    if (isHeadless) {
        try {
            await runHeadless({ opts, session, store, currentDoc, modelName, backend, promptOpts, activeEntry });
            if (opts.once === null) printResumeHint(currentDoc);
        } finally {
            await pool.disposeAll();
            await llama.dispose();
        }
        return;
    }

    const controller = {
        modelsDir: opts.modelsDir,
        workDir: process.cwd(),
        getInfo() {
            return {
                modelName,
                displayName: modelName.replace(/\.gguf$/i, ""),
                backend,
                sessionId: currentDoc.id,
                temperature: promptOpts.temperature,
                contextUsed: activeEntry.sequence.nextTokenIndex || 0,
                contextSize: activeEntry.sequence.contextSize || opts.contextSize
            };
        },
        getInitialStaticItems() {
            return buildStaticFromDoc(currentDoc, backend);
        },
        getInitialPromptHistory() {
            const currentPrompts = currentDoc.messages
                .filter((m) => m.role === "user" && m.text)
                .map((m) => m.text)
                .reverse();
            const merged = [];
            const seen = new Set();
            for (const p of [...currentPrompts, ...crossSessionPrompts]) {
                if (!seen.has(p)) {
                    seen.add(p);
                    merged.push(p);
                    if (merged.length >= 100) break;
                }
            }
            return merged;
        },
        getLastAssistantText() {
            for (let i = currentDoc.messages.length - 1; i >= 0; i--) {
                const msg = currentDoc.messages[i];
                if (msg.role === "assistant" && msg.text) {
                    return msg.text;
                }
                if (msg.role === "compare" && Array.isArray(msg.results) && msg.results.length > 0) {
                    return msg.results.map((r) => `## ${r.model}\n\n${r.text || ""}`).join("\n\n");
                }
            }
            return "";
        },
        async listSessions() {
            return store.listSessions();
        },
        async loadSession(id) {
            const loaded = await store.loadSession(id);
            if (loaded.model && loaded.model !== modelName) {
                const available = await listModelsBySize(opts.modelsDir);
                const match = available.find((m) => m.name === loaded.model || m.displayName === loaded.model);
                if (match) {
                    session.dispose({ disposeSequence: false });
                    activeEntry = await pool.ensureLoaded(match.path);
                    modelPath = match.path;
                    modelName = match.name;
                    activeEntry.sequence.eraseContextTokenRanges([{ start: 0, end: activeEntry.sequence.nextTokenIndex }]);
                    session = new LlamaChatSession({
                        contextSequence: activeEntry.sequence,
                        systemPrompt: opts.systemPrompt
                    });
                }
            }
            session.resetChatHistory();
            if (loaded.chatHistory) session.setChatHistory(loaded.chatHistory);
            currentDoc = loaded;
            return {
                info: controller.getInfo(),
                staticItems: buildStaticFromDoc(currentDoc, backend),
                promptHistory: controller.getInitialPromptHistory()
            };
        },
        async deleteSession(id) {
            await store.deleteSession(id);
            if (currentDoc.id === id) {
                session.resetChatHistory();
                currentDoc = store.createSession(modelName, opts.systemPrompt);
            }
            return controller.getInfo();
        },
        async resetSession() {
            session.resetChatHistory();
            currentDoc = store.createSession(modelName, opts.systemPrompt);
            return controller.getInfo();
        },
        async setSystemPrompt(nextSystem) {
            opts.systemPrompt = nextSystem;
            session.dispose({ disposeSequence: false });
            activeEntry.sequence.eraseContextTokenRanges([{ start: 0, end: activeEntry.sequence.nextTokenIndex }]);
            session = new LlamaChatSession({
                contextSequence: activeEntry.sequence,
                systemPrompt: opts.systemPrompt
            });
            currentDoc = store.createSession(modelName, opts.systemPrompt);
            return controller.getInfo();
        },
        setTemperature(nextTemp) {
            opts.temperature = nextTemp;
            promptOpts = buildPromptOptions(opts);
            return controller.getInfo();
        },
        async exportCurrentSession() {
            return exportSessionMarkdown(currentDoc, opts.chatsDir);
        },
        async switchModel(nextPath) {
            session.dispose({ disposeSequence: false });
            activeEntry = await pool.ensureLoaded(nextPath);
            modelPath = nextPath;
            modelName = path.basename(modelPath);
            activeEntry.sequence.eraseContextTokenRanges([{ start: 0, end: activeEntry.sequence.nextTokenIndex }]);
            session = new LlamaChatSession({
                contextSequence: activeEntry.sequence,
                systemPrompt: opts.systemPrompt
            });
            if (currentDoc.chatHistory) {
                session.setChatHistory(currentDoc.chatHistory);
            }
            currentDoc.model = modelName;
            return controller.getInfo();
        },
        async previewCompareTargets(requestedTargets) {
            const available = await listModelsBySize(opts.modelsDir);
            return resolveCompareTargets(requestedTargets, available).map((t) => t.displayName);
        },
        async runCompare(userText, { mode, targets: requestedTargets, signal, onLaneUpdate }) {
            const { expandedPrompt, attachedFiles, skippedFiles } = await expandAtFiles(userText, process.cwd());
            const available = await listModelsBySize(opts.modelsDir);
            const targets = resolveCompareTargets(requestedTargets, available);
            const results = await runCompareLanes({
                pool,
                targets,
                promptText: expandedPrompt,
                systemPrompt: opts.systemPrompt,
                promptOpts,
                mode,
                signal,
                onLaneEvent(laneIdx, evt) {
                    if (evt.status) {
                        onLaneUpdate(laneIdx, { model: evt.model, status: evt.status });
                    } else if (evt.fullText !== undefined) {
                        onLaneUpdate(laneIdx, { text: evt.fullText, status: "streaming" });
                    } else if (evt.error) {
                        onLaneUpdate(laneIdx, { text: `Error: ${evt.error}`, status: "error" });
                    } else if (evt.done) {
                        onLaneUpdate(laneIdx, { status: "done", tokPerSec: evt.tokPerSec });
                    }
                }
            });
            const now = new Date().toISOString();
            currentDoc.messages.push({ role: "user", text: userText, attachedFiles, timestamp: now });
            currentDoc.messages.push({ role: "compare", results, mode, timestamp: now });
            await store.saveSession(currentDoc);
            return { results, attachedFiles, skippedFiles };
        },
        async runTurn(userText, { signal, onChunk }) {
            const { expandedPrompt, attachedFiles, skippedFiles } = await expandAtFiles(userText, process.cwd());
            const fitted = fitPromptToContext(expandedPrompt, activeEntry, promptOpts);
            let assistantText = "";
            try {
                await session.prompt(fitted.prompt, {
                    ...promptOpts,
                    signal,
                    stopOnAbortSignal: true,
                    onTextChunk(chunk) {
                        assistantText += chunk;
                        onChunk(chunk);
                    }
                });
            } finally {
                const now = new Date().toISOString();
                currentDoc.messages.push({ role: "user", text: userText, attachedFiles, timestamp: now });
                currentDoc.messages.push({
                    role: "assistant",
                    text: assistantText,
                    stopped: signal.aborted,
                    timestamp: now
                });
                currentDoc.chatHistory = session.getChatHistory();
                await store.saveSession(currentDoc);
            }
            return { attachedFiles, skippedFiles, trimmedContext: fitted.trimmed };
        },
        async dispose() {
            await pool.disposeAll();
            await llama.dispose();
        }
    };

    try {
        await startChatTui(controller);
    } finally {
        await controller.dispose();
        printResumeHint(currentDoc);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
