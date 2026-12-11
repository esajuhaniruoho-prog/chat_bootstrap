import assert from "assert/strict";
import { spawnSync } from "child_process";
import { EventEmitter } from "events";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { fileURLToPath, pathToFileURL } from "url";
import React from "react";
import { render, renderToString } from "ink";
import { ChatStore } from "../lib/chat-store.mjs";
import {
    completeAtPath,
    expandAtFiles,
    exportSessionMarkdown,
    extractLastCodeBlock,
    normalizeDroppedFilePaste
} from "../lib/qol.mjs";
import {
    clampContextSizeForModel,
    fitPromptToContext,
    parseCommonArgs,
    resolveCompareTargets
} from "../lib/runtime.mjs";
import { renderTerminalMarkdown } from "../lib/terminal-markdown.mjs";
import { ChatTuiApp } from "../lib/tui.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

class MockStdin extends PassThrough {
    constructor() {
        super();
        this.isTTY = true;
    }
    setRawMode() {}
    ref() {}
    unref() {}
}

class MockStdout extends EventEmitter {
    constructor(columns = 80, rows = 24) {
        super();
        this.columns = columns;
        this.rows = rows;
        this.isTTY = true;
        this.chunks = [];
    }
    write(chunk, encodingOrCb, maybeCb) {
        this.chunks.push(String(chunk));
        const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
        if (typeof cb === "function") cb();
        return true;
    }
}

async function testCliHelpAndSetup() {
    for (const args of [["chat.mjs", "--help"], ["server.mjs", "--help"], ["setup.mjs", "--check"]]) {
        const res = spawnSync(process.execPath, args, { cwd: ROOT_DIR, encoding: "utf8" });
        assert.equal(res.status, 0, `${args.join(" ")} failed: ${res.stderr}`);
    }
}

async function testChatStoreAndCrossSessionHistory() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-store-test-"));
    try {
        const store = new ChatStore(tmpDir);
        assert.throws(() => store.getFilePath("../escape"), /Invalid chat session ID/);

        const s1 = store.createSession("model-a.gguf", "sys");
        s1.messages.push({ role: "user", text: "first old prompt", timestamp: "2026-01-01T00:00:00.000Z" });
        await store.saveSession(s1);

        await new Promise((r) => setTimeout(r, 20));
        const s2 = store.createSession("model-b.gguf", "sys");
        s2.messages.push({ role: "user", text: "second newer prompt", timestamp: "2026-01-02T00:00:00.000Z" });
        s2.messages.push({ role: "user", text: "first old prompt", timestamp: "2026-01-02T00:01:00.000Z" });
        await store.saveSession(s2);

        const recent = await store.getRecentUserPrompts(10);
        assert.deepEqual(recent, ["first old prompt", "second newer prompt"]);

        const loaded = await store.loadSession(s1.id);
        assert.equal(loaded.id, s1.id);
        await store.deleteSession(s1.id);
        const listAfter = await store.listSessions();
        assert.equal(listAfter.length, 1);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
}

async function testQolAndRuntime() {
    const pathMatches = await completeAtPath("pac", ROOT_DIR);
    assert.ok(pathMatches.some((x) => x.name === "package.json"));

    const expandedPkg = await expandAtFiles("Summarize @package.json", ROOT_DIR);
    assert.ok(expandedPkg.attachedFiles.includes("package.json"));
    assert.equal(extractLastCodeBlock("hi\n```js\nconst a = 1;\n```"), "const a = 1;");

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-qol-test-"));
    try {
        const exportedPath = await exportSessionMarkdown({
            id: "exp_test",
            title: "Compare Test",
            model: "test.gguf",
            createdAt: "2026-12-10T13:00:00.000Z",
            updatedAt: "2026-12-10T13:01:00.000Z",
            messages: [
                { role: "user", text: "Hi", attachedFiles: ["package.json"], timestamp: "2026-12-10T13:00:05.000Z" },
                {
                    role: "compare",
                    mode: "simultaneous",
                    timestamp: "2026-12-10T13:00:06.000Z",
                    results: [
                        { model: "A", text: "Hello A", tokens: 12, tokPerSec: 8.4, elapsedSec: 1.43, stopped: false },
                        { model: "B", text: "Hello B", tokens: 5, tokPerSec: 4.1, elapsedSec: 1.22, stopped: true }
                    ]
                }
            ]
        }, tmpDir);
        const exportedContent = await fs.readFile(exportedPath, "utf8");
        assert.ok(exportedContent.includes("## You — 2026-12-10 13:00:05 UTC"));
        assert.ok(exportedContent.includes("`@package.json`"));
        assert.ok(exportedContent.includes("### A (12 tok · 8.4 tok/s · 1.43s)"));
        assert.ok(exportedContent.includes("### B (5 tok · 4.1 tok/s · 1.22s) *(stopped)*"));

        const spacedFile = path.join(tmpDir, "my dropped file.txt");
        const utf16File = path.join(tmpDir, "utf16.txt");
        const binFile = path.join(tmpDir, "bin.dat");
        await fs.writeFile(spacedFile, "secret payload 42", "utf8");
        await fs.writeFile(utf16File, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello utf16", "utf16le")]));
        await fs.writeFile(binFile, Buffer.from([0x00, 0x01, 0x02]));

        const normQuoted = normalizeDroppedFilePaste(`"${spacedFile}"`, ROOT_DIR);
        assert.ok(normQuoted.startsWith('@"'));
        assert.equal(normalizeDroppedFilePaste("plain pasted text", ROOT_DIR), "plain pasted text");

        for (const prompt of [
            `Check "${spacedFile}" please`,
            `${spacedFile} please explain`,
            `Read ${pathToFileURL(spacedFile).href}`,
            `${normQuoted}explain`
        ]) {
            const res = await expandAtFiles(prompt, ROOT_DIR);
            assert.ok(res.expandedPrompt.includes("secret payload 42"), `Failed prompt: ${prompt}`);
        }

        const utf16Res = await expandAtFiles(`Read "${utf16File}"`, ROOT_DIR);
        assert.ok(utf16Res.expandedPrompt.includes("hello utf16"));

        const binRes = await expandAtFiles(`Check "${binFile}" and https://example.com/a/b`, ROOT_DIR);
        assert.equal(binRes.attachedFiles.length, 0);
        assert.equal(binRes.skippedFiles.length, 1);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }

    const defaultOpts = parseCommonArgs([], ROOT_DIR);
    assert.equal(defaultOpts.contextSize, 8192);
    assert.equal(clampContextSizeForModel({ trainContextSize: 4096 }, 8192), 4096);
    assert.equal(clampContextSizeForModel({ trainContextSize: 32768 }, 8192), 8192);
    assert.equal(clampContextSizeForModel({}, 8192), 8192);

    const mockEntry = {
        model: {
            tokenize: (s) => new Array(Math.ceil(s.length / 3)),
            detokenize: (t) => "x".repeat(t.length * 3)
        },
        sequence: { contextSize: 4096, nextTokenIndex: 0 }
    };
    const hugeHtml = `tell me about this\n\n<file path="index.html">\n<title>Test Page</title>\n${"<div>row</div>\n".repeat(4000)}</file>`;
    const fitted = fitPromptToContext(hugeHtml, mockEntry, { maxTokens: 1024 });
    assert.ok(fitted.trimmed);
    assert.ok(fitted.prompt.startsWith("tell me about this"));
    assert.ok(fitted.prompt.includes("<title>Test Page</title>"));
    assert.ok(mockEntry.model.tokenize(fitted.prompt).length <= fitted.budget);

    const targets = resolveCompareTargets(["https://localhost:8080/v1|remote-m"], []);
    assert.equal(targets[0].endpoint, "https://localhost:8080/v1/chat/completions");
}

function testMarkdownAndMath() {
    const md = renderTerminalMarkdown(
        "# Heading\n\n**Bold** and `inline` ($50 and $100)\n\n- Active Power:\n  \\[\n  P = V \\times I \\times \\cos(\\phi) = 120 \\times 10 \\times \\cos(45^\\circ) \\approx \\frac{\\sqrt{2}}{2} \\, \\text{W}\n  \\]\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```tex\n\\frac{a}{b}\n```",
        { width: 80, color: true }
    );
    const plain = md.replace(/\x1b\[[0-9;]*m/g, "");
    assert.ok(!md.includes("**"));
    assert.ok(md.includes("┌"));
    assert.ok(plain.includes("P = V × I × cos(φ)"));
    assert.ok(plain.includes("cos(45°)"));
    assert.ok(plain.includes("√2/2 W"));
    assert.ok(plain.includes("($50 and $100)"));
    assert.ok(plain.includes("\\frac{a}{b}"));
    assert.ok(!plain.includes("\\times"));
    assert.ok(!plain.includes("\\["));
}

async function runTuiWithScript(controller, stepsFn, { columns = 80, rows = 24, timeoutMs = 5000 } = {}) {
    const stdin = new MockStdin();
    const stdout = new MockStdout(columns, rows);
    const inst = render(React.createElement(ChatTuiApp, { controller }), {
        stdin,
        stdout,
        exitOnCtrlC: false
    });
    const timer = setTimeout(() => {
        throw new Error("TUI test timed out");
    }, timeoutMs);
    void stepsFn(stdin, stdout);
    await inst.waitUntilExit();
    clearTimeout(timer);
    return stdout.chunks.join("");
}

async function typeKeys(stdin, text, delayMs = 8) {
    for (const ch of text) {
        stdin.write(ch);
        await new Promise((r) => setTimeout(r, delayMs));
    }
}

async function testTuiSuite() {
    const baseController = {
        modelsDir: path.join(ROOT_DIR, "models"),
        workDir: ROOT_DIR,
        getInfo: () => ({
            modelName: "test.gguf",
            displayName: "test",
            backend: "cpu",
            sessionId: "s1",
            temperature: 0.6,
            contextUsed: 12,
            contextSize: 8192
        }),
        getInitialStaticItems: () => [
            { id: "b", kind: "banner", modelName: "test.gguf", backend: "cpu", sessionId: "s1" },
            { id: "t1", kind: "turn", userText: "My long question", assistantText: "**Answer**" }
        ],
        getInitialPromptHistory: () => [],
        listSessions: async () => [],
        runTurn: async () => {
            throw new Error("runTurn should NOT run on quit");
        },
        dispose: async () => {}
    };

    const rendered = renderToString(React.createElement(ChatTuiApp, { controller: baseController }), { columns: 80 });
    assert.ok(rendered.includes("You") && rendered.includes("test.gguf") && rendered.includes("Message test..."));

    // Slash-command dropdown + Ctrl+U clear + quit keypress
    const slashOut = await runTuiWithScript(baseController, async (stdin) => {
        await new Promise((r) => setTimeout(r, 40));
        await typeKeys(stdin, "/");
        await new Promise((r) => setTimeout(r, 40));
        await typeKeys(stdin, "\x15"); // Ctrl+U clears "/" without escape-sequence lag
        await new Promise((r) => setTimeout(r, 30));
        await typeKeys(stdin, "quit\r");
    });
    assert.ok(slashOut.includes("/compare") && slashOut.includes("/print"));

    // Type-ahead queue
    const seenTurns = [];
    const qOut = await runTuiWithScript(
        {
            ...baseController,
            runTurn: async (text, opts) => {
                seenTurns.push(text);
                opts?.onChunk?.("ok ");
                await new Promise((r) => setTimeout(r, 260));
                return { attachedFiles: [] };
            }
        },
        async (stdin) => {
            await new Promise((r) => setTimeout(r, 40));
            await typeKeys(stdin, "first\r");
            await new Promise((r) => setTimeout(r, 40));
            await typeKeys(stdin, "second queued\r", 5);
            const deadline = Date.now() + 3000;
            while (seenTurns.length < 2 && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 25));
            }
            await new Promise((r) => setTimeout(r, 300));
            await typeKeys(stdin, "quit\r");
        }
    );
    assert.deepEqual(seenTurns, ["first", "second queued"]);
    assert.ok(qOut.replace(/\x1b\[[0-9;]*m/g, "").includes("Queued (1)"));

    // Scrollback cap + incremental Static + narrow 80x24 compare
    const longChunk = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: single paragraph line`).join("\n");
    const capOut = await runTuiWithScript(
        {
            ...baseController,
            runTurn: async (_text, opts) => {
                for (const line of longChunk.split("\n")) {
                    opts?.onChunk?.(line + "\n");
                    await new Promise((r) => setTimeout(r, 3));
                }
                await new Promise((r) => setTimeout(r, 80));
                return { attachedFiles: [] };
            }
        },
        async (stdin) => {
            await new Promise((r) => setTimeout(r, 40));
            await typeKeys(stdin, "hi\r");
            await new Promise((r) => setTimeout(r, 450));
            await typeKeys(stdin, "quit\r");
        }
    );
    assert.ok(!capOut.includes("\x1b[H") && capOut.includes("lines above)"));

    const cmpOut = await runTuiWithScript(
        {
            ...baseController,
            runTurn: async (_t, opts) => {
                for (const b of ["# H\n\n", "Para A.\n\n", "Para B.\n\n", "Para C."]) {
                    opts?.onChunk?.(b);
                    await new Promise((r) => setTimeout(r, 20));
                }
                return { attachedFiles: [] };
            },
            previewCompareTargets: async () => ["m1", "m2"],
            runCompare: async (_t, { onLaneUpdate }) => {
                let text = "";
                for (let i = 1; i <= 35; i++) {
                    text += `Line ${i}: wrapped column line\n`;
                    onLaneUpdate(0, { text, status: "streaming" });
                    onLaneUpdate(1, { text, status: "streaming" });
                    await new Promise((r) => setTimeout(r, 5));
                }
                return {
                    results: [
                        { model: "m1", text, tokens: 35, elapsedSec: 1.0, tokPerSec: 5.0, stopped: false },
                        { model: "m2", text, tokens: 35, elapsedSec: 1.0, tokPerSec: 5.0, stopped: false }
                    ],
                    attachedFiles: ["sample.txt"],
                    skippedFiles: []
                };
            }
        },
        async (stdin) => {
            await new Promise((r) => setTimeout(r, 40));
            await typeKeys(stdin, "multi\r");
            await new Promise((r) => setTimeout(r, 200));
            await typeKeys(stdin, "/compare sim\r");
            await new Promise((r) => setTimeout(r, 60));
            await typeKeys(stdin, "go\r");
            await new Promise((r) => setTimeout(r, 450));
            await typeKeys(stdin, "quit\r");
        }
    );
    assert.ok(!cmpOut.includes("\x1b[H") && cmpOut.includes("Para A.") && cmpOut.includes("@sample.txt"));
}

async function testWebHtmlIntegrity() {
    const html = await fs.readFile(path.join(ROOT_DIR, "public", "index.html"), "utf8");
    for (const required of [
        "/vendor/marked.esm.js",
        "/vendor/latex-math.mjs",
        'id="modelSelect"',
        'id="systemSelect"',
        'id="tempSelect"',
        'id="statsBar"',
        'id="attachBar"',
        'id="attachBtn"',
        'id="queueBar"',
        "msg-copy-btn",
        "ArrowUp"
    ]) {
        assert.ok(html.includes(required), `Missing ${required} in public/index.html`);
    }
}

await testCliHelpAndSetup();
await testChatStoreAndCrossSessionHistory();
await testQolAndRuntime();
testMarkdownAndMath();
await testTuiSuite();
await testWebHtmlIntegrity();
console.log("ALL PORTABLE TESTS PASSED");
