// LaTeX math -> readable Unicode. Shared by the terminal renderer and the browser (served at /vendor/latex-math.mjs).
const SYM = {
  times: "×", div: "÷", pm: "±", mp: "∓", cdot: "·", circ: "°", degree: "°", infty: "∞", approx: "≈", neq: "≠", ne: "≠",
  leq: "≤", le: "≤", geq: "≥", ge: "≥", to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒", Leftrightarrow: "⇔",
  uparrow: "↑", downarrow: "↓", updownarrow: "↕", Uparrow: "⇑", Downarrow: "⇓", leftrightarrow: "↔", Leftarrow: "⇐",
  mapsto: "↦", implies: "⟹", iff: "⟺", rightleftharpoons: "⇌", longrightarrow: "⟶", gets: "←", uparrows: "⇈",
  sim: "∼", simeq: "≃", equiv: "≡", cong: "≅", ll: "≪", gg: "≫", perp: "⊥", parallel: "∥", angle: "∠", therefore: "∴", because: "∵",
  forall: "∀", exists: "∃", hbar: "ℏ", ell: "ℓ", Re: "ℜ", Im: "ℑ", oint: "∮", star: "⋆", bullet: "•", checkmark: "✓",
  sum: "∑", prod: "∏", int: "∫", partial: "∂", nabla: "∇", sqrt: "√", propto: "∝", in: "∈", cdots: "⋯", ldots: "…", dots: "…",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", lambda: "λ",
  mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω", quad: " ", qquad: "  ",
  ",": " ", ";": " ", "!": "", left: "", right: "", displaystyle: "",
};
const SUP = { 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹", "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ", x: "ˣ" };
const SUB = { 0: "₀", 1: "₁", 2: "₂", 3: "₃", 4: "₄", 5: "₅", 6: "₆", 7: "₇", 8: "₈", 9: "₉", "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎" };

function braced(s, i) { // s[i] === "{" → [content, endIndex]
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
const ATOM = /^[\w.√′α-ωΑ-Ω∞]+$/; // renders unambiguously without parentheses
const ACCENT = { hat: "\u0302", widehat: "\u0302", bar: "\u0304", overline: "\u0305", vec: "\u20D7", dot: "\u0307", ddot: "\u0308", tilde: "\u0303", widetilde: "\u0303" };
const BB = { R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ", C: "ℂ", P: "ℙ" };
const PROSE_SYM = new Set(Object.keys(SYM).filter((k) => k.length >= 3 && /^[A-Za-z]+$/.test(k) && !["left", "right", "quad", "qquad", "displaystyle", "sqrt", "int", "sum", "prod"].includes(k)));
export const MATH_MARK = "\u2061"; // invisible: marks a codespan as converted math (render it as math, not code)

export function latexToUnicode(src) {
  let s = src, out = "";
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
        const [a, i1] = arg(s, i); i = i1; const A = latexToUnicode(a);
        out += ATOM.test(A) ? `√${A}` : `√(${A})`;
      } else if (name in ACCENT) {
        const [a, i1] = arg(s, i); i = i1; const A = latexToUnicode(a);
        out += [...A].length === 1 ? A + ACCENT[name] : `${A}${ACCENT[name]}`;
      } else if (name === "mathbb") {
        const [a, i1] = arg(s, i); i = i1; out += [...a].map((ch) => BB[ch] || ch).join("");
      } else if (["text", "mathrm", "mathbf", "mathit", "operatorname", "textbf", "textit", "mathsf", "mathcal", "mathscr", "mathfrak", "boldsymbol", "boxed"].includes(name)) {
        const [a, i1] = arg(s, i); i = i1; out += latexToUnicode(a);
      } else if (/^(sin|cos|tan|cot|log|ln|exp|lim|max|min|sinh|cosh|tanh|det)$/.test(name)) {
        // "S \sin\phi" → "S sin φ";  "\cos(\phi)" → "cos(φ)"
        const nxt = s.slice(i).replace(/^ +/, "")[0] || "";
        out += (/[\w)]$/.test(out) ? " " : "") + name + ("(^_{".includes(nxt) || nxt === "" ? "" : " ");
      } else if (name in SYM) out += SYM[name];
      else if (name === "\\") out += "\n";
      else if ("{}$%&#_".includes(name)) out += name;
      else out += "\\" + name; // unknown command: show it honestly, never silently mangle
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

/** Replace math spans in Markdown (outside code) with Unicode. Converted math becomes a marked codespan so
 *  Markdown can never eat its * and _, and display math keeps the indentation of the line it sits on (lists). */
export function formatMathMarkdown(md) {
  if (!md) return md;
  const parts = String(md).split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  const display = (all, body, offset, src) => {
    const lineStart = src.lastIndexOf("\n", offset - 1) + 1;
    const prefix = src.slice(lineStart, offset);
    const indent = /^\s*$/.test(prefix) ? prefix : "";
    const lines = body.split(/\\\\\s*\n?|\n/).map(mathSpan).filter(Boolean);
    return lines.join("\n" + indent);
  };
  return parts.map((p, idx) => {
    if (idx % 2 === 1) return p; // code
    return p
      .replace(/\$\$([\s\S]+?)\$\$/g, (a, b, o, src) => display(a, b, o, src))
      .replace(/\\\[([\s\S]+?)\\\]/g, (a, b, o, src) => display(a, b, o, src))
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => mathSpan(m))
      .replace(/(^|[^\\$\w])\$( ?)([^$\n]+?)( ?)\$(?![\w$])/g, (all, pre, a, m, b) =>
        // "$ R = \frac{V}{I} $" (models pad with spaces) counts as math too, but only when the inside is clearly
        // math; a padded single letter "$ V $" likewise. Currency ("$50 and $100") has no math signs and stays.
        /[\\^_{}=+\-*/<>]|^[A-Za-z]$/.test(m.trim()) && (!(a || b) || /[\\^_{}=<>]|^[A-Za-z]$/.test(m.trim())) ? pre + mathSpan(m.trim()) : all)
      // a bare symbol command OUTSIDE $…$ ("V \uparrow → I \uparrow"): only known, ≥3-letter symbol names, so
      // paths (C:\Users) and unknown commands stay visible as typed
      .replace(/\\([A-Za-z]{3,})(?![A-Za-z])/g, (all, n) => PROSE_SYM.has(n) ? SYM[n] : all);
  }).join("");
}
