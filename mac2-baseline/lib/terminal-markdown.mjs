// marked.lexer() -> ANSI text: headings, emphasis, MATH_MARK math, aligned code boxes, Unicode tables, lists, quotes, rules, and ANSI-preserving hard-wrap.
import { marked } from "marked";
import { formatMathMarkdown, MATH_MARK } from "./latex-math.mjs";

const E = "\x1b[";
const RESET = "\x1b[0m";
const mk = (on, off) => (s, c) => (c ? `${E}${on}m${s}${E}${off}m` : s);
const S = {
  bold: mk(1, 22), dim: mk(2, 22), italic: mk(3, 23), under: mk(4, 24), strike: mk(9, 29),
  cyan: mk(36, 39), yellow: mk(33, 39), magenta: mk(35, 39), blue: mk(34, 39), green: mk(32, 39), gray: mk(90, 39),
};
const ANSI_RE = /\x1b\[[0-9;]*m/g;
export const stripAnsi = (s) => String(s).replace(ANSI_RE, "");
export const visibleLength = (s) => [...stripAnsi(s)].length;
export const visibleWidth = visibleLength;

function decode(s) {
  return String(s).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function inline(tokens = [], c) {
  return tokens.map((t) => {
    switch (t.type) {
      case "strong": return S.bold(inline(t.tokens, c), c);
      case "em": return S.italic(inline(t.tokens, c), c);
      case "del": return S.strike(inline(t.tokens, c), c);
      case "codespan": {
        const txt = decode(t.text);
        if (txt.startsWith(MATH_MARK)) return S.cyan(txt.slice(1), c);
        return S.yellow(c ? txt : "`" + txt + "`", c);
      }
      case "link": {
        const txt = inline(t.tokens, c);
        return txt === t.href ? S.under(S.blue(txt, c), c) : `${S.under(S.blue(txt, c), c)}${S.gray(` (${t.href})`, c)}`;
      }
      case "image": return S.gray(`[image: ${t.text || t.href}]`, c);
      case "br": return "\n";
      case "escape": return decode(t.text);
      case "html": return decode(t.text);
      case "text": return t.tokens ? inline(t.tokens, c) : decode(t.text);
      default: return t.tokens ? inline(t.tokens, c) : decode(t.raw || t.text || "");
    }
  }).join("");
}

/**
 * ANSI-aware word wrap that preserves active SGR color/style codes across line breaks
 * and hard-wraps unbroken tokens wider than `width`.
 */
export function wrap(text, width, indent = "", firstIndent = "", { preserveLeading = false } = {}) {
  width = Math.max(8, width);
  const out = [];
  const rawParas = String(text).replace(/\t/g, "    ").split(/\r?\n/);

  for (let pi = 0; pi < rawParas.length; pi++) {
    const firstPre = pi === 0 ? firstIndent : indent;
    const nextPre = indent;
    const rawLine = rawParas[pi];
    const leadMatch = preserveLeading ? rawLine.match(/^( +)/) : null;
    const leadSpaces = leadMatch ? leadMatch[1] : "";
    const bodyLine = leadMatch ? rawLine.slice(leadSpaces.length) : rawLine;
    const words = bodyLine.split(/(\s+)/);
    let curPre = firstPre + leadSpaces;
    let line = curPre;
    let len = visibleLength(curPre);
    let activeCodes = [];

    const trackCodes = (seg) => {
      const m = seg.match(ANSI_RE);
      if (!m) return;
      for (const code of m) {
        if (code === RESET || code === "\x1b[39m" || code === "\x1b[22m" || code === "\x1b[23m" || code === "\x1b[24m" || code === "\x1b[29m") {
          if (code === RESET) activeCodes = [];
          else activeCodes.push(code);
        } else {
          activeCodes.push(code);
        }
      }
    };

    const pushLine = (trimmed) => {
      const clean = trimmed ? line.replace(/[ \t]+$/, "") : line;
      out.push(activeCodes.length ? clean + RESET : clean);
      curPre = nextPre + leadSpaces;
      line = curPre + activeCodes.join("");
      len = visibleLength(curPre);
    };

    for (const w of words) {
      if (!w) continue;
      const wl = visibleLength(w);
      const minLen = visibleLength(curPre);
      if (/^\s+$/.test(w)) {
        if (len > minLen && len + wl <= width) {
          line += w;
          len += wl;
        }
        continue;
      }
      if (len > minLen && len + wl > width) {
        pushLine(true);
      }
      if (visibleLength(curPre) + wl > width) {
        for (const piece of w.split(/(\x1b\[[0-9;]*m)/)) {
          if (!piece) continue;
          if (piece.startsWith("\x1b[")) {
            line += piece;
            trackCodes(piece);
            continue;
          }
          for (const g of piece) {
            if (len >= width) pushLine(false);
            line += g;
            len += 1;
          }
        }
      } else {
        line += w;
        len += wl;
        trackCodes(w);
      }
    }
    const clean = line.replace(/[ \t]+$/, "");
    out.push(activeCodes.length ? clean + RESET : clean);
  }
  return out.join("\n");
}

export function wrapAnsiText(text, maxWidth = 78, firstLinePrefix = "", otherLinePrefix = "") {
  return wrap(text, maxWidth, otherLinePrefix, firstLinePrefix);
}

function table(t, width, c) {
  const head = t.header.map((h) => inline(h.tokens, c));
  const rows = t.rows.map((r) => r.map((cell) => inline(cell.tokens, c)));
  const n = head.length;
  const w = head.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] || ""))));
  const avail = width - (3 * n + 1);
  while (w.reduce((a, b) => a + b, 0) > avail && Math.max(...w) > 6) {
    const i = w.indexOf(Math.max(...w));
    w[i]--;
  }
  const cellLines = (s, cw) => wrap(s, cw).split("\n");
  const pad = (s, cw) => s + " ".repeat(Math.max(0, cw - visibleLength(s)));
  const line = (l, m, r) => S.gray(l + w.map((cw) => "─".repeat(cw + 2)).join(m) + r, c);
  const row = (cells, bold) => {
    const ls = cells.map((s, i) => cellLines(s || "", w[i]));
    const h = Math.max(...ls.map((x) => x.length));
    const outRows = [];
    for (let k = 0; k < h; k++) {
      outRows.push(S.gray("│", c) + ls.map((x, i) => " " + pad(bold ? S.bold(x[k] || "", c) : x[k] || "", w[i]) + " ").join(S.gray("│", c)) + S.gray("│", c));
    }
    return outRows.join("\n");
  };
  return [line("┌", "┬", "┐"), row(head, true), line("├", "┼", "┤"), ...rows.map((r) => row(r)), line("└", "┴", "┘")].join("\n");
}

function block(t, width, c, depth = 0) {
  switch (t.type) {
    case "heading": {
      const txt = inline(t.tokens, c);
      const marks = { 1: S.magenta, 2: S.cyan, 3: S.green };
      return (marks[t.depth] || ((s) => s))(S.bold(wrap(txt, width), c), c)
        + (t.depth === 1 ? "\n" + S.gray("═".repeat(Math.min(width, visibleLength(txt))), c) : "");
    }
    case "paragraph": return wrap(inline(t.tokens, c), width, "", "", { preserveLeading: true });
    case "text": return wrap(t.tokens ? inline(t.tokens, c) : decode(t.text), width, "", "", { preserveLeading: true });
    case "code": {
      const lines = t.text.replace(/\t/g, "    ").replace(/\n$/, "").split("\n");
      const inner = Math.max(10, Math.min(width - 4, Math.max(...lines.map((l) => visibleLength(l)), visibleLength(t.lang || "") + 2)));
      const label = t.lang ? ` ${t.lang} ` : "";
      const top = S.gray("┌─" + label + "─".repeat(Math.max(0, inner + 1 - visibleLength(label))) + "┐", c);
      const body = lines
        .flatMap((l) => wrap(l, inner, "", "", { preserveLeading: true }).split("\n"))
        .map((l) => S.gray("│ ", c) + S.yellow(l, c) + " ".repeat(Math.max(0, inner - visibleLength(l))) + S.gray(" │", c));
      return [top, ...body, S.gray("└" + "─".repeat(inner + 2) + "┘", c)].join("\n");
    }
    case "blockquote": {
      const inner = t.tokens.map((x) => block(x, width - 2, c, depth)).join("\n\n");
      return inner.split("\n").map((l) => S.gray("▎ ", c) + S.italic(l, c)).join("\n");
    }
    case "list": {
      return t.items.map((it, i) => {
        const bullet = t.ordered ? `${(t.start || 1) + i}.` : ["•", "◦", "▪"][depth % 3];
        const check = it.task ? (it.checked ? "☑ " : "☐ ") : "";
        const pre = "  ".repeat(depth + 1) + bullet + " ";
        const ind = " ".repeat(visibleLength(pre));
        const parts = it.tokens.map((x, xi) => {
          if (x.type === "list") return block(x, width, c, depth + 1);
          const rawBody = (xi === 0 ? check : "") + (x.tokens ? inline(x.tokens, c) : decode(x.text || ""));
          const body = xi > 0 ? rawBody.replace(/^ +/, "") : rawBody;
          return wrap(body, width, ind, xi === 0 ? pre : ind);
        });
        return parts.join("\n");
      }).join("\n");
    }
    case "table": return table(t, width, c);
    case "hr": return S.gray("─".repeat(Math.min(width, 60)), c);
    case "space": return null;
    case "html": return wrap(decode(t.text), width);
    default: return t.raw ? wrap(t.raw, width) : null;
  }
}

/** Lex markdown into top-level block tokens (with LaTeX math pre-normalized). */
export function lexBlocks(md) {
  return marked.lexer(formatMathMarkdown(String(md || "")), { gfm: true, breaks: true });
}

export function renderTokens(tokens, { width = 80, color = true } = {}) {
  return tokens.map((t) => block(t, width, color)).filter((x) => x != null && x !== "").join("\n\n");
}

export function renderTerminalMarkdown(md, { width = process.stdout.columns || 80, color = !!process.stdout.isTTY } = {}) {
  return renderTokens(lexBlocks(md), { width: Math.max(20, width - 1), color });
}
