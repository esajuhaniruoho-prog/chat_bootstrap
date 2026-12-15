import { marked } from "marked";
import { formatMathMarkdown } from "./latex-math.mjs";

const ANSI = {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    italic: "\x1b[3m",
    underline: "\x1b[4m",
    strike: "\x1b[9m",
    cyan: "\x1b[36m",
    blue: "\x1b[94m",
    brightCyan: "\x1b[96m",
    brightWhite: "\x1b[97m",
    yellow: "\x1b[33m",
    gray: "\x1b[90m"
};

export function stripAnsi(str) {
    return str.replace(/\x1b\[[0-9;]*m/g, "");
}

export function visibleWidth(str) {
    return stripAnsi(str).length;
}

/**
 * Word-wraps a single paragraph/line to maxWidth while preserving ANSI SGR codes
 * across line breaks.
 */
export function wrapAnsiText(text, maxWidth = 78, firstLinePrefix = "", otherLinePrefix = "") {
    const width = Math.max(20, maxWidth);
    const lines = [];
    const rawLines = String(text).split(/\r?\n/);

    for (let li = 0; li < rawLines.length; li++) {
        const prefix = li === 0 ? firstLinePrefix : otherLinePrefix;
        const nextPrefix = otherLinePrefix;
        const words = rawLines[li].split(/( +)/);
        let current = prefix;
        let currentWidth = visibleWidth(prefix);
        let activeCodes = [];

        const trackCodes = (segment) => {
            const matches = segment.match(/\x1b\[[0-9;]*m/g);
            if (!matches) return;
            for (const code of matches) {
                if (code === ANSI.reset) activeCodes = [];
                else activeCodes.push(code);
            }
        };

        const flushLongToken = (token) => {
            const pieces = token.split(/(\x1b\[[0-9;]*m)/g);
            for (const piece of pieces) {
                if (!piece) continue;
                if (/^\x1b\[[0-9;]*m$/.test(piece)) {
                    current += piece;
                    trackCodes(piece);
                    continue;
                }
                for (const ch of piece) {
                    if (currentWidth >= width) {
                        if (activeCodes.length > 0) current += ANSI.reset;
                        lines.push(current);
                        current = nextPrefix + activeCodes.join("");
                        currentWidth = visibleWidth(nextPrefix);
                    }
                    current += ch;
                    currentWidth += 1;
                }
            }
        };

        for (const token of words) {
            if (!token) continue;
            const isSpaces = /^ +$/.test(token);
            const tokWidth = visibleWidth(token);

            if (isSpaces) {
                if (currentWidth > visibleWidth(prefix)) {
                    if (currentWidth + tokWidth <= width) {
                        current += token;
                        currentWidth += tokWidth;
                    }
                }
                continue;
            }

            if (currentWidth > visibleWidth(prefix) && currentWidth + tokWidth > width) {
                if (activeCodes.length > 0) current += ANSI.reset;
                lines.push(current);
                current = nextPrefix + activeCodes.join("");
                currentWidth = visibleWidth(nextPrefix);
            }

            if (visibleWidth(nextPrefix) + tokWidth > width) {
                flushLongToken(token);
            } else {
                current += token;
                currentWidth += tokWidth;
                trackCodes(token);
            }
        }

        if (activeCodes.length > 0) current += ANSI.reset;
        lines.push(current);
    }

    return lines.join("\n");
}

function renderInline(tokens, color = true) {
    if (!tokens || tokens.length === 0) return "";
    const c = (code) => (color ? code : "");
    let out = "";

    for (const tok of tokens) {
        switch (tok.type) {
            case "text":
                out += tok.tokens ? renderInline(tok.tokens, color) : tok.text;
                break;
            case "escape":
                out += tok.text;
                break;
            case "strong":
                out += c(ANSI.bold + ANSI.brightWhite) + renderInline(tok.tokens, color) + c(ANSI.reset);
                break;
            case "em":
                out += c(ANSI.italic) + renderInline(tok.tokens, color) + c(ANSI.reset);
                break;
            case "del":
                out += c(ANSI.strike + ANSI.gray) + renderInline(tok.tokens, color) + c(ANSI.reset);
                break;
            case "codespan":
                out += c(ANSI.cyan) + tok.text + c(ANSI.reset);
                break;
            case "br":
                out += "\n";
                break;
            case "link": {
                const label = renderInline(tok.tokens, color) || tok.text || tok.href;
                if (tok.href && tok.href !== tok.text) {
                    out += `${c(ANSI.underline + ANSI.blue)}${label}${c(ANSI.reset)} ${c(ANSI.gray)}(${tok.href})${c(ANSI.reset)}`;
                } else {
                    out += `${c(ANSI.underline + ANSI.blue)}${label}${c(ANSI.reset)}`;
                }
                break;
            }
            case "image":
                out += `${c(ANSI.gray)}[image: ${tok.text || tok.href}]${c(ANSI.reset)}`;
                break;
            case "html":
                out += tok.text;
                break;
            default:
                out += tok.raw || tok.text || "";
                break;
        }
    }

    return out;
}

function renderTable(token, width, color) {
    const c = (code) => (color ? code : "");
    const headers = token.header.map((cell) => renderInline(cell.tokens, color));
    const rows = token.rows.map((row) => row.map((cell) => renderInline(cell.tokens, color)));
    const allRows = [headers, ...rows];
    const colCount = headers.length;

    const colWidths = new Array(colCount).fill(3);
    for (const row of allRows) {
        for (let i = 0; i < colCount; i++) {
            colWidths[i] = Math.max(colWidths[i], visibleWidth(row[i] || ""));
        }
    }

    const totalNeeded = colWidths.reduce((a, b) => a + b, 0) + colCount * 3 + 1;
    if (totalNeeded > width && colCount > 0) {
        const avail = Math.max(colCount * 4, width - colCount * 3 - 1);
        const scale = avail / colWidths.reduce((a, b) => a + b, 1);
        for (let i = 0; i < colCount; i++) {
            colWidths[i] = Math.max(4, Math.floor(colWidths[i] * scale));
        }
    }

    const padCell = (text, w, align) => {
        const vw = visibleWidth(text);
        if (vw > w) {
            const plain = stripAnsi(text);
            return plain.slice(0, Math.max(1, w - 1)) + "…";
        }
        const pad = w - vw;
        if (align === "right") return " ".repeat(pad) + text;
        if (align === "center") {
            const left = Math.floor(pad / 2);
            return " ".repeat(left) + text + " ".repeat(pad - left);
        }
        return text + " ".repeat(pad);
    };

    const hLine = (l, m, r) => c(ANSI.gray) + l + colWidths.map((w) => "─".repeat(w + 2)).join(m) + r + c(ANSI.reset);
    const formatRow = (cells, bold = false) =>
        c(ANSI.gray) + "│ " + c(ANSI.reset) +
        cells.map((cell, i) => {
            const padded = padCell(cell || "", colWidths[i], token.align?.[i]);
            return bold ? c(ANSI.bold + ANSI.brightWhite) + padded + c(ANSI.reset) : padded;
        }).join(c(ANSI.gray) + " │ " + c(ANSI.reset)) +
        c(ANSI.gray) + " │" + c(ANSI.reset);

    const out = [hLine("┌", "┬", "┐"), formatRow(headers, true), hLine("├", "┼", "┤")];
    for (const row of rows) {
        out.push(formatRow(row, false));
    }
    out.push(hLine("└", "┴", "┘"));
    return out.join("\n");
}

function renderBlocks(tokens, width, color, indent = "") {
    const c = (code) => (color ? code : "");
    const parts = [];

    for (const tok of tokens) {
        switch (tok.type) {
            case "space":
                break;
            case "heading": {
                const text = renderInline(tok.tokens, color);
                const headingColor = tok.depth <= 2 ? ANSI.bold + ANSI.brightCyan : ANSI.bold + ANSI.cyan;
                parts.push(wrapAnsiText(`${c(headingColor)}${text}${c(ANSI.reset)}`, width, indent, indent));
                break;
            }
            case "paragraph": {
                const text = renderInline(tok.tokens, color);
                parts.push(wrapAnsiText(text, width, indent, indent));
                break;
            }
            case "text": {
                const text = tok.tokens ? renderInline(tok.tokens, color) : tok.text;
                parts.push(wrapAnsiText(text, width, indent, indent));
                break;
            }
            case "code": {
                const lang = tok.lang ? tok.lang.trim() : "code";
                const top = `${indent}${c(ANSI.gray)}┌─ ${lang}${c(ANSI.reset)}`;
                const codeLines = tok.text.split(/\r?\n/).map((line) => `${indent}${c(ANSI.gray)}│ ${c(ANSI.cyan)}${line}${c(ANSI.reset)}`);
                const bottom = `${indent}${c(ANSI.gray)}└─${c(ANSI.reset)}`;
                parts.push([top, ...codeLines, bottom].join("\n"));
                break;
            }
            case "blockquote": {
                const inner = renderBlocks(tok.tokens, Math.max(24, width - 2), color, "");
                const quoted = inner
                    .split("\n")
                    .map((line) => `${indent}${c(ANSI.gray)}│ ${c(ANSI.italic)}${line}${c(ANSI.reset)}`)
                    .join("\n");
                parts.push(quoted);
                break;
            }
            case "list": {
                const itemLines = [];
                const startNum = typeof tok.start === "number" ? tok.start : 1;
                tok.items.forEach((item, idx) => {
                    const markerPlain = tok.ordered ? `${startNum + idx}. ` : "• ";
                    const markerStyled = `${indent}${c(ANSI.cyan)}${markerPlain}${c(ANSI.reset)}`;
                    const subIndent = `${indent}${" ".repeat(markerPlain.length)}`;
                    const inlineToks = item.tokens?.filter((t) => t.type === "text" || t.type === "paragraph") || [];
                    const nestedLists = item.tokens?.filter((t) => t.type === "list") || [];

                    if (inlineToks.length > 0) {
                        const firstText = inlineToks.map((t) => (t.tokens ? renderInline(t.tokens, color) : t.text)).join(" ");
                        itemLines.push(wrapAnsiText(firstText, width, markerStyled, subIndent));
                    } else {
                        const rendered = renderBlocks(item.tokens || [], width, color, "");
                        itemLines.push(wrapAnsiText(rendered, width, markerStyled, subIndent));
                    }
                    for (const sub of nestedLists) {
                        itemLines.push(renderBlocks([sub], width, color, subIndent));
                    }
                });
                parts.push(itemLines.join("\n"));
                break;
            }
            case "table":
                parts.push(renderTable(tok, width, color));
                break;
            case "hr":
                parts.push(`${indent}${c(ANSI.gray)}${"─".repeat(Math.min(48, Math.max(16, width - indent.length)))}${c(ANSI.reset)}`);
                break;
            case "html":
                parts.push(wrapAnsiText(tok.text.trimEnd(), width, indent, indent));
                break;
            default:
                if (tok.raw) parts.push(wrapAnsiText(tok.raw.trimEnd(), width, indent, indent));
                break;
        }
    }

    return parts.filter(Boolean).join("\n\n");
}

/**
 * Renders full Markdown into ANSI rich-text wrapped cleanly to `width` columns.
 */
export function renderTerminalMarkdown(markdown, { width = 80, color = true } = {}) {
    if (!markdown) return "";
    const normalized = formatMathMarkdown(markdown);
    const tokens = marked.lexer(normalized, { gfm: true, breaks: true });
    return renderBlocks(tokens, Math.max(24, width), color);
}
