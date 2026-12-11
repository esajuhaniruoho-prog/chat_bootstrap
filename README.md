# Chat Bootstrap Comparison Repo

Side-by-side workspace for comparing implementations generated from [`CHAT_BOOTSTRAP.md`](./CHAT_BOOTSTRAP.md) across devices/models and evolving a deterministic, cross-platform setup.

## Structure

- [`chat_bootstrap_agy.md`](./chat_bootstrap_agy.md) — Antigravity's bootstrap specification (copied from `CHAT_BOOTSTRAP.md`).
- [`CHAT_BOOTSTRAP.md`](./CHAT_BOOTSTRAP.md) — Shared bootstrap specification under refinement.
- `win-baseline/` — Working Windows reference implementation (Ink TUI, `marked.lexer()` ANSI Markdown + tables, LaTeX-to-Unicode math, drag-and-drop `@file`, type-ahead queue, cross-session prompt history, `/compare`, `/print`, offline Web UI with system/temp/stats parity + OpenAI API, `setup.mjs`, and `tests/run.mjs`).
- `mac-version/` — *(Add from macOS)* Generated code from the Mac agent run for side-by-side diffing and clashing.

## Running Either Version Locally

```bash
cd win-baseline   # or cd mac-version
npm install
npm test          # Standalone portable verification suite (no GGUF required)
npm run setup     # Inspect hardware / existing models / local APIs or download a GGUF
npm run chat      # Ink Terminal UI
npm run chat-ui   # Browser Web UI
```

## Comparing Both Versions

```bash
git diff --no-index win-baseline mac-version
```
