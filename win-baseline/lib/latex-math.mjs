const SYMBOL_MAP = {
    times: "×",
    cdot: "·",
    div: "÷",
    pm: "±",
    mp: "∓",
    approx: "≈",
    neq: "≠",
    ne: "≠",
    leq: "≤",
    le: "≤",
    geq: "≥",
    ge: "≥",
    equiv: "≡",
    propto: "∝",
    ll: "≪",
    gg: "≫",
    infty: "∞",
    to: "→",
    rightarrow: "→",
    leftarrow: "←",
    leftrightarrow: "↔",
    Rightarrow: "⇒",
    Leftarrow: "⇐",
    Leftrightarrow: "⇔",
    sum: "Σ",
    prod: "Π",
    int: "∫",
    partial: "∂",
    nabla: "∇",
    circ: "°",
    degree: "°",
    angle: "∠",
    perp: "⊥",
    parallel: "∥",
    in: "∈",
    notin: "∉",
    subset: "⊂",
    subseteq: "⊆",
    cup: "∪",
    cap: "∩",
    forall: "∀",
    exists: "∃",
    alpha: "α",
    beta: "β",
    gamma: "γ",
    delta: "δ",
    epsilon: "ε",
    varepsilon: "ε",
    zeta: "ζ",
    eta: "η",
    theta: "θ",
    vartheta: "θ",
    iota: "ι",
    kappa: "κ",
    lambda: "λ",
    mu: "μ",
    nu: "ν",
    xi: "ξ",
    pi: "π",
    rho: "ρ",
    sigma: "σ",
    tau: "τ",
    upsilon: "υ",
    phi: "φ",
    varphi: "φ",
    chi: "χ",
    psi: "ψ",
    omega: "ω",
    Gamma: "Γ",
    Delta: "Δ",
    Theta: "Θ",
    Lambda: "Λ",
    Xi: "Ξ",
    Pi: "Π",
    Sigma: "Σ",
    Phi: "Φ",
    Psi: "Ψ",
    Omega: "Ω"
};

const TEXT_COMMANDS = new Set(["text", "mathrm", "mathbf", "mathit", "mathsf", "operatorname"]);
const FUNC_COMMANDS = new Set([
    "sin", "cos", "tan", "cot", "sec", "csc",
    "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
    "log", "ln", "exp", "lim", "max", "min", "sup", "inf", "det", "mod"
]);
const SUPERSCRIPTS = {
    "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴",
    "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
    "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
    n: "ⁿ", i: "ⁱ"
};

function readBraceGroup(str, startIdx) {
    if (str[startIdx] !== "{") return null;
    let depth = 0;
    for (let i = startIdx; i < str.length; i++) {
        if (str[i] === "{") depth++;
        else if (str[i] === "}") {
            depth--;
            if (depth === 0) {
                return { content: str.slice(startIdx + 1, i), endIdx: i + 1 };
            }
        }
    }
    return null;
}

function isSimpleAtom(s) {
    return /^[A-Za-z0-9α-ωΑ-Ω√πφθ]+$/.test(s.trim());
}

/**
 * Converts common LaTeX math syntax into clean Unicode text suitable for
 * terminal and browser Markdown rendering.
 */
export function latexToUnicode(rawExpr) {
    let expr = String(rawExpr || "");
    expr = expr.replace(/\\left\b|\\right\b/g, "");
    expr = expr.replace(/\\[,;: ]/g, " ").replace(/\\!/g, "").replace(/\\q?quad\b/g, "  ");
    expr = expr.replace(/\^\\circ\b/g, "°");

    // Expand \frac{a}{b}, \sqrt{x}, and \text{...} iteratively (handles nesting)
    for (let pass = 0; pass < 6; pass++) {
        let changed = false;
        let out = "";
        for (let i = 0; i < expr.length; i++) {
            if (expr[i] === "\\") {
                const cmdMatch = expr.slice(i + 1).match(/^([A-Za-z]+)/);
                if (cmdMatch) {
                    const cmd = cmdMatch[1];
                    const afterCmd = i + 1 + cmd.length;
                    let groupStart = afterCmd;
                    while (groupStart < expr.length && expr[groupStart] === " ") groupStart++;

                    if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
                        const num = readBraceGroup(expr, groupStart);
                        if (num) {
                            let denStart = num.endIdx;
                            while (denStart < expr.length && expr[denStart] === " ") denStart++;
                            const den = readBraceGroup(expr, denStart);
                            if (den) {
                                const n = latexToUnicode(num.content);
                                const d = latexToUnicode(den.content);
                                const nTxt = isSimpleAtom(n) ? n : `(${n})`;
                                const dTxt = isSimpleAtom(d) ? d : `(${d})`;
                                out += `${nTxt}/${dTxt}`;
                                i = den.endIdx - 1;
                                changed = true;
                                continue;
                            }
                        }
                    } else if (cmd === "sqrt") {
                        const arg = readBraceGroup(expr, groupStart);
                        if (arg) {
                            const inner = latexToUnicode(arg.content);
                            out += isSimpleAtom(inner) ? `√${inner}` : `√(${inner})`;
                            i = arg.endIdx - 1;
                            changed = true;
                            continue;
                        }
                    } else if (TEXT_COMMANDS.has(cmd)) {
                        const arg = readBraceGroup(expr, groupStart);
                        if (arg) {
                            out += arg.content;
                            i = arg.endIdx - 1;
                            changed = true;
                            continue;
                        }
                    }
                }
            }
            out += expr[i];
        }
        expr = out;
        if (!changed) break;
    }

    expr = expr.replace(/\\([A-Za-z]+)/g, (full, cmd) => {
        if (Object.hasOwn(SYMBOL_MAP, cmd)) return SYMBOL_MAP[cmd];
        if (FUNC_COMMANDS.has(cmd)) return cmd;
        return full;
    });

    expr = expr.replace(/\^\{([0-9+\-=()ni]+)\}|\^([0-9ni])/g, (_, grp, single) => {
        const chars = grp || single || "";
        return [...chars].map((ch) => SUPERSCRIPTS[ch] || ch).join("");
    });

    expr = expr.replace(/\{([^{}\n]+)\}/g, "$1");
    return expr.replace(/[ \t]{2,}/g, " ").trim();
}

function formatMathSegment(segment) {
    // Handle display math \[ ... \] and $$ ... $$
    let out = segment.replace(/\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$/g, (full, bracketBody, dollarBody, offset, src) => {
        const body = (bracketBody ?? dollarBody ?? "").trim();
        if (!body) return "";
        const before = src.slice(0, offset);
        const lastNl = before.lastIndexOf("\n");
        const linePrefix = before.slice(lastNl + 1);
        const indent = /^\s*$/.test(linePrefix) ? linePrefix : "";
        const convertedLines = body
            .split(/\r?\n/)
            .map((line) => latexToUnicode(line))
            .filter(Boolean)
            .map((line) => `\`${line.replace(/`/g, "")}\``);
        if (convertedLines.length === 0) return "";
        return convertedLines.join(`\n${indent}`);
    });

    // Handle inline math \( ... \)
    out = out.replace(/\\\(([^\n]*?)\\\)/g, (_, inner) => {
        const converted = latexToUnicode(inner);
        return converted ? `\`${converted.replace(/`/g, "")}\`` : "";
    });

    // Handle inline $...$ when it looks like math rather than currency prices
    out = out.replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$/g, (full, inner) => {
        const trimmed = inner.trim();
        const looksMath = /\\[A-Za-z]+|[=^_{}]|^\s*[A-Za-z0-9()]+(\s*[+\-*/=<>]\s*[A-Za-z0-9()]+)+\s*$/.test(trimmed);
        if (!looksMath) return full;
        const converted = latexToUnicode(trimmed);
        return converted ? `\`${converted.replace(/`/g, "")}\`` : full;
    });

    return out;
}

/**
 * Normalizes LaTeX math expressions outside fenced code blocks and inline code
 * spans before Markdown lexing/parsing.
 */
export function formatMathMarkdown(markdown) {
    if (!markdown) return "";
    const parts = String(markdown).split(/(```[\s\S]*?```|`[^`\n]+`)/g);
    return parts
        .map((part, idx) => (idx % 2 === 1 ? part : formatMathSegment(part)))
        .join("");
}
