// marked.lexer() -> ANSI text: headings, emphasis, code, framed fences, Unicode tables, lists, quotes, rules.
import { marked } from "marked";
import { formatMathMarkdown, MATH_MARK } from "./latex-math.mjs";

const E = "\x1b[";
const mk = (on, off) => (s, c) => (c ? `${E}${on}m${s}${E}${off}m` : s);
const S = {
  bold: mk(1, 22), dim: mk(2, 22), italic: mk(3, 23), under: mk(4, 24), strike: mk(9, 29),
  cyan: mk(36, 39), yellow: mk(33, 39), magenta: mk(35, 39), blue: mk(34, 39), green: mk(32, 39), gray: mk(90, 39),
};
const ANSI_RE = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s) => [...String(s).replace(ANSI_RE, "")].length;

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
        if (txt.startsWith(MATH_MARK)) return S.cyan(txt.slice(1), c); // converted LaTeX: math, not code
        return S.yellow(c ? txt : "`" + txt + "`", c);
      }
      case "link": { const txt = inline(t.tokens, c); return txt === t.href ? S.under(S.blue(txt, c), c) : `${S.under(S.blue(txt, c), c)}${S.gray(` (${t.href})`, c)}`; }
      case "image": return S.gray(`[image: ${t.text || t.href}]`, c);
      case "br": return "\n";
      case "escape": return decode(t.text);
      case "html": return decode(t.text);
      case "text": return t.tokens ? inline(t.tokens, c) : decode(t.text);
      default: return t.tokens ? inline(t.tokens, c) : decode(t.raw || t.text || "");
    }
  }).join("");
}

/** ANSI-aware word wrap; never breaks a word unless it is longer than the line. */
export function wrap(text, width, indent = "") {
  width = Math.max(8, width);
  const out = [];
  for (const para of String(text).split("\n")) {
    const words = para.split(/(\s+)/);
    let line = "", len = 0;
    for (const w of words) {
      if (!w) continue;
      const wl = visibleLength(w);
      if (/^\s+$/.test(w)) { if (len && len + wl <= width) { line += w; len += wl; } continue; }
      if (len + wl > width && len) { out.push(line.replace(/\s+$/, "")); line = ""; len = 0; }
      if (wl > width) { // hard-split an overlong word (visible chars only)
        let chunk = "", cl = 0;
        for (const ch of w.split(/(\x1b\[[0-9;]*m)/)) {
          if (ch.startsWith("\x1b[")) { chunk += ch; continue; }
          for (const g of ch) { if (cl >= width) { out.push(chunk); chunk = ""; cl = 0; } chunk += g; cl++; }
        }
        line = chunk; len = cl; continue;
      }
      line += w; len += wl;
    }
    out.push(line.replace(/\s+$/, ""));
  }
  return out.map((l, i) => (i === 0 ? l : indent + l)).join("\n");
}

function table(t, width, c) {
  const head = t.header.map((h) => inline(h.tokens, c));
  const rows = t.rows.map((r) => r.map((cell) => inline(cell.tokens, c)));
  const n = head.length;
  let w = head.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] || ""))));
  const avail = width - (3 * n + 1);
  while (w.reduce((a, b) => a + b, 0) > avail && Math.max(...w) > 6) { const i = w.indexOf(Math.max(...w)); w[i]--; }
  const cellLines = (s, cw) => wrap(s, cw).split("\n");
  const pad = (s, cw) => s + " ".repeat(Math.max(0, cw - visibleLength(s)));
  const line = (l, m, r) => S.gray(l + w.map((cw) => "─".repeat(cw + 2)).join(m) + r, c);
  const row = (cells, bold) => {
    const ls = cells.map((s, i) => cellLines(s || "", w[i]));
    const h = Math.max(...ls.map((x) => x.length));
    const outRows = [];
    for (let k = 0; k < h; k++) outRows.push(S.gray("│", c) + ls.map((x, i) => " " + pad(bold ? S.bold(x[k] || "", c) : x[k] || "", w[i]) + " ").join(S.gray("│", c)) + S.gray("│", c));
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
    case "paragraph": return wrap(inline(t.tokens, c), width);
    case "text": return wrap(t.tokens ? inline(t.tokens, c) : decode(t.text), width);
    case "code": {
      const lines = t.text.replace(/\n$/, "").split("\n");
      const inner = Math.max(10, Math.min(width - 4, Math.max(...lines.map((l) => visibleLength(l)), visibleLength(t.lang || "") + 2)));
      const label = t.lang ? ` ${t.lang} ` : "";
      const top = S.gray("┌─" + label + "─".repeat(Math.max(0, inner + 1 - visibleLength(label))) + "┐", c);
      const body = lines.flatMap((l) => wrap(l, inner).split("\n")).map((l) => S.gray("│ ", c) + S.yellow(l, c) + " ".repeat(Math.max(0, inner - visibleLength(l))) + S.gray(" │", c));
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
        const pre = "  ".repeat(depth) + bullet + " ";
        const ind = " ".repeat(visibleLength(pre));
        const parts = it.tokens.map((x) => x.type === "list" ? block(x, width, c, depth + 1)
          : wrap(check + (x.tokens ? inline(x.tokens, c) : decode(x.text || "")), width - ind.length, ind));
        return pre + parts.join("\n");
      }).join("\n");
    }
    case "table": return table(t, width, c);
    case "hr": return S.gray("─".repeat(Math.min(width, 60)), c);
    case "space": return null;
    case "html": return wrap(decode(t.text), width);
    default: return t.raw ? wrap(t.raw, width) : null;
  }
}

/** Lex markdown into top-level block tokens (exposed so the TUI can flush completed blocks). */
export function lexBlocks(md) {
  return marked.lexer(formatMathMarkdown(String(md || "")), { gfm: true, breaks: true });
}

export function renderTokens(tokens, { width = 80, color = true } = {}) {
  return tokens.map((t) => block(t, width, color)).filter((x) => x != null && x !== "").join("\n\n");
}

export function renderTerminalMarkdown(md, { width = process.stdout.columns || 80, color = !!process.stdout.isTTY } = {}) {
  return renderTokens(lexBlocks(md), { width: Math.max(20, width - 1), color });
}
