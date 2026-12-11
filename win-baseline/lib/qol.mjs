import { spawn } from "child_process";
import { statSync } from "fs";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

export const SYSTEM_PRESETS = [
    {
        name: "Concise",
        prompt: "You are a helpful, concise assistant."
    },
    {
        name: "Coder",
        prompt: "You are a senior software engineer. Provide clean, idiomatic code and brief, direct explanations."
    },
    {
        name: "Reviewer",
        prompt: "You are a strict code reviewer. Identify bugs, edge cases, and security or performance issues concisely."
    },
    {
        name: "JSON Extractor",
        prompt: "Extract the requested structured data and return only valid JSON with no extra prose."
    }
];

const IGNORED_DIRS = new Set(["node_modules", ".git", "models", "chats"]);
const MAX_FILE_BYTES = 64 * 1024;

function runClipboardCommand(cmd, args, inputBuffer) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`));
        });
        child.stdin.end(inputBuffer);
    });
}

export async function copyToClipboard(text) {
    if (process.platform === "win32") {
        const utf16 = Buffer.from("\ufeff" + text, "utf16le");
        await runClipboardCommand("clip.exe", [], utf16);
        return;
    }
    if (process.platform === "darwin") {
        await runClipboardCommand("pbcopy", [], Buffer.from(text, "utf8"));
        return;
    }
    const candidates = [
        ["wl-copy", []],
        ["xclip", ["-selection", "clipboard"]],
        ["xsel", ["--clipboard", "--input"]]
    ];
    let lastErr = null;
    for (const [cmd, args] of candidates) {
        try {
            await runClipboardCommand(cmd, args, Buffer.from(text, "utf8"));
            return;
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error("No clipboard utility found (tried wl-copy, xclip, xsel)");
}

export function extractLastCodeBlock(markdown) {
    const matches = [...String(markdown || "").matchAll(/```[^\n]*\r?\n([\s\S]*?)```/g)];
    if (matches.length === 0) return null;
    return matches[matches.length - 1][1].replace(/\r?\n$/, "");
}

export async function completeAtPath(rawPartial, baseDir) {
    const partial = rawPartial.replace(/\\/g, "/");
    const slashIdx = partial.lastIndexOf("/");
    const dirRel = slashIdx >= 0 ? partial.slice(0, slashIdx) : "";
    const prefix = slashIdx >= 0 ? partial.slice(slashIdx + 1) : partial;
    const targetDir = path.resolve(baseDir, dirRel || ".");

    try {
        const entries = await fs.readdir(targetDir, { withFileTypes: true });
        const matches = [];
        for (const entry of entries) {
            if (!dirRel && IGNORED_DIRS.has(entry.name)) continue;
            if (!entry.name.toLowerCase().startsWith(prefix.toLowerCase())) continue;
            const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
            matches.push({
                name: entry.name,
                rel: entry.isDirectory() ? `${rel}/` : rel,
                isDir: entry.isDirectory()
            });
        }
        matches.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.rel.localeCompare(b.rel));
        return matches.slice(0, 8);
    } catch {
        return [];
    }
}

function cleanDroppedCandidate(raw) {
    let s = String(raw || "").trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1);
    }
    if (/^file:\/\//i.test(s)) {
        try {
            s = fileURLToPath(s);
        } catch {
            // Keep original if malformed file URI
        }
    }
    // Unescape POSIX shell-escaped spaces/chars when dragging in macOS/Linux terminals
    if (!/^[A-Za-z]:[\\/]|^\\\\/.test(s)) {
        s = s.replace(/\\([ '"()&;<>|*?[\]$`!#])/g, "$1");
    }
    return s;
}

function splitQuotedArgs(text) {
    const tokens = [];
    const re = /"([^"]+)"|'([^']+)'|((?:\\.|[^\s])+)/g;
    for (const m of String(text).matchAll(re)) {
        tokens.push(m[1] ?? m[2] ?? m[3]);
    }
    return tokens;
}

/**
 * If a terminal paste consists solely of one or more existing file paths (from
 * OS drag-and-drop), normalizes them into @path tokens with a trailing space.
 */
export function normalizeDroppedFilePaste(pastedText, baseDir) {
    const trimmed = String(pastedText || "").trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed)) return pastedText;

    const candidates = [];
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 1) {
        candidates.push(...lines);
    } else {
        const singleClean = cleanDroppedCandidate(trimmed);
        if (/^(?:[A-Za-z]:[\\/]|file:\/\/|\\\\|\/)/i.test(trimmed)) {
            try {
                if (statSync(path.resolve(baseDir, singleClean)).isFile()) {
                    return singleClean.includes(" ") ? `@"${singleClean}" ` : `@${singleClean} `;
                }
            } catch {
                // Fall through to multi-token check
            }
        }
        const parts = splitQuotedArgs(trimmed);
        if (parts.length === 0) return pastedText;
        candidates.push(...parts);
    }

    const formatted = [];
    for (const raw of candidates) {
        const cleaned = cleanDroppedCandidate(raw);
        if (!cleaned || !/^(?:[A-Za-z]:[\\/]|\\\\|\/|\.\.?[\\/])/i.test(raw.replace(/^["']|["']$/g, ""))) {
            return pastedText;
        }
        try {
            const fullPath = path.resolve(baseDir, cleaned);
            if (!statSync(fullPath).isFile()) return pastedText;
            formatted.push(cleaned.includes(" ") ? `@"${cleaned}"` : `@${cleaned}`);
        } catch {
            return pastedText;
        }
    }

    return formatted.length > 0 ? `${formatted.join(" ")} ` : pastedText;
}

function decodeReadableTextBuffer(buf) {
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
        return buf.subarray(2).toString("utf16le");
    }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        const swapped = Buffer.from(buf.subarray(2));
        swapped.swap16();
        return swapped.toString("utf16le");
    }
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
}

export async function expandAtFiles(promptText, baseDir) {
    const attachments = [];
    const skippedFiles = [];
    const seenPaths = new Set();

    const tryAttach = async (rawRef, isExplicitAt = false) => {
        const cleaned = cleanDroppedCandidate(rawRef);
        if (!cleaned) return false;
        const stripped = isExplicitAt ? cleaned : cleaned.replace(/[),.;:!?]+$/, "");
        if (!stripped) return false;
        const fullPath = path.resolve(baseDir, stripped);
        if (seenPaths.has(fullPath)) return true;

        try {
            const stat = await fs.stat(fullPath);
            if (!stat.isFile()) return false;
            const buf = await fs.readFile(fullPath);
            seenPaths.add(fullPath);
            const displayRef = path.isAbsolute(stripped) ? path.basename(fullPath) : stripped;
            const decoded = decodeReadableTextBuffer(buf);
            if (decoded === null) {
                skippedFiles.push({ ref: displayRef, reason: "binary/image" });
                return true;
            }

            const truncated = decoded.length > MAX_FILE_BYTES;
            const content = truncated ? decoded.slice(0, MAX_FILE_BYTES) : decoded;
            attachments.push({
                ref: displayRef,
                content,
                truncated,
                bytes: buf.length
            });
            return true;
        } catch {
            return false;
        }
    };

    // 1. Explicit @file references (@"path with spaces", @'path', or @path)
    for (const m of promptText.matchAll(/(^|\s)@(?:(?:"([^"\r\n]+)")|(?:'([^'\r\n]+)')|([^\s]+))/g)) {
        const ref = m[2] ?? m[3] ?? m[4];
        const explicitQuoted = Boolean(m[2] || m[3]);
        await tryAttach(explicitQuoted ? ref : ref.replace(/[),.;:!?]+$/, ""), explicitQuoted);
    }

    // 2. Quoted or URI dropped file paths ("C:\dir\my file.txt", '/tmp/a b', file://...)
    for (const m of promptText.matchAll(/(?:"((?:[A-Za-z]:[\\/]|file:\/\/|\\\\|\/)[^"\r\n]+)")|(?:'((?:[A-Za-z]:[\\/]|file:\/\/|\\\\|\/)[^'\r\n]+)')|(file:\/\/[^\s]+)/gi)) {
        const ref = m[1] ?? m[2] ?? m[3];
        await tryAttach(ref, Boolean(m[1] || m[2]));
    }

    // 3. Unquoted absolute file paths (including spaces via progressively trimming trailing words)
    for (const line of promptText.split(/\r?\n/)) {
        for (const m of line.matchAll(/(^|\s)((?:[A-Za-z]:[\\/]|\\\\|\/)[^\r\n]*)/g)) {
            const slice = m[2];
            if (/^https?:\/\//i.test(slice)) continue;
            // Try full unescaped slice down to shorter space-split prefixes
            const words = slice.split(/(?<!\\)\s+/);
            for (let len = words.length; len >= 1; len--) {
                const candidate = words.slice(0, len).join(" ");
                if (await tryAttach(candidate, false)) break;
            }
        }
    }

    if (attachments.length === 0) {
        return { expandedPrompt: promptText, attachedFiles: [], skippedFiles };
    }

    const fileBlocks = attachments.map((att) => {
        const note = att.truncated ? ` (truncated to ${MAX_FILE_BYTES} of ${att.bytes} bytes)` : "";
        return `<file path="${att.ref}"${note}>\n${att.content}\n</file>`;
    });

    return {
        expandedPrompt: `${promptText}\n\n${fileBlocks.join("\n\n")}`,
        attachedFiles: attachments.map((a) => a.ref),
        skippedFiles
    };
}

function formatExportStamp(iso) {
    if (!iso) return "";
    return String(iso).replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

export function formatSessionMarkdown(doc) {
    const lines = [
        `# ${doc.title || doc.id}`,
        "",
        `- **Session:** \`${doc.id}\``,
        `- **Model:** \`${doc.model || "unknown"}\``,
        `- **Created:** ${formatExportStamp(doc.createdAt || doc.updatedAt)}`,
        `- **Updated:** ${formatExportStamp(doc.updatedAt || doc.createdAt)}`,
        "",
        "---",
        ""
    ];

    for (const msg of doc.messages || []) {
        const stamp = formatExportStamp(msg.timestamp);
        const atSuffix = stamp ? ` — ${stamp}` : "";

        if (msg.role === "user") {
            lines.push(`## You${atSuffix}`, "");
            if (Array.isArray(msg.attachedFiles) && msg.attachedFiles.length > 0) {
                lines.push(`*Attached:* ${msg.attachedFiles.map((f) => `\`@${f}\``).join(", ")}`, "");
            }
            lines.push(msg.text || "", "");
        } else if (msg.role === "compare") {
            lines.push(`## Compare (${msg.mode || "simultaneous"})${atSuffix}`, "");
            for (const r of msg.results || []) {
                const stats = typeof r.tokens === "number"
                    ? ` (${r.tokens} tok · ${r.tokPerSec ?? 0} tok/s · ${r.elapsedSec ?? 0}s)`
                    : "";
                const suffix = r.stopped ? " *(stopped)*" : "";
                lines.push(`### ${r.model || "Model"}${stats}${suffix}`, "", r.text || "_(empty)_", "");
            }
        } else {
            const suffix = msg.stopped ? " *(stopped)*" : "";
            lines.push(`## Assistant${suffix}${atSuffix}`, "", msg.text || "_(empty)_", "");
        }
    }

    return lines.join("\n");
}

export async function exportSessionMarkdown(doc, chatsDir) {
    await fs.mkdir(chatsDir, { recursive: true });
    const outPath = path.join(chatsDir, `${doc.id}.md`);
    await fs.writeFile(outPath, formatSessionMarkdown(doc), "utf8");
    return outPath;
}
