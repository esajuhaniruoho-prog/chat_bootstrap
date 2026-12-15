# Evaluation: two builds of CHAT_BOOTSTRAP.md, before and after round 2

2026-12-11. **A** = `win-baseline/` in this repo (Antigravity agent, Windows, local GGUF first).
**B** = `convey chat` (Claude Code, macOS, built against a fleet of remote "brains": OpenAI-compatible
servers, Ollama, a gateway, and command-line brains, some of which only run on one host; no local weights).

## Round 1: as first delivered

| | A (win-baseline @ e75a689) | B (convey chat 0.2) |
|---|---|---|
| Size | ~6,600 lines | ~2,100 lines |
| Test suite | **471-line `tests/run.mjs`** driving the real Ink TUI with mock streams | **none** |
| `/` dropdown | ✅ | ❌ (added after a complaint) |
| Live compare formatted | ✅ | ❌ raw `**` and `\(` in live columns |
| Resize | ✅ by design (items are typed data) | ❌ (stored pre-wrapped strings) |
| Lane colours | ⚠️ 2 (`idx===0 ? cyan : magenta`) | ❌ all cyan, then fixed per name |
| `/system` full text + custom | ✅ | ❌, then fixed |
| Lanes name their real model | partial (display name) | ❌, then fixed (`#zbook — qwen3:8b`, route shown) |
| `/compare` pick 2 specific models | via args | ❌, then a Space/Enter picker |
| `/combine` | ❌ | ✅ |
| Web UI | rich (stats bar, copy, selects, history) | plain |
| Remote/fleet backends | generic OpenAI URL + local discovery | every brain the owner has, incl. host-pinned ones via ssh |
| Respected the user's machine | ✅ (Windows, local was right) | ❌ downloaded 4.5 GB of GGUF to a remote-only laptop |

Renderer bench, same 11 inputs, round 1: A was right on structure (math inside list items, code frames,
math protected from emphasis); B was right on typography (`S sin φ`, `V₀`). Both mangled `\mathcal`, `\hat`.

**Root cause of the gap:** A shipped with tests, so its TUI behaviour was checked by machine. B shipped
without tests, and its owner found every bug by hand. A also built from spec v3; B built from v1.

## Round 2: B after porting A's lessons (convey chat 0.3)

1. **`npm test`: 36 checks, all passing.** The harness pattern is A's (mock stdin/stdout into Ink). Each
   human-reported bug is a named test: dropdown with descriptions; **live** compare frames formatted and
   naming their models; queue order; `/model` turns compare off; the picker selects exactly two lanes;
   `/system` full text and custom prompt; ↑ from another session; resize re-prints at the new width; 8
   brains get 8 colours. It also covers a mock OpenAI server for `--once`, piped multi-turn history, and
   the Web endpoints.
2. **Renderer: 11/11 bench cases correct** (A's structural approach plus B's typography, plus accents,
   `\mathbb`, visible unknown commands, an aligned code frame). The tests already caught one real server
   bug: `/v1/chat/completions` without a `model` mis-resolved URL brains.
3. **Controller/view split:** a documented controller contract, `startTui(controller, {stdin, stdout})`.
4. **Web parity:** system preset select plus a `<dialog>` editor with save-as, temperature select, a stats
   bar with a wait timer, per-message copy, ↑/↓ history across sessions, a compare picker with a filter
   (the fleet has 300+ models), math styling, and `/model` turning compare off. Checked in a real browser.
5. **`npm run check`:** a health table per brain. On first run it found 8/12 answering, and named the four
   that were not and why: one server timing out, an on-device model failing inside its own framework, and
   one provider busy.

## Current verdict

- **B is now ahead on its own ground** (fleet backends, `/combine`, per-model colours, health check,
  renderer) and **at parity on quality gates** (tests, resize, formatting on every surface).
- **A is still ahead on:** breadth of `@file` paste forms (bare quoted paths inside a sentence),
  `setup.mjs` hardware sizing and download, `auto` compare scheduling, and context-budget unit tests with a
  mock tokenizer.
- **A should take from B:** stable per-name lane colours (it has 2), the compare picker, compare-off on
  `/model`, function spacing and subscripts in the math renderer, `/combine`, and a health check.
- **A's suite has one timing-fragile assertion** (the `@sample.txt` badge after compare); on a fast macOS
  machine it fails. Poll with a deadline instead of sleeping.

## What the bootstrap failed to communicate (fixed in `CHAT_BOOTSTRAP_claude.md`)

1. Tests as **the** acceptance gate (v3 added `npm test`, but as one step among many manual ones).
2. Never download weights when the user already has backends; read the user's context first.
3. The formatting rule must list its **surfaces** (live compare lanes were missed).
4. The view is a function of data and current width (resize).
5. Per-lane colours from a real palette; lanes state their real model and route.
6. Compare is a visible mode; picking a single model leaves it.
7. Pickers show full text and allow custom entry and editing.
8. A named renderer test table with exact expected outputs.
9. No silent spinner: show elapsed time and prefer streaming backends.
10. Pluggable backend kinds (`local`, `openai`, `ollama`, `command`, host-pinned).
11. A health check per backend.

## Head-to-head on the same Mac (2026-12-11, both at main)

| Check | mac-baseline | win-baseline |
|---|---|---|
| Own `npm test` | **36/36 pass** | all pass **except 1** (compare `@sample.txt` badge, a timing-fragile assertion) |
| Same 13 renderer cases, same width (46) | **13/13** | **9/13** |
| Fails (win) | — | `S sin φ` (prints `Ssinφ`), subscripts (`V_0` not `V₀`), `\hat`/`\mathbb` left raw, code frame has no right edge (style choice, not a bug) |

Not yet comparable by running: mac-baseline's TUI tests drive a controller contract (`send/compare/combine/...`) that
win-baseline's `ChatTuiApp({controller})` names differently (`runTurn/runCompare`). A thin adapter would let one suite
test both; that is the next step if we want a single scoreboard.
