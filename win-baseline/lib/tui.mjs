import fs from "fs/promises";
import path from "path";
import { marked } from "marked";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, render, useApp, useInput, usePaste, useWindowSize } from "ink";
import { SYSTEM_PRESETS, completeAtPath, copyToClipboard, extractLastCodeBlock, normalizeDroppedFilePaste } from "./qol.mjs";
import { renderTerminalMarkdown, wrapAnsiText } from "./terminal-markdown.mjs";

const h = React.createElement;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const EXIT_COMMANDS = new Set(["/exit", "/quit", "exit", "quit"]);

const SLASH_COMMANDS = [
    { cmd: "/clear", desc: "Start a new chat session" },
    { cmd: "/compare", desc: "Side-by-side compare (/compare auto | seq | sim | off)" },
    { cmd: "/history", desc: "Browse, resume, or delete saved chats" },
    { cmd: "/model", desc: "Switch local GGUF or discovered OpenAI model" },
    { cmd: "/remote", desc: "Connect single chat to OpenAI URL (/remote <url|model>)" },
    { cmd: "/system", desc: "Switch system prompt preset or set custom" },
    { cmd: "/temp", desc: "Set temperature (e.g. /temp 0.2)" },
    { cmd: "/copy", desc: "Copy last reply (or /copy code)" },
    { cmd: "/print", desc: "Print/export chat & timestamps to chats/<id>.md" },
    { cmd: "/export", desc: "Alias for /print (export chat to chats/<id>.md)" },
    { cmd: "/help", desc: "Show keyboard shortcuts and commands" },
    { cmd: "/quit", desc: "Exit chat (or type quit / exit)" }
];

async function listGgufModels(modelsDir) {
    try {
        const entries = await fs.readdir(modelsDir, { withFileTypes: true });
        return entries
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".gguf"))
            .map((e) => e.name)
            .sort();
    } catch {
        return [];
    }
}

function getActiveAtToken(text, cursor) {
    const before = text.slice(0, cursor);
    const match = before.match(/(?:^|\s)@([^\s]*)$/);
    if (!match) return null;
    const partial = match[1];
    const startIdx = before.length - partial.length - 1;
    return { partial, startIdx, endIdx: cursor };
}

/**
 * Keeps the dynamic Ink frame shorter than the terminal height so Ink never enters
 * full-viewport rewrite mode (which would push duplicate frames into scrollback).
 */
function tailViewportLines(renderedText, maxLines) {
    const cap = Math.max(2, maxLines);
    const lines = String(renderedText || "").split("\n");
    if (lines.length <= cap) return renderedText;
    const omitted = lines.length - (cap - 1);
    return [`\x1b[2m… (${omitted} lines above)\x1b[0m`, ...lines.slice(-(cap - 1))].join("\n");
}

function MessageTurn({ item, displayName, width }) {
    if (item.kind === "banner") {
        return h(
            Box,
            {
                borderStyle: "round",
                borderColor: "cyan",
                paddingX: 1,
                flexDirection: "column",
                marginBottom: 1
            },
            h(
                Text,
                null,
                h(Text, { bold: true, color: "cyan" }, item.modelName),
                h(Text, { dimColor: true }, `  (${item.backend})  ·  session ${item.sessionId}`)
            ),
            h(
                Text,
                { dimColor: true },
                "Enter: send  ·  Shift+Enter / Ctrl+J: newline  ·  @file: attach  ·  Esc: stop  ·  /help"
            )
        );
    }

    if (item.kind === "system") {
        return h(
            Box,
            { marginBottom: 1 },
            h(Text, { color: "yellow" }, item.text)
        );
    }

    if (item.kind === "compare") {
        const contentWidth = Math.max(24, width - 4);
        const count = Math.max(2, (item.results || []).length);
        const colWidth = Math.max(20, Math.floor((width - (count * 2 + 2)) / count));
        return h(
            Box,
            { flexDirection: "column", marginBottom: 1 },
            h(
                Box,
                {
                    flexDirection: "column",
                    borderStyle: "single",
                    borderLeft: true,
                    borderRight: false,
                    borderTop: false,
                    borderBottom: false,
                    borderColor: "blue",
                    paddingLeft: 1
                },
                h(
                    Text,
                    null,
                    h(Text, { bold: true, color: "blueBright" }, "You"),
                    item.attachedFiles?.length
                        ? h(Text, { dimColor: true }, `  [${item.attachedFiles.map((f) => `@${f}`).join(", ")}]`)
                        : null
                ),
                h(Text, null, wrapAnsiText(item.userText, contentWidth))
            ),
            h(Box, { height: 1 }),
            h(
                Box,
                { flexDirection: "row", gap: 2 },
                (item.results || []).map((r, idx) =>
                    h(
                        Box,
                        {
                            key: idx,
                            width: colWidth,
                            flexDirection: "column",
                            borderStyle: "single",
                            borderLeft: true,
                            borderRight: false,
                            borderTop: false,
                            borderBottom: false,
                            borderColor: idx === 0 ? "cyan" : "magenta",
                            paddingLeft: 1
                        },
                        h(
                            Text,
                            { wrap: "truncate" },
                            h(Text, { bold: true, color: idx === 0 ? "cyanBright" : "magentaBright" }, r.model),
                            h(Text, { dimColor: true }, `  (${r.tokPerSec} tok/s)`)
                        ),
                        h(Text, null, renderTerminalMarkdown(r.text || "(stopped)", { width: Math.max(16, colWidth - 4), color: true }))
                    )
                )
            )
        );
    }

    if (item.kind === "stream-user") {
        const contentWidth = Math.max(24, width - 4);
        const wrappedUser = wrapAnsiText(item.userText, contentWidth);
        return h(
            Box,
            { flexDirection: "column" },
            h(
                Box,
                {
                    flexDirection: "column",
                    borderStyle: "single",
                    borderLeft: true,
                    borderRight: false,
                    borderTop: false,
                    borderBottom: false,
                    borderColor: "blue",
                    paddingLeft: 1
                },
                h(
                    Text,
                    { wrap: "truncate" },
                    h(Text, { bold: true, color: "blueBright" }, "You"),
                    item.attachedFiles?.length
                        ? h(Text, { dimColor: true }, `  [${item.attachedFiles.map((f) => `@${f}`).join(", ")}]`)
                        : null
                ),
                h(Text, null, wrappedUser)
            ),
            h(Box, { height: 1 }),
            h(
                Box,
                {
                    flexDirection: "column",
                    borderStyle: "single",
                    borderLeft: true,
                    borderRight: false,
                    borderTop: false,
                    borderBottom: false,
                    borderColor: "cyan",
                    paddingLeft: 1
                },
                h(Text, { bold: true, color: "cyanBright", wrap: "truncate" }, item.modelDisplayName || displayName)
            )
        );
    }

    if (item.kind === "stream-block") {
        const contentWidth = Math.max(24, width - 4);
        const renderedBlock = renderTerminalMarkdown(item.markdown || "", {
            width: contentWidth,
            color: true
        });
        return h(
            Box,
            {
                flexDirection: "column",
                borderStyle: "single",
                borderLeft: true,
                borderRight: false,
                borderTop: false,
                borderBottom: false,
                borderColor: "cyan",
                paddingLeft: 1,
                paddingBottom: !item.isFinal && renderedBlock ? 1 : 0,
                marginBottom: item.isFinal ? 1 : 0
            },
            renderedBlock ? h(Text, null, renderedBlock) : null,
            item.stopped ? h(Text, { color: "yellow" }, "(stopped)") : null
        );
    }

    const contentWidth = Math.max(24, width - 4);
    const wrappedUser = wrapAnsiText(item.userText, contentWidth);
    const renderedAssistant = renderTerminalMarkdown(item.assistantText || "", {
        width: contentWidth,
        color: true
    });

    return h(
        Box,
        { flexDirection: "column", marginBottom: 1 },
        h(
            Box,
            {
                flexDirection: "column",
                borderStyle: "single",
                borderLeft: true,
                borderRight: false,
                borderTop: false,
                borderBottom: false,
                borderColor: "blue",
                paddingLeft: 1
            },
            h(
                Text,
                null,
                h(Text, { bold: true, color: "blueBright" }, "You"),
                item.attachedFiles?.length
                    ? h(Text, { dimColor: true }, `  [${item.attachedFiles.map((f) => `@${f}`).join(", ")}]`)
                    : null
            ),
            h(Text, null, wrappedUser)
        ),
        h(Box, { height: 1 }),
        h(
            Box,
            {
                flexDirection: "column",
                borderStyle: "single",
                borderLeft: true,
                borderRight: false,
                borderTop: false,
                borderBottom: false,
                borderColor: "cyan",
                paddingLeft: 1
            },
            h(
                Text,
                null,
                h(Text, { bold: true, color: "cyanBright" }, displayName),
                item.stopped ? h(Text, { color: "yellow" }, "  (stopped)") : null
            ),
            h(Text, null, renderedAssistant || (item.stopped ? "(stopped before output)" : ""))
        )
    );
}

function PickerOverlay({ title, hint, items, selectedIdx, emptyText }) {
    return h(
        Box,
        {
            borderStyle: "round",
            borderColor: "yellow",
            flexDirection: "column",
            paddingX: 1,
            marginBottom: 1
        },
        h(Text, { bold: true, color: "yellow" }, `${title}  (${hint})`),
        items.length === 0
            ? h(Text, { dimColor: true }, emptyText)
            : items.map((item, idx) =>
                  h(
                      Text,
                      {
                          key: item.key,
                          color: idx === selectedIdx ? "cyanBright" : undefined,
                          bold: idx === selectedIdx
                      },
                      `${idx === selectedIdx ? "❯" : " "} ${item.label}`
                  )
              )
    );
}

function ChatTuiApp({ controller }) {
    const { exit } = useApp();
    const { columns, rows } = useWindowSize();
    const width = Math.max(40, columns || 80);
    const termRows = Math.max(14, rows || 24);

    const [modelInfo, setModelInfo] = useState(() => controller.getInfo());
    const [staticItems, setStaticItems] = useState(() => controller.getInitialStaticItems());
    const [inputText, setInputText] = useState("");
    const [cursor, setCursor] = useState(0);
    const [isGenerating, setIsGenerating] = useState(false);
    const [activeUserText, setActiveUserText] = useState("");
    const [streamingText, setStreamingText] = useState("");
    const [spinnerIdx, setSpinnerIdx] = useState(0);
    const [stats, setStats] = useState({ tokens: 0, tokPerSec: null, elapsedSec: 0 });
    const [picker, setPicker] = useState(null);
    const [pickerIdx, setPickerIdx] = useState(0);
    const [promptHistory, setPromptHistory] = useState(() => controller.getInitialPromptHistory());
    const [historyNavIdx, setHistoryNavIdx] = useState(-1);
    const [fileHints, setFileHints] = useState([]);
    const [compareCfg, setCompareCfg] = useState({ enabled: false, mode: "auto", targets: null });
    const [compareLanes, setCompareLanes] = useState([]);
    const [queuedPrompts, setQueuedPrompts] = useState([]);

    const abortRef = useRef(null);
    const abortedTurnRef = useRef(false);
    const genStartRef = useRef(0);

    useEffect(() => {
        if (!isGenerating) return undefined;
        const timer = setInterval(() => {
            setSpinnerIdx((prev) => (prev + 1) % SPINNER_FRAMES.length);
            setStats((prev) => ({
                ...prev,
                elapsedSec: (Date.now() - genStartRef.current) / 1000
            }));
        }, 90);
        return () => clearInterval(timer);
    }, [isGenerating]);

    useEffect(() => {
        let cancelled = false;
        const activeAt = getActiveAtToken(inputText, cursor);
        if (!activeAt || picker) {
            setFileHints([]);
            return undefined;
        }
        void completeAtPath(activeAt.partial, controller.workDir).then((matches) => {
            if (!cancelled) setFileHints(matches);
        });
        return () => {
            cancelled = true;
        };
    }, [inputText, cursor, picker, controller.workDir]);

    const pushSystemNote = (text) => {
        setStaticItems((prev) => [...prev, { id: `sys_${Date.now()}_${Math.random()}`, kind: "system", text }]);
    };

    const shutdownAndExit = () => {
        if (abortRef.current) abortRef.current.abort();
        exit();
    };

    const openHistoryPicker = async () => {
        const sessions = await controller.listSessions();
        setPicker({
            type: "history",
            title: "Saved Chats",
            hint: "↑/↓ select · Enter open · d/Del delete · Esc cancel",
            emptyText: "No saved chats yet.",
            items: sessions.slice(0, 12).map((s) => ({
                key: s.id,
                value: s.id,
                label: `${s.title}  (${s.messageCount} msgs · ${s.id})`
            }))
        });
        setPickerIdx(0);
    };

    const submitPrompt = async (raw) => {
        const text = raw.trim();
        if (!text) return;
        abortedTurnRef.current = false;
        const lower = text.toLowerCase();

        if (EXIT_COMMANDS.has(lower)) {
            shutdownAndExit();
            return;
        }

        if (lower === "/help") {
            pushSystemNote(
                "Commands: /clear · /compare [auto|sim|seq|off] · /history · /model · /remote <url|model> · /system [text] · /temp <n> · /copy [code] · /print · quit | Esc\nTip: Drop files or type @path + Tab to attach."
            );
            return;
        }

        if (lower === "/remote" || lower.startsWith("/remote ")) {
            const spec = text.slice(7).trim();
            if (!spec) {
                pushSystemNote("Usage: /remote <http://host:port/v1|model>");
                return;
            }
            pushSystemNote(`Connecting to remote endpoint: ${spec}...`);
            try {
                const nextInfo = await controller.switchModel(`remote:${spec}`);
                setModelInfo(nextInfo);
                setStaticItems((prev) => [
                    ...prev,
                    {
                        id: `banner_${Date.now()}`,
                        kind: "banner",
                        modelName: nextInfo.modelName,
                        backend: nextInfo.backend,
                        sessionId: nextInfo.sessionId
                    }
                ]);
            } catch (err) {
                pushSystemNote(`Remote connect failed: ${err?.message || err}`);
            }
            return;
        }

        if (lower === "/compare" || lower.startsWith("/compare ")) {
            const rawArg = text.slice(8).trim();
            const tokens = rawArg ? rawArg.split(/\s+/) : [];
            if (tokens[0]?.toLowerCase() === "off") {
                setCompareCfg((prev) => ({ ...prev, enabled: false }));
                pushSystemNote("Compare mode disabled.");
                return;
            }
            let nextMode = compareCfg.mode;
            const targetArgs = [];
            for (const tok of tokens) {
                const tl = tok.toLowerCase();
                if (tl === "seq" || tl === "sequential") nextMode = "sequential";
                else if (tl === "sim" || tl === "simultaneous") nextMode = "simultaneous";
                else if (tl === "auto") nextMode = "auto";
                else targetArgs.push(tok);
            }
            const nextTargets = targetArgs.length >= 2 ? targetArgs : compareCfg.targets;
            const nextEnabled = rawArg ? true : !compareCfg.enabled;
            const models = await listGgufModels(controller.modelsDir);
            if (nextEnabled && !nextTargets && models.length < 2) {
                pushSystemNote("Need at least 2 .gguf files in models/ or pass explicit targets (e.g. /compare 3b https://host/v1|model).");
                return;
            }
            setCompareCfg({ enabled: nextEnabled, mode: nextMode, targets: nextTargets });
            const label = nextTargets ? nextTargets.join(" vs ") : `${models.length} local models`;
            const modeNote = nextMode === "auto"
                ? (nextTargets?.some((t) => /^https?:\/\//i.test(t)) ? "auto -> simultaneous" : "auto -> sequential")
                : nextMode;
            pushSystemNote(nextEnabled ? `Compare mode ON (${modeNote} · ${label}).` : "Compare mode disabled.");
            return;
        }

        if (lower === "/clear") {
            const nextInfo = await controller.resetSession();
            setModelInfo(nextInfo);
            setStaticItems((prev) => [
                ...prev,
                {
                    id: `banner_${nextInfo.sessionId}`,
                    kind: "banner",
                    modelName: nextInfo.modelName,
                    backend: nextInfo.backend,
                    sessionId: nextInfo.sessionId
                }
            ]);
            return;
        }

        if (lower === "/history") {
            await openHistoryPicker();
            return;
        }

        if (lower === "/model") {
            const models = typeof controller.listAvailableModels === "function"
                ? await controller.listAvailableModels()
                : (await listGgufModels(controller.modelsDir)).map((m) => ({
                      kind: "local",
                      name: m,
                      displayName: m,
                      path: path.join(controller.modelsDir, m)
                  }));
            setPicker({
                type: "model",
                title: "Select Local GGUF or Remote Endpoint",
                hint: "↑/↓ select · Enter load · Esc cancel",
                emptyText: "No .gguf files or running OpenAI endpoints found. Use /remote <url|model>.",
                items: models.map((m) => {
                    const isLocal = m.kind !== "remote";
                    const val = isLocal ? m.path : m;
                    const active = m.name === modelInfo.modelName || m.displayName === modelInfo.displayName;
                    const textLabel = isLocal ? m.name : `[remote] ${m.displayName}`;
                    return {
                        key: m.name,
                        value: val,
                        label: active ? `${textLabel}  (active)` : textLabel
                    };
                })
            });
            setPickerIdx(0);
            return;
        }

        if (lower === "/system") {
            setPicker({
                type: "system",
                title: "System Prompt Presets",
                hint: "↑/↓ select · Enter apply · Esc cancel",
                emptyText: "No presets.",
                items: SYSTEM_PRESETS.map((p) => ({
                    key: p.name,
                    value: p.prompt,
                    label: `${p.name} — ${p.prompt}`
                }))
            });
            setPickerIdx(0);
            return;
        }

        if (lower.startsWith("/system ")) {
            const customPrompt = text.slice(8).trim();
            if (customPrompt) {
                const nextInfo = await controller.setSystemPrompt(customPrompt);
                setModelInfo(nextInfo);
                pushSystemNote(`System prompt updated (new session ${nextInfo.sessionId}).`);
            }
            return;
        }

        if (lower.startsWith("/temp")) {
            const rawVal = text.slice(5).trim();
            const val = Number(rawVal);
            if (!rawVal || Number.isNaN(val) || val < 0 || val > 2) {
                pushSystemNote(`Current temperature: ${modelInfo.temperature}. Usage: /temp 0.6`);
            } else {
                const nextInfo = controller.setTemperature(val);
                setModelInfo(nextInfo);
                pushSystemNote(`Temperature set to ${val}.`);
            }
            return;
        }

        if (lower === "/copy" || lower === "/copy code") {
            const lastAssistant = controller.getLastAssistantText();
            if (!lastAssistant) {
                pushSystemNote("Nothing to copy yet.");
                return;
            }
            const target = lower === "/copy code" ? extractLastCodeBlock(lastAssistant) : lastAssistant;
            if (!target) {
                pushSystemNote("No fenced code block found in the last response.");
                return;
            }
            try {
                await copyToClipboard(target);
                pushSystemNote(lower === "/copy code" ? "Copied last code block to clipboard." : "Copied last response to clipboard.");
            } catch (err) {
                pushSystemNote(`Clipboard copy failed: ${err?.message || err}`);
            }
            return;
        }

        if (lower === "/export" || lower === "/print") {
            try {
                const outPath = await controller.exportCurrentSession();
                pushSystemNote(`Printed chat to ${outPath}`);
            } catch (err) {
                pushSystemNote(`Export failed: ${err?.message || err}`);
            }
            return;
        }

        setPromptHistory((prev) => [text, ...prev.slice(0, 99)]);
        setHistoryNavIdx(-1);
        setActiveUserText(text);
        setStreamingText("");
        setIsGenerating(true);
        genStartRef.current = Date.now();
        setStats({ tokens: 0, tokPerSec: null, elapsedSec: 0 });

        const abortController = new AbortController();
        abortRef.current = abortController;

        if (compareCfg.enabled && typeof controller.runCompare === "function") {
            const previewNames = typeof controller.previewCompareTargets === "function"
                ? await controller.previewCompareTargets(compareCfg.targets)
                : (await listGgufModels(controller.modelsDir)).map((m) => m.replace(/\.gguf$/i, ""));
            const laneNames = previewNames.length > 0 ? previewNames : ["Model 1", "Model 2"];
            setCompareLanes(
                laneNames.map((name, idx) => ({
                    model: name,
                    status: compareCfg.mode === "sequential" && idx > 0 ? "queued" : "loading",
                    text: "",
                    tokPerSec: 0
                }))
            );
            try {
                const out = await controller.runCompare(text, {
                    mode: compareCfg.mode,
                    targets: compareCfg.targets,
                    signal: abortController.signal,
                    onLaneUpdate(laneIdx, patch) {
                        setCompareLanes((prev) => prev.map((l, i) => (i === laneIdx ? { ...l, ...patch } : l)));
                    }
                });
                const results = Array.isArray(out) ? out : (out?.results || []);
                const attachedFiles = Array.isArray(out) ? [] : (out?.attachedFiles || []);
                const skippedFiles = Array.isArray(out) ? [] : (out?.skippedFiles || []);
                setModelInfo(controller.getInfo());
                const effectiveLabel = compareCfg.mode === "auto"
                    ? (compareCfg.targets?.some((t) => /^https?:\/\//i.test(t)) ? "auto -> sim" : "auto -> seq")
                    : compareCfg.mode;
                const cmpMode = Array.isArray(out) ? effectiveLabel : (out?.effectiveMode || effectiveLabel);
                setStaticItems((prev) => [
                    ...prev,
                    {
                        id: `cmp_${Date.now()}_${Math.random()}`,
                        kind: "compare",
                        userText: text,
                        attachedFiles,
                        mode: cmpMode,
                        results
                    }
                ]);
                if (skippedFiles.length > 0) {
                    pushSystemNote(`Skipped binary/image file(s): ${skippedFiles.map((s) => s.ref).join(", ")} (text-only models cannot read binary files).`);
                }
            } catch (err) {
                if (err?.name !== "AbortError") {
                    pushSystemNote(`Compare error: ${err?.message || "Failed to run compare"}`);
                }
            } finally {
                setCompareLanes([]);
                setActiveUserText("");
                setIsGenerating(false);
                abortRef.current = null;
            }
            return;
        }

        let fullText = "";
        let unflushedText = "";
        let tokenCount = 0;
        let turnResult = { attachedFiles: [] };

        setStaticItems((prev) => [
            ...prev,
            {
                id: `suser_${Date.now()}_${Math.random()}`,
                kind: "stream-user",
                userText: text,
                modelDisplayName: modelInfo.displayName
            }
        ]);

        try {
            turnResult = await controller.runTurn(text, {
                signal: abortController.signal,
                onChunk(chunk) {
                    fullText += chunk;
                    unflushedText += chunk;
                    tokenCount += 1;
                    const sec = Math.max(0.05, (Date.now() - genStartRef.current) / 1000);

                    const lexed = marked.lexer(unflushedText, { gfm: true, breaks: true });
                    if (lexed.length >= 3) {
                        const flushList = [];
                        while (lexed.length >= 3) {
                            const tok = lexed.shift();
                            if (tok?.raw && unflushedText.startsWith(tok.raw)) {
                                unflushedText = unflushedText.slice(tok.raw.length);
                                if (tok.type !== "space") {
                                    flushList.push({
                                        id: `sblk_${Date.now()}_${Math.random()}`,
                                        kind: "stream-block",
                                        markdown: tok.raw,
                                        isFinal: false
                                    });
                                }
                            } else {
                                break;
                            }
                        }
                        if (flushList.length > 0) {
                            setStaticItems((prev) => [...prev, ...flushList]);
                        }
                    }

                    setStreamingText(unflushedText);
                    setStats({
                        tokens: tokenCount,
                        tokPerSec: tokenCount / sec,
                        elapsedSec: sec
                    });
                }
            });
        } catch (err) {
            if (err?.name !== "AbortError") {
                const errMd = `\n\n> **Error:** ${err?.message || "Generation failed"}`;
                fullText += errMd;
                unflushedText += errMd;
            }
        } finally {
            const elapsed = Math.max(0.05, (Date.now() - genStartRef.current) / 1000);
            setStats({
                tokens: tokenCount,
                tokPerSec: tokenCount > 0 ? tokenCount / elapsed : null,
                elapsedSec: elapsed
            });
            setModelInfo(controller.getInfo());
            setStaticItems((prev) => [
                ...prev,
                {
                    id: `sfin_${Date.now()}_${Math.random()}`,
                    kind: "stream-block",
                    markdown: unflushedText.trim() ? unflushedText : (abortController.signal.aborted && !fullText ? "_(stopped before output)_" : ""),
                    stopped: abortController.signal.aborted,
                    isFinal: true
                }
            ]);
            if (turnResult?.attachedFiles?.length) {
                pushSystemNote(`Attached: ${turnResult.attachedFiles.map((f) => `@${f}`).join(", ")}`);
            }
            if (turnResult?.skippedFiles?.length) {
                pushSystemNote(`Skipped binary/image file(s): ${turnResult.skippedFiles.map((s) => s.ref).join(", ")} (text-only models cannot read binary files).`);
            }
            if (turnResult?.trimmedContext) {
                pushSystemNote(`Note: trimmed attached file content to fit ${modelInfo.contextSize}-token context (use --context-size 16384 for larger files).`);
            }
            setActiveUserText("");
            setStreamingText("");
            setIsGenerating(false);
            abortRef.current = null;
        }
    };

    usePaste(
        (pasted) => {
            if (picker) return;
            const normalized = normalizeDroppedFilePaste(
                pasted.replace(/\r\n/g, "\n").replace(/\r/g, "\n"),
                controller.workDir
            );
            setInputText((prev) => prev.slice(0, cursor) + normalized + prev.slice(cursor));
            setCursor((prev) => prev + normalized.length);
        },
        { isActive: !picker }
    );

    useEffect(() => {
        if (isGenerating || picker || queuedPrompts.length === 0 || abortedTurnRef.current) return;
        const [nextPrompt, ...rest] = queuedPrompts;
        setQueuedPrompts(rest);
        void submitPrompt(nextPrompt);
    }, [isGenerating, picker, queuedPrompts]);

    useInput((ch, key) => {
        if (key.eventType === "release") return;

        if (key.ctrl && ch === "c") {
            if (isGenerating && abortRef.current) {
                abortedTurnRef.current = true;
                abortRef.current.abort();
            } else {
                shutdownAndExit();
            }
            return;
        }

        if (!picker && isGenerating && key.escape && abortRef.current) {
            abortedTurnRef.current = true;
            abortRef.current.abort();
            return;
        }

        if (picker) {
            if (key.escape) {
                setPicker(null);
                return;
            }
            if (key.upArrow && picker.items.length > 0) {
                setPickerIdx((prev) => (prev - 1 + picker.items.length) % picker.items.length);
                return;
            }
            if (key.downArrow && picker.items.length > 0) {
                setPickerIdx((prev) => (prev + 1) % picker.items.length);
                return;
            }
            if (picker.type === "history" && (ch === "d" || key.delete) && picker.items[pickerIdx]) {
                const targetId = picker.items[pickerIdx].value;
                void controller
                    .deleteSession(targetId)
                    .then(async (nextInfo) => {
                        setModelInfo(nextInfo);
                        const sessions = await controller.listSessions();
                        const nextItems = sessions.slice(0, 12).map((s) => ({
                            key: s.id,
                            value: s.id,
                            label: `${s.title}  (${s.messageCount} msgs · ${s.id})`
                        }));
                        setPicker((prev) => (prev ? { ...prev, items: nextItems } : null));
                        setPickerIdx((prev) => Math.max(0, Math.min(prev, nextItems.length - 1)));
                    })
                    .catch((err) => pushSystemNote(`Failed to delete chat: ${err?.message || err}`));
                return;
            }
            if (key.return && picker.items[pickerIdx]) {
                const chosen = picker.items[pickerIdx];
                const mode = picker.type;
                setPicker(null);
                if (mode === "history") {
                    void controller
                        .loadSession(chosen.value)
                        .then((resumed) => {
                            setModelInfo(resumed.info);
                            setStaticItems(resumed.staticItems);
                            setPromptHistory(resumed.promptHistory);
                        })
                        .catch((err) => pushSystemNote(`Failed to load chat: ${err?.message || err}`));
                } else if (mode === "model") {
                    const targetLabel = typeof chosen.value === "string"
                        ? path.basename(chosen.value)
                        : chosen.value?.displayName || chosen.key;
                    pushSystemNote(`Loading model: ${targetLabel}...`);
                    void controller
                        .switchModel(chosen.value)
                        .then((nextInfo) => {
                            setModelInfo(nextInfo);
                            setStaticItems((prev) => [
                                ...prev,
                                {
                                    id: `banner_${Date.now()}`,
                                    kind: "banner",
                                    modelName: nextInfo.modelName,
                                    backend: nextInfo.backend,
                                    sessionId: nextInfo.sessionId
                                }
                            ]);
                        })
                        .catch((err) => pushSystemNote(`Failed to switch model: ${err?.message || err}`));
                } else if (mode === "system") {
                    void controller
                        .setSystemPrompt(chosen.value)
                        .then((nextInfo) => {
                            setModelInfo(nextInfo);
                            pushSystemNote(`System preset applied: ${chosen.key} (new session ${nextInfo.sessionId}).`);
                        })
                        .catch((err) => pushSystemNote(`Failed to update system prompt: ${err?.message || err}`));
                }
            }
            return;
        }

        if (key.escape) {
            if (inputText) {
                setInputText("");
                setCursor(0);
            } else if (queuedPrompts.length > 0) {
                setQueuedPrompts([]);
                abortedTurnRef.current = false;
                pushSystemNote("Cleared queued prompts.");
            }
            return;
        }

        if (key.ctrl && ch === "u") {
            setInputText("");
            setCursor(0);
            return;
        }

        if ((key.return && (key.shift || key.meta)) || ch === "\n") {
            setInputText((prev) => prev.slice(0, cursor) + "\n" + prev.slice(cursor));
            setCursor((prev) => prev + 1);
            return;
        }

        if (key.return) {
            const toSend = inputText;
            const trimmed = toSend.trim();
            setInputText("");
            setCursor(0);
            if (EXIT_COMMANDS.has(trimmed.toLowerCase())) {
                shutdownAndExit();
                return;
            }
            if (isGenerating) {
                if (trimmed) {
                    abortedTurnRef.current = false;
                    setQueuedPrompts((prev) => [...prev, trimmed]);
                }
                return;
            }
            if (!trimmed) {
                if (abortedTurnRef.current && queuedPrompts.length > 0) {
                    abortedTurnRef.current = false;
                    const [nextPrompt, ...rest] = queuedPrompts;
                    setQueuedPrompts(rest);
                    void submitPrompt(nextPrompt);
                }
                return;
            }
            abortedTurnRef.current = false;
            void submitPrompt(toSend);
            return;
        }

        if (key.backspace) {
            if (cursor > 0) {
                setInputText((prev) => prev.slice(0, cursor - 1) + prev.slice(cursor));
                setCursor((prev) => prev - 1);
            }
            return;
        }

        if (key.delete) {
            if (cursor < inputText.length) {
                setInputText((prev) => prev.slice(0, cursor) + prev.slice(cursor + 1));
            }
            return;
        }

        if (key.leftArrow) {
            setCursor((prev) => Math.max(0, prev - 1));
            return;
        }

        if (key.rightArrow) {
            setCursor((prev) => Math.min(inputText.length, prev + 1));
            return;
        }

        if (key.home || (key.ctrl && ch === "a")) {
            setCursor(0);
            return;
        }

        if (key.end || (key.ctrl && ch === "e")) {
            setCursor(inputText.length);
            return;
        }

        if (key.upArrow && !inputText.includes("\n")) {
            if (promptHistory.length > 0) {
                const nextIdx = Math.min(promptHistory.length - 1, historyNavIdx + 1);
                setHistoryNavIdx(nextIdx);
                const val = promptHistory[nextIdx];
                setInputText(val);
                setCursor(val.length);
            }
            return;
        }

        if (key.downArrow && !inputText.includes("\n")) {
            if (historyNavIdx > 0) {
                const nextIdx = historyNavIdx - 1;
                setHistoryNavIdx(nextIdx);
                const val = promptHistory[nextIdx];
                setInputText(val);
                setCursor(val.length);
            } else if (historyNavIdx === 0) {
                setHistoryNavIdx(-1);
                setInputText("");
                setCursor(0);
            }
            return;
        }

        if (key.tab) {
            const activeAt = getActiveAtToken(inputText, cursor);
            if (activeAt && fileHints.length > 0) {
                const completed = `@${fileHints[0].rel}`;
                const next = inputText.slice(0, activeAt.startIdx) + completed + inputText.slice(activeAt.endIdx);
                setInputText(next);
                setCursor(activeAt.startIdx + completed.length);
                return;
            }
            if (inputText.startsWith("/")) {
                const match = SLASH_COMMANDS.find((c) => c.cmd.startsWith(inputText.toLowerCase()));
                if (match) {
                    setInputText(match.cmd);
                    setCursor(match.cmd.length);
                }
            }
            return;
        }

        if (!key.ctrl && !key.meta && ch) {
            setInputText((prev) => prev.slice(0, cursor) + ch + prev.slice(cursor));
            setCursor((prev) => prev + ch.length);
        }
    });

    const slashMatches = useMemo(() => {
        if (!inputText.startsWith("/") || inputText.includes(" ") || isGenerating || picker) return [];
        const q = inputText.toLowerCase();
        return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
    }, [inputText, isGenerating, picker]);

    const contentWidth = Math.max(24, width - 4);
    const wrappedActiveUser = useMemo(
        () => (activeUserText ? wrapAnsiText(activeUserText, contentWidth) : ""),
        [activeUserText, contentWidth]
    );
    const liveMarkdown = useMemo(
        () => (streamingText ? renderTerminalMarkdown(streamingText, { width: contentWidth, color: true }) : ""),
        [streamingText, contentWidth]
    );

    const beforeCursor = inputText.slice(0, cursor);
    const cursorChar = cursor < inputText.length ? inputText[cursor] : " ";
    const afterCursor = cursor < inputText.length ? inputText.slice(cursor + 1) : "";

    const composerWrappedRows = Math.max(1, Math.ceil((beforeCursor.length + afterCursor.length + 4) / Math.max(20, width - 6)), inputText.split("\n").length);
    const chromeRows =
        3 + // composer borders + footer line
        Math.min(6, composerWrappedRows) +
        (queuedPrompts.length > 0 ? 2 : 0) +
        (fileHints.length > 0 ? Math.min(8, fileHints.length) : slashMatches.length > 0 ? Math.min(10, slashMatches.length) : 0);
    const availableActiveRows = Math.max(6, termRows - chromeRows - 5);
    const isLiveCompare = compareLanes.length > 0;
    const userMaxRows = isLiveCompare ? Math.max(2, Math.floor(availableActiveRows * 0.25)) : 0;
    const displayActiveUser = isLiveCompare && wrappedActiveUser ? tailViewportLines(wrappedActiveUser, userMaxRows) : "";
    const userRowsUsed = displayActiveUser ? displayActiveUser.split("\n").length : 0;
    const streamMaxRows = isLiveCompare
        ? Math.max(3, availableActiveRows - userRowsUsed - 4)
        : Math.max(4, availableActiveRows - 2);
    const displayLiveMarkdown = liveMarkdown ? tailViewportLines(liveMarkdown, streamMaxRows) : "";

    return h(
        Box,
        { flexDirection: "column" },
        h(Static, { items: staticItems }, (item) =>
            h(MessageTurn, {
                key: item.id,
                item,
                displayName: modelInfo.displayName,
                width
            })
        ),
        isGenerating
            ? isLiveCompare
                ? h(
                      Box,
                      { flexDirection: "column", marginBottom: 1 },
                      h(
                          Box,
                          {
                              flexDirection: "column",
                              borderStyle: "single",
                              borderLeft: true,
                              borderRight: false,
                              borderTop: false,
                              borderBottom: false,
                              borderColor: "blue",
                              paddingLeft: 1
                          },
                          h(
                              Text,
                              { wrap: "truncate" },
                              h(Text, { bold: true, color: "blueBright" }, "You"),
                              h(Text, { dimColor: true }, `  [compare: ${compareCfg.mode}]`)
                          ),
                          h(Text, null, displayActiveUser)
                      ),
                      h(Box, { height: 1 }),
                      h(
                          Box,
                          { flexDirection: "row", gap: 2 },
                          compareLanes.map((lane, idx) => {
                              const colWidth = Math.max(20, Math.floor((width - (compareLanes.length * 2 + 2)) / Math.max(2, compareLanes.length)));
                              const laneRendered = lane.text
                                  ? tailViewportLines(
                                        renderTerminalMarkdown(lane.text, { width: Math.max(16, colWidth - 4), color: true }),
                                        streamMaxRows
                                    )
                                  : "";
                              return h(
                                  Box,
                                  {
                                      key: idx,
                                      width: colWidth,
                                      flexDirection: "column",
                                      borderStyle: "single",
                                      borderLeft: true,
                                      borderRight: false,
                                      borderTop: false,
                                      borderBottom: false,
                                      borderColor: idx === 0 ? "cyan" : "magenta",
                                      paddingLeft: 1
                                  },
                                  h(
                                      Text,
                                      { wrap: "truncate" },
                                      h(Text, { bold: true, color: idx === 0 ? "cyanBright" : "magentaBright" }, lane.model),
                                      h(Text, { dimColor: true }, ` (${lane.status === "done" ? `${lane.tokPerSec} tok/s` : lane.status})`)
                                  ),
                                  laneRendered
                                      ? h(Text, null, laneRendered)
                                      : h(Text, { color: "yellow", wrap: "truncate" }, `${SPINNER_FRAMES[spinnerIdx]} ${lane.status}...`)
                              );
                          })
                      )
                  )
                : h(
                      Box,
                      {
                          flexDirection: "column",
                          borderStyle: "single",
                          borderLeft: true,
                          borderRight: false,
                          borderTop: false,
                          borderBottom: false,
                          borderColor: "cyan",
                          paddingLeft: 1,
                          marginBottom: 1
                      },
                      displayLiveMarkdown
                          ? h(Text, null, displayLiveMarkdown)
                          : h(Text, { color: "yellow", wrap: "truncate" }, `${SPINNER_FRAMES[spinnerIdx]} Thinking... (${stats.elapsedSec.toFixed(1)}s)`)
                  )
            : null,
        picker
            ? h(PickerOverlay, {
                  title: picker.title,
                  hint: picker.hint,
                  items: picker.items,
                  selectedIdx: pickerIdx,
                  emptyText: picker.emptyText
              })
            : null,
        !picker
            ? h(
                  Box,
                  { flexDirection: "column" },
                  queuedPrompts.length > 0
                      ? h(
                            Box,
                            { flexDirection: "column", paddingX: 1 },
                            h(
                                Text,
                                { color: "yellow" },
                                `Queued (${queuedPrompts.length}): ${queuedPrompts.map((q, i) => `${i + 1}. ${q.replace(/\s+/g, " ").slice(0, 48)}${q.length > 48 ? "…" : ""}`).join(" · ")}${!isGenerating ? "  (Enter resume · Esc clear)" : ""}`
                            )
                        )
                      : null,
                  fileHints.length > 0
                      ? h(
                            Box,
                            { flexDirection: "column", paddingX: 1 },
                            fileHints.map((f) => h(Text, { key: f.rel, dimColor: true }, `@${f.rel}`))
                        )
                      : slashMatches.length > 0
                        ? h(
                              Box,
                              { flexDirection: "column", paddingX: 1 },
                              slashMatches.map((m) =>
                                  h(Text, { key: m.cmd, dimColor: true }, `${m.cmd.padEnd(10)} ${m.desc}`)
                              )
                          )
                        : null,
                  h(
                      Box,
                      {
                          borderStyle: "round",
                          borderColor: isGenerating ? "yellow" : "gray",
                          paddingX: 1,
                          flexDirection: "row"
                      },
                      h(Text, { color: "cyanBright", bold: true }, "› "),
                      inputText.length === 0
                          ? h(
                                Text,
                                null,
                                h(Text, { inverse: true }, " "),
                                h(
                                    Text,
                                    { dimColor: true },
                                    isGenerating
                                        ? "Type next message (Enter to queue)..."
                                        : `Message ${modelInfo.displayName}...`
                                )
                            )
                          : h(
                                Text,
                                null,
                                beforeCursor,
                                cursorChar === "\n"
                                    ? h(Text, null, h(Text, { inverse: true }, " "), "\n")
                                    : h(Text, { inverse: true }, cursorChar),
                                afterCursor
                            )
                  )
              )
            : null,
        h(
            Box,
            { justifyContent: "space-between", paddingX: 1 },
            h(
                Text,
                { dimColor: true, wrap: "truncate" },
                isGenerating
                    ? `Generating · ${compareCfg.enabled ? `compare (${compareCfg.mode})` : `${stats.tokens} tok${stats.tokPerSec ? ` · ${stats.tokPerSec.toFixed(1)} tok/s` : ""}`}${queuedPrompts.length > 0 ? ` · ${queuedPrompts.length} queued` : ""} · Esc stop · Enter queue`
                    : `${compareCfg.enabled ? `COMPARE (${compareCfg.mode}) · ` : ""}${modelInfo.displayName} · ${modelInfo.backend} · ${modelInfo.contextUsed}/${modelInfo.contextSize} ctx · t=${modelInfo.temperature}${stats.tokPerSec ? ` · ${stats.tokPerSec.toFixed(1)} tok/s` : ""}`
            ),
            h(Text, { dimColor: true, wrap: "truncate" }, isGenerating ? "Ctrl+C stop" : "/history · /model · /print · quit")
        )
    );
}

export { ChatTuiApp };

export async function startChatTui(controller) {
    const instance = render(h(ChatTuiApp, { controller }), {
        exitOnCtrlC: false
    });
    await instance.waitUntilExit();
}
