// LaTeX math -> readable Unicode. Shared by the terminal renderer and the browser (served at /vendor/latex-math.mjs).
const SYM = {
  times: "×", div: "÷", pm: "±", mp: "∓", cdot: "·", circ: "°", degree: "°", infty: "∞", approx: "≈", neq: "≠", ne: "≠",
  leq: "≤", le: "≤", geq: "≥", ge: "≥", to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒", Leftrightarrow: "⇔",
  uparrow: "↑", downarrow: "↓", updownarrow: "↕", Uparrow: "⇑", Downarrow: "⇓", leftrightarrow: "↔", Leftarrow: "⇐",
  mapsto: "↦", implies: "⟹", iff: "⟺", rightleftharpoons: "⇌", longrightarrow: "⟶", gets: "←", uparrows: "⇈",
  sim: "∼", simeq: "≃", equiv: "≡", cong: "≅", ll: "≪", gg: "≫", perp: "⊥", parallel: "∥", angle: "∠", therefore: "∴", because: "∵",
  forall: "∀", exists: "∃", hbar: "ℏ", ell: "ℓ", Re: "ℜ", Im: "ℑ", oint: "∮", star: "⋆", bullet: "•", checkmark: "✓",
  sum: "∑", prod: "∏", int: "∫", partial: "∂", nabla: "∇", sqrt: "√", propto: "∝", in: "∈", notin: "∉", subset: "⊂", supset: "⊃",
  cup: "∪", cap: "∩", empty: "∅", emptyset: "∅", cdots: "⋯", ldots: "…", dots: "…",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ",
  iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ",
  phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  quad: " ", qquad: "  ", ",": " ", ";": " ", "!": "", left: "", right: "", displaystyle: "",
};
const SUP = { 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹", "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ", x: "ˣ" };
const SUB = { 0: "₀", 1: "₁", 2: "₂", 3: "₃", 4: "₄", 5: "₅", 6: "₆", 7: "₇", 8: "₈", 9: "⁹", "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎" };

function braced(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}" && --depth === 0) return [s.slice(i + 1, j), j + 1];
  }
  return [s.slice(i + 1), s.length];
}
function arg(s, i) {
  while (s[i] === " ") i++;
  if (s[i] === "{") return braced(s, i);
  return [s[i] || "", i + 1];
}
const script = (txt, map, mark) => [...txt].every((c) => map[c]) ? [...txt].map((c) => map[c]).join("")
  : /^[\w.]+$/.test(txt) ? `${mark}${txt}` : `${mark}(${txt})`;
const ATOM = /^[\w.√′α-ωΑ-Ω∞₀-₉⁰-⁹]+$/;
const ACCENT = { hat: "\u0302", widehat: "\u0302", bar: "\u0304", overline: "\u0305", vec: "\u20D7", dot: "\u0307", ddot: "\u0308", tilde: "\u0303", widetilde: "\u0303" };
const BB = { R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ", C: "ℂ", P: "ℙ", E: "𝔼", H: "ℍ" };
const PROSE_SYM = new Set(Object.keys(SYM).filter((k) => k.length >= 3 && /^[A-Za-z]+$/.test(k) && !["left", "right", "quad", "qquad", "displaystyle", "sqrt", "int", "sum", "prod", "cup", "cap", "sim", "neq"].includes(k)));
export const MATH_MARK = "\u2061"; // marks a codespan as converted math so Markdown emphasis never eats * or _

export function latexToUnicode(src) {
  let s = String(src || ""), out = "";
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === "\\") {
      const m = s.slice(i + 1).match(/^([A-Za-z]+|.)/);
      const name = m ? m[1] : ""; i += 1 + name.length;
      if (name === "frac" || name === "dfrac" || name === "tfrac") {
        const [a, i1] = arg(s, i); const [b, i2] = arg(s, i1); i = i2;
        const A = latexToUnicode(a), B = latexToUnicode(b);
        out += `${ATOM.test(A) ? A : `(${A})`}/${ATOM.test(B) ? B : `(${B})`}`;
      } else if (name === "sqrt") {
        let deg = "";
        let cur = i;
        while (s[cur] === " ") cur++;
        if (s[cur] === "[") {
          const close = s.indexOf("]", cur + 1);
          if (close > cur) { deg = script(latexToUnicode(s.slice(cur + 1, close)), SUP, "^"); cur = close + 1; }
        }
        const [a, i1] = arg(s, cur); i = i1; const A = latexToUnicode(a);
        out += deg + (ATOM.test(A) ? `√${A}` : `√(${A})`);
      } else if (name in ACCENT) {
        const [a, i1] = arg(s, i); i = i1; const A = latexToUnicode(a);
        out += [...A].length === 1 ? A + ACCENT[name] : `${A}${ACCENT[name]}`;
      } else if (name === "mathbb") {
        const [a, i1] = arg(s, i); i = i1; out += [...a].map((ch) => BB[ch] || ch).join("");
      } else if (["text", "mathrm", "mathbf", "mathit", "operatorname", "textbf", "textit", "mathsf", "mathcal", "mathscr", "mathfrak", "boldsymbol", "boxed", "underbrace", "overbrace"].includes(name)) {
        const [a, i1] = arg(s, i); i = i1; out += latexToUnicode(a);
      } else if (/^(sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|log|ln|exp|lim|max|min|sinh|cosh|tanh|det|arg)$/.test(name)) {
        const nxt = s.slice(i).replace(/^ +/, "")[0] || "";
        out += (/[\w)]$/.test(out) ? " " : "") + name + ("(^_{".includes(nxt) || nxt === "" ? "" : " ");
      } else if (name in SYM) out += SYM[name];
      else if (name === "\\") out += "\n";
      else if ("{}$%&#_".includes(name)) out += name;
      else out += "\\" + name; // unknown command stays visible honestly
    } else if (c === "^" || c === "_") {
      const [a, i1] = arg(s, i + 1); i = i1;
      const A = latexToUnicode(a);
      out += c === "^" ? (A === "°" ? "°" : script(A, SUP, "^")) : script(A, SUB, "_");
    } else if (c === "{" || c === "}") i++;
    else { out += c; i++; }
  }
  return out.replace(/[ \t]{2,}/g, " ").normalize("NFC");
}

const mathSpan = (t) => { const u = latexToUnicode(t.trim()).replace(/`/g, "ˋ").trim(); return u ? "`" + MATH_MARK + u + "`" : ""; };

/** Replace math spans in Markdown (outside fenced/inline code) with MATH_MARK codespans. */
export function formatMathMarkdown(md) {
  if (!md) return md;
  const parts = String(md).split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  const display = (_all, body, offset, src) => {
    const lineStart = src.lastIndexOf("\n", offset - 1) + 1;
    const prefix = src.slice(lineStart, offset);
    const indent = /^\s*$/.test(prefix) ? prefix : "";
    const lines = body.split(/\\\\\s*\n?|\n/).map(mathSpan).filter(Boolean);
    return lines.join("\n" + indent);
  };
  return parts.map((p, idx) => {
    if (idx % 2 === 1) return p;
    return p
      .replace(/\$\$([\s\S]+?)\$\$/g, (a, b, o, src) => display(a, b, o, src))
      .replace(/\\\[([\s\S]+?)\\\]/g, (a, b, o, src) => display(a, b, o, src))
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => mathSpan(m))
      .replace(/(^|[^\\$\w])\$( ?)([^$\n]+?)( ?)\$(?![\w$])/g, (all, pre, a, m, b) =>
        /[\\^_{}=+\-*/<>]|^[A-Za-z]$/.test(m.trim()) && (!(a || b) || /[\\^_{}=<>]|^[A-Za-z]$/.test(m.trim())) ? pre + mathSpan(m.trim()) : all)
      .replace(/\\([A-Za-z]{3,})(?![A-Za-z])/g, (all, n) => PROSE_SYM.has(n) ? SYM[n] : all);
  }).join("");
}
