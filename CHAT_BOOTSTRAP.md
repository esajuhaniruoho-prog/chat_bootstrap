# Local & Remote Chat Bootstrap (macOS, Linux & Windows) — v4.2

Self-contained blueprint for building a cross-platform AI chat workbench with **both** a 2026-grade Ink Terminal UI (`npm run chat`) and an offline browser Web Chat UI (`npm run chat-ui`) over **Apple Silicon MLX (`mlx_lm`), macOS Apple Foundation Models (`apple-fm` on-device & `apple-fm-pcc` Private Cloud Compute), local/remote OpenAI-compatible servers, Ollama, CLI/scripted backends, and optional local `.gguf` weights**.

This unified specification (`mac2-baseline`) merges **v3** (`win-baseline`: hardware setup, local GGUF pool + CPU fallback, `clampContextSizeForModel` + `fitPromptToContext`, `auto` compare scheduling, `@file` / drag-and-drop + `@` file dropdown, `--remote`, full Web API lifecycle) with **Claude v4** (`CHAT_BOOTSTRAP_claude.md` & `mac-baseline`: `§0` test-gate rules, controller/engine/view separation, `lib/lanes.mjs` + `npm run check`, `MATH_MARK` LaTeX bench, resize `<Static>` render closures, `/compare` picker + gradient lane colours, `/combine` / `/compcomb`, `/system` preset persistence), **plus native Apple Silicon MLX & `FoundationModels` discovery (zero GGUF lock-in)**.

---

## 0. Non-Negotiables (Read Before Writing Code)

1. **`npm test` IS the acceptance gate, not a manual checklist.** Write `tests/run.mjs` *with* the code, drive the real Ink TUI via mock `stdin`/`stdout` (`render(App, { stdin, stdout })`, `isTTY = true`, `setRawMode(){}`) plus mock OpenAI HTTP servers, and do not mark the task done until `npm test` passes cleanly with zero model weights and zero external network calls. Every human-reported bug becomes a named test first, then gets fixed. **Never rely on brittle `sleep()` delays around async commits** — poll for the condition with a deadline.
2. **Never download model weights unless requested or no backend works.** Run hardware/backend discovery (`node setup.mjs --check`) first. On Apple Silicon Macs, check **cached HuggingFace MLX models (`~/.cache/huggingface/hub/models--*` + `mlx_lm.server`)** and **macOS `FoundationModels` (`apple-fm` / `apple-fm-pcc`)** first alongside running local APIs (`127.0.0.1:8080`, `:11434`, `:1234`), `OPENAI_BASE_URL`, `--remote`, or configured environment backends—never assume `.gguf` is required when MLX or Apple FM is already available!
3. **Read the user's environment & OS before defaulting.** On macOS, native **MLX** (`mlx:<model>` / `:8080`) and **Apple Foundation Models** (`apple-fm` on-device `SystemLanguageModel.default`, `apple-fm-pcc` Private Cloud Compute via `PrivateCloudComputeLanguageModel` or Shortcuts `apple-fm-pcc` / `pcc-brain`) are first-class citizens; local `.gguf` (`node-llama-cpp`) is an optional fallback for Windows/Linux or explicit `.gguf` files. Keep user-specific hostnames and private endpoints in env vars or runtime config—never hardcode private infrastructure into source defaults.
4. **The formatting rule covers every surface (§3.6).** Apply the exact same Markdown + LaTeX math pipeline across: single-chat live stream, single-chat committed `<Static>`, **each `/compare` lane while still streaming**, each finished lane, `/combine`, `/history` replay, `--resume` replay, `--once`/piped headless output, and the Web UI (live and final).
5. **The view is a function of `(data, currentWidth)` (§3.5).** Never store pre-wrapped strings in Ink `<Static>` scrollback. Store typed entries or `(width) => ReactNode` render functions so terminal resize re-renders history cleanly.

---

## 1. Prerequisites & Stack

1. **Prerequisites:** Verify `node -v` (`>= 22`, required by `ink@8.0.0` and `AbortSignal.any`) and `curl` (`curl.exe` on Windows PowerShell).
2. **Stack:** `marked` + `ink` + `react` as core dependencies, and `node-llama-cpp` (`optionalDependencies` or dynamic import) so pure-remote/headless setups still run smoothly even without native GPU drivers:
   - Pure ESM `.mjs` with `React.createElement` — zero JSX or TypeScript build step.
   - `node-llama-cpp` ships prebuilt native binaries inside npm `optionalDependencies` for **macOS** (`mac-arm64-metal`, `mac-x64`), **Linux** (`linux-x64`, `linux-arm64`, `linux-x64-vulkan`, `linux-x64-cuda`), and **Windows** (`win-x64`, `win-arm64`, `win-x64-vulkan`, `win-x64-cuda`).
   - `ink@8.0.0` + `react@19.3.1` use pure JS / WASM (`yoga-layout`) with zero native build steps.
3. **Hardware sizing check before downloading a `.gguf`:**
   - **macOS:** `sysctl -n machdep.cpu.brand_string` and `sysctl -n hw.memsize`
   - **Linux:** `nproc`, `free -h`, `nvidia-smi` / `vulkaninfo --summary`
   - **Windows:** CPU/RAM WMI properties (`Win32_Processor`, `Win32_ComputerSystem`, `Win32_OperatingSystem`)
   - **Cross-platform (`node-llama-cpp`):** `node node_modules/node-llama-cpp/dist/cli/cli.js inspect gpu`
   - Sizing rule of thumb: on 24–32 GB RAM (or 16+ GB Apple Silicon), `0.5B–4B Q4_K_M` (~0.5–2.5 GB) runs fast and `7B–8B Q4_K_M` (~4.5–5 GB) fits comfortably. Prefer **single-file** `.gguf` weights over multi-part split files.
4. **Downloading a `.gguf` model (only when §0.2 allows it):**
   - Fetch into `models/` with `curl -L -C - --fail --retry 3` (`curl.exe` on Windows) and verify downloaded byte length matches `content-length` (`-C -` ensures multi-GB downloads resume if interrupted). Do **not** `git clone` large model repositories.

---

## 2. Target Architecture & Scripts

Keep terminal and browser strictly separated:

| Command | Script | Behavior |
|---|---|---|
| `npm run setup` | `node setup.mjs` | Inspect hardware, local endpoints & existing models; optionally download a `.gguf` via `curl -C -` |
| `npm test` | `node tests/run.mjs` | Standalone portable verification suite (no weights, no external network) |
| `npm run check` | `node chat.mjs --check` | Parallel backend health table (✅/❌, TTFT, total latency, routed model, 1-line errors) |
| `npm run chat` | `node chat.mjs` | **Ink TUI chat** (headless Markdown output when piped or `--once`) |
| `npm run chat:cpu` | `node chat.mjs --cpu` | Terminal chat forced to CPU |
| `npm run chat:resume` | `node chat.mjs --resume` | Resume latest chat (or `npm run chat:resume -- <id>` for a specific chat) |
| `npm run chat:compare` | `node chat.mjs --compare` | Start TUI directly in `/compare` mode |
| `npm run chat-ui` | `node server.mjs --open` | **Browser Web Chat UI** (`http://127.0.0.1:3456`) |
| `npm start` | `node server.mjs` | Start Web Chat server without auto-opening browser |

Directory layout:
```text
<workspace>/
├── .gitignore                 # Ignore node_modules/, package-lock.json, models/, chats/
├── package.json
├── setup.mjs                  # Hardware/endpoint discovery & interactive resumable GGUF fetcher
├── chat.mjs                   # Entrypoint: Ink TUI (TTY) + headless mode (--once / piped)
├── server.mjs                 # Local HTTP + SSE server + OpenAI-compatible /v1 endpoints
├── tests/
│   └── run.mjs                # Standalone portable verification suite (npm test)
├── lib/
│   ├── engine.mjs             # Shared ChatController / Engine used by TUI, CLI, and Web server
│   ├── lanes.mjs              # Pluggable backend runner (local, openai, ollama, command/ssh)
│   ├── check.mjs              # Parallel backend health table (`npm run check`)
│   ├── runtime.mjs            # Arg parsing, GGUF/endpoint discovery, pool, context clamping & fitting
│   ├── chat-store.mjs         # JSON conversation persistence & cross-session history under chats/
│   ├── qol.mjs                # Clipboard copy, @file attach/complete, user presets, MD export
│   ├── latex-math.mjs         # Shared LaTeX math -> Unicode formatter (used by TUI & Web)
│   ├── terminal-markdown.mjs  # marked.lexer() -> ANSI blocks, Unicode tables, ANSI-preserving wrap
│   └── tui.mjs                # Ink TUI view (React.createElement, no JSX build step)
├── public/
│   └── index.html             # Offline Web Chat UI with history sidebar, Compare & Combine
├── models/
│   └── <model-name>.gguf
└── chats/                     # Auto-created JSON conversation logs
```

---

## 3. Core Requirements

1. **`.gitignore` and zero hardcoded model filenames:**
   - Ignore `node_modules/`, `package-lock.json`, `models/`, and `chats/` in `.gitignore`.
   - Never hardcode a model filename or private host in source or HTML. Discover `.gguf` files in `models/` (newest first) and running OpenAI/Ollama servers dynamically, driving UI headers and placeholders from the active backend display name.
2. **Prevent endless repetition loops:**
   - `node-llama-cpp` defaults `temperature` to `0` (greedy decoding) with no repetition penalty or token cap.
   - Pass non-greedy sampling + DRY penalty + token cap on **every** `session.prompt(...)` call (CLI and Web), with `--temperature` and `--max-tokens` overrides:
     ```js
     {
       temperature: 0.6,
       minP: 0.05,
       topP: 0.9,
       maxTokens: 1024,
       dryRepeatPenalty: { strength: 0.8 }
     }
     ```
3. **Quiet startup, GPU-to-CPU fallback & context-budget fitting (`lib/runtime.mjs`):**
   - Lazy-load `node-llama-cpp` only when a local `.gguf` is actually used, passing `logLevel: LlamaLogLevel.error` to `getLlama(...)`.
   - In `createModelPool`, load local models with `gpuLayers: { fitContext: { contextSize } }`, catching allocation failures to dispose partial GPU state and retry with `gpuLayers: 0` (CPU RAM) so multi-model compares never crash when VRAM is tight.
   - Reuse pooled `contextSequence`s across `/model`, `/system`, `/compare`, and `/v1/chat/completions` by passing `disposeSequence: false` to `session.dispose(...)` and calling `sequence.eraseContextTokenRanges([{ start: 0, end: sequence.nextTokenIndex }])`.
   - **Per-model context clamping & token-budget fitting:** Default requested `contextSize` to `8192` (overridable via `--context-size 16384` / `32768`). Clamp each local model to `clampContextSizeForModel(requested, model)` (`Math.max(512, Math.min(requested, model.trainContextSize))`). Before local `session.prompt(...)`, tokenize with `model.tokenize(prompt)` against remaining budget (`contextSize - usedTokens - outputReserve - shiftMargin`) and binary-search-trim `<file>` blocks (`fitPromptToContext`) so `contextShift` never drops a user turn into a blank greeting. Remote/OpenAI/Ollama lanes receive the full prompt up to their server-side limits.
4. **Controller contract, pluggable backends & health check (`lib/engine.mjs`, `lib/lanes.mjs`, `lib/check.mjs`):**
   - **Controller / view split:** `ChatTuiApp({ controller })` / `startTui(controller, { stdin, stdout })` communicates solely through a documented controller interface (`send`, `compare`, `combine`, `brains`, `laneNames`, `setModel`, `setSystem`, `reset`, `resume`, `promptHistory`, plus `modelName`, `backend`, `temperature`, `systemPrompt`, `used`, `contextSize`, `chat`). The view never touches model files, sockets, or processes directly, so `tests/run.mjs` swaps in a lightweight `mockEngine`.
   - **Pluggable backends (`runLane`):** One unified runner supporting:
     - `mlx` / `mlx:<repo>`: Apple Silicon MLX via an already-running `FM_MLX_HOST` / `:8080` server **or** an auto-spawned warm `mlx_lm.server` subprocess serving cached `~/.cache/huggingface/hub` safetensors models offline (`HF_HUB_OFFLINE=1`, stripping `<think>...</think>` reasoning blocks cleanly).
     - `apple-fm` & `apple-fm-pcc`: Native macOS 26+ `FoundationModels` Swift helper (`native/apple-fm.swift`) streaming deltas from `SystemLanguageModel.default` (`apple-fm`) and `PrivateCloudComputeLanguageModel` (`apple-fm-pcc`, supporting macOS Shortcut `apple-fm-pcc`, `pcc-brain`, or signed PCC entitlement without crashing on unsigned binaries).
     - `local`: Optional `.gguf` via `createModelPool` + `fitPromptToContext`.
     - `openai`: Any `/v1/chat/completions` endpoint (streaming SSE with non-streaming JSON fallback, optional `apiKey`), including discovered localhost servers (`127.0.0.1:11434`, `:1234`, `:8080`) or `--remote <url|model>` / `OPENAI_BASE_URL` / `/remote`.
     - `ollama`: Native `/api/chat` NDJSON streaming (`think: false` + `<think>...</think>` stripping).
     - `command`: Executable taking prompt on `stdin`, streaming answer on `stdout`, reading optional `route=` from `stderr`, treating exit code `75` as busy/unavailable, and routing host-pinned binaries over batch-mode `ssh` when off-host. Send multi-turn `messages` array to `openai`/`mlx`/`ollama`; fold history (`User: ... / Assistant: ...`) for single-shot CLI lanes.
   - **Auto-fallback & error sanitization:** If an auto-selected default backend fails on turn 1, walk the fallback chain cleanly and display a clear `fellBackFrom` notice—but **never** silently swap a backend the user explicitly picked via `--model`, `--remote`, `/model`, or `/remote`. Scrub any private hostnames from surfaced error strings (`scrubHosts`).
   - **Smart compare scheduling (`resolveEffectiveCompareMode`):** Support `mode: "auto" | "simultaneous" | "sequential"`. In `auto` (the default), run `local` `.gguf` lanes **sequentially** (preventing GPU/VRAM contention) while running all remote (`openai`/`ollama`/`command`) lanes **in parallel** (`simultaneous`).
   - **Health probe (`npm run check`):** Run all configured/discovered brains in parallel with timeout and print one table: ✅/❌, display name, time to first token (`first`), total elapsed seconds, actual routed model (`→ route` only when it differs from display name), and a sanitized single-line error.
5. **2026 Ink TUI (`lib/tui.mjs`):**
   - **Scrollback-friendly `<Static>` + safe incremental streaming:** Store scrollback entries as `(width) => node` render functions. On `useWindowSize()` resize, debounce ~120 ms, write `\x1b[2J\x1b[3J\x1b[H`, and bump `<Static key=...>` so history re-wraps cleanly. When flushing completed Markdown blocks mid-stream in single-turn chat, **never advance the raw `acc` offset by transformed token `.raw.length` after `formatMathMarkdown`** (which changes character lengths and desyncs/corrupts tails containing LaTeX!); track flushed blocks by committed block count over stable blocks or map exact original block boundaries from pre-transformed input.
   - **Immediate prompt visibility, visual turn separation & `@file` badges:** Always commit `userBlock(text, attachedFiles, w)` + `<Box height={1} />` **before** starting generation (in single-turn, `<=3` compare, and `>3` compare alike) so the user's question and `[ @name ]` badges are immediately visible above streaming output.
   - **Side-by-side `/compare` columns (live, committed & resumed) + `>6`-lane stacked mode:** Render `/compare` answers side-by-side in balanced multi-column left-bordered `Box` rows (`compareBlock(results, width)`, computing columns dynamically from terminal width so 2–3+ brains sit side-by-side on the same horizontal row, and 4+ brains form a balanced 2×2 or multi-column grid) **across live streaming, final `<Static>` scrollback, `--resume`, `/history`, and `/restart`**. Wrap each column at `Math.max(16, colWidth - 3)`, truncate headers/footers cleanly, and cap live grid height strictly below `rows` with a `-5`-row cushion (`… (N lines above)`). When comparing `>6` lanes simultaneously, commit each finished lane to `<Static>` as it completes with compact live progress lines below.
   - **Type-ahead & full-width prompt queue:** Keep composer, `usePaste`, and `useInput` active during generation (unless a picker overlay is open). Pressing `Enter` queues the turn into a `Queued (N)` panel that **renders every queued prompt in full (numbered and word-wrapped, never truncated)** and auto-dispatches sequentially. `Esc` / `Ctrl+C` aborts generation and pauses the queue (`Enter` resumes when idle; `Esc` clears input then queue).
   - **Paste-safe composer & live `/` + `@` dropdowns:** Use `usePaste` so multi-line pastes insert `\n` instead of early submit. Support `Shift+Enter` / `Ctrl+J` (`\n`), cursor motion (`Left`/`Right`/`Home`/`End`/`Ctrl+A`/`Ctrl+E`), editing (`Backspace`/`Delete`/`Ctrl+U`), cross-session `Up`/`Down` history (`recentUserPrompts`), and `Tab` completion. **Render live bordered dropdowns above the composer for BOTH `/` (showing matching commands + descriptions from `SLASH_COMMANDS`) AND `@` (showing matching local files/directories).**
   - **`@file` attachment & drag-and-drop:** Support `@path`, `@"quoted path"`, bare `"quoted paths with spaces"`, backslash-escaped POSIX spaces, and `file://` URIs; normalize dropped paths on paste (`normalizePastedPaths`), decode UTF-8 and UTF-16 BOM text files up to ~64 KB, fit to `contextSize`, and emit explicit `⚠ skipped binary` warnings for binaries/images.
   - **No silent waiting:** Show `Thinking... (1.2s)` while waiting for the first token in single chat, **and** show per-lane elapsed wait times (`waiting 3.4s…`) after ~3 s on any compare lane still awaiting its first token—even after faster sibling lanes have started streaming. Status bar always shows active mode (`⚖ COMPARE` / `⚖⊕ COMPCOMB` or active brain), tokens, `tok/s`, context usage, temperature, queued count, and key hints.
   - **Interactive pickers, lane colours & commands (with `.catch` notice reporting):**
     - **Stable 12+ colour palette / HSL gradient (`laneColor`):** Assign each brain/lane a stable distinct colour (pinned or smooth gradient / name-hashed across 12+ colours) shared identically between TUI and Web UI. Never hardcode 2 alternating colours.
     - `/history` & `/resume [id]`: arrow-key (`↑`/`↓`, `Enter` resume, `d`/`Del` delete, `Esc` cancel) **and SGR mouse double-click** picker over `chats/` (also showing a clickable `Recent chats` panel on empty-session startup and accepting bare saved session IDs submitted in the composer; mouse tracking enables only while a picker/recent panel is open so normal text selection is never blocked). Use underscore-delimited session IDs (`YYYYMMDD_HHMMSS_xxxx`) so a single double-click selects the entire ID, and on macOS `/exit`, write an executable `chats/launchers/resume-<id>.command` that runs `chat.mjs --resume "<id>"` in the foreground followed by `exec "${SHELL:-/bin/zsh}" -il` (never `exec node ...`, which closes `Terminal.app` on `/quit`), printing its `file://` URL for `Cmd`-double-click resume.
     - `/model`: picker listing local `.gguf` files, discovered local endpoints (`11434`/`1234`/`8080`), and configured brains. **Picking a single model turns `/compare` mode off automatically.**
     - `/remote <url|model>`: connect single-model chat directly to any OpenAI-compatible URL.
     - `/compare [auto|sim|seq|off] [targets...]`: no arguments opens a `Space`/`Enter` multi-select picker (pre-ticking defaults; if none ticked, `Enter` picks highlighted row). Resolve real `Machine: Model` display names upfront; show fallback `→ route` in footer only when route differs from model name.
     - `/combine [model]` & `/compcomb [targets...|off]`: merge last compare's non-error replies into one `⊕ combined by <model>` answer, or toggle automatic combine after every compare.
     - `/system [prompt | save <name> | delete <name>]`: arrow-key picker showing **full wrapped prompt text** (`● Current`, `✎ Custom…`, presets, `e` loads into composer for editing), plus user preset persistence (`~/.config/<app>/presets.json`).
     - `/temp <0..2>`, `/copy [code]`, `/print` / `/export` (`chats/<id>.md`), `/fix <issue>` (writes report to `reports/inbox/` and hot-restarts onto the same session when `reports/replies/<id>.json` arrives), `/restart` (immediately hot-restarts `chat.mjs` on `--resume <chatId>`, preserving active `/compare` targets & mode), `/clear`, `/help`, `/exit` / `/quit` / `exit` / `quit` (case-insensitive trimmed; exit cleanly without calling model and print exact resume commands whenever chat has messages).
   - **Optional desktop TTY conveniences (non-blocking):** Copy-on-select (when gated strictly to real interactive TTY windows and disabled in mock/test/headless runs) or editor feedback hooks may be layered on top only as opt-out progressive enhancements that degrade silently when OS tools are absent.
   - **`Esc` & `Ctrl+C` handling:** `{ exitOnCtrlC: false }` on Ink `render(...)`, ignore `key.eventType === "release"`, abort `AbortController` on `Esc`/`Ctrl+C` while generating, exit cleanly on idle `Ctrl+C`.
6. **Real `marked.lexer()` ANSI Markdown + LaTeX math renderer (`lib/terminal-markdown.mjs` + `lib/latex-math.mjs`):**
   - Never print raw `**bold**`, `` `code` ``, `### Heading`, `~~strike~~`, or mangled `\[ ... \]` (`[` / `]` / raw `\frac` / `\times`) on any surface.
   - **Protect converted math as `MATH_MARK` (`\u2061`)-prefixed inline code spans** inside `formatMathMarkdown` (outside fenced/inline code blocks) before `marked.lexer()` / `marked.parse()` so Markdown emphasis (`*` / `_`) never corrupts variables like `a_1 * b_1 * c`. Terminal renders `MATH_MARK` codespans as math (cyan), Web UI renders `<span class="math">`.
   - Keep leading whitespace indentation on display math (`\[...\]`, `$$...$$`) so equations inside bullet lists stay aligned under the bullet; split `\\` inside display math onto separate indented lines.
   - Convert padded math (`$ R = \frac{V}{I} $`, `$ V $`) while leaving currency (`$50 and $100`) intact, and expand known `>=3`-letter standalone symbol commands (`V \uparrow`) outside math delimiters without harming file paths (`C:\Projects`).
   - Normalize outputs with `.normalize("NFC")`. **Named bench cases (every row MUST be an automated test at width 46):**
     | Input | Expected Output / Behavior |
     |---|---|
     | `- **Active:**\n  \[ P = V \times I \cos(\phi) \approx \frac{\sqrt{2}}{2}\,\text{W} \]\n- next` | `• Active:` / `  P = V × I cos(φ) ≈ √2/2 W` / `• next` |
     | `\( S\sin\phi \)` | `S sin φ` (space between product and function) |
     | `\cos(\phi)` | `cos(φ)` (no space before `(`) |
     | `V_0`, `x_1`, `V_{rms}` | `V₀`, `x₁`, `V_rms` (Unicode subscripts when mapped, fallback `_rms`) |
     | `\frac{\sqrt{2}}{2}` / `\frac{a+b}{2}` | `√2/2` / `(a+b)/2` (parenthesize compound numerators/denominators only) |
     | `\hat{H}`, `\mathcal{L}`, `\mathbb{R}` | `Ĥ`, `L`, `ℝ` (combining accents normalized to NFC) |
     | `\foo{x}` | `\foo` stays **visible** (never drop the backslash) |
     | `Here \(a_1 * b_1 * c\) ok` | `a₁ * b₁ * c` (asterisks/underscores uncorrupted) |
     | `$50 and $100` | `$50 and $100` (currency untouched) |
     | ```` ```tex\n\frac{a}{b}\n``` ```` | Raw TeX inside framed box where **every line has equal `visibleLength`** |
     | Unbroken 70+ char path/URL at width 46 | Hard-wrapped so every line has `visibleWidth <= 46` **while preserving active ANSI SGR color codes across line breaks** |
   - Parse with `marked.lexer(..., { gfm: true, breaks: true })` and render Unicode tables (`┌─┬─┐`), framed fenced code blocks, nested lists, blockquotes, links, headings, and rules without corrupting ANSI colors across wraps.
7. **Headless / non-TTY fallback (`chat.mjs`):**
   - Bypass Ink when `--once "<prompt>"` is passed or `stdin`/`stdout` is not a TTY. Render responses via `renderTerminalMarkdown` (`--once` skips saving and prints any `skippedFiles` warnings; piped stdin enforces `quit`/`exit`, replays saved `assistant` + `compare` turns on `--resume`, supports `/compare` + `/combine`, saves turns, and prints the resume hint on exit).
8. **Chat persistence & model restoration (`chats/<id>.json`):**
   - Validate IDs (`^[a-zA-Z0-9_-]+$`), write atomically (temp file + rename) after every completed or aborted turn with `{ id, title, model, remoteUrl?, systemPrompt, createdAt, updatedAt, messages, chatHistory }`. Store compare turns cleanly alongside user prompts and attachments.
   - Support `--resume [id]`, `/history`, and `GET /api/chats`, `GET /api/chats/:id` (restoring saved model/remote endpoint + system prompt), and `DELETE /api/chats/:id`. When deleting the *currently active* session on the server, reset `currentDoc`/chat to a fresh new ID so subsequent turns never resurrect the deleted file.
9. **Offline Web Chat UI (`server.mjs` + `public/index.html`), Compare Mode & OpenAI API:**
   - Serve `/vendor/marked.esm.js` and `/vendor/latex-math.mjs` locally (zero CDNs), transforming messages via `formatMathMarkdown(...)` before `marked.parse(...)` with `<span class="math">` rendering for `MATH_MARK` codespans. Escape raw HTML tokens, restrict links/images to `http(s):` / `mailto:`, use `this.parser.parseInline(tokens)`.
   - Endpoints: `GET /api/info`, `GET /api/chats`, `GET /api/chats/:id`, `DELETE /api/chats/:id`, `GET /api/export`, `POST /api/model` (supporting local GGUF, named backend, and `{ url, model, apiKey }` remote endpoints), `POST /api/system`, `POST /api/presets` (save/delete user presets), `POST /api/temp`, `POST /api/reset`, `POST /api/chat` SSE, `POST /api/compare` SSE (`auto|simultaneous|sequential`), `POST /api/combine` SSE, plus `GET /v1/models` and `POST /v1/chat/completions` (streaming & non-streaming, using active backend when `model` is omitted or `"default"`). Clear `busy = false` and persist session *before* emitting final SSE `done`/`allDone`. Handle `EADDRINUSE` via ephemeral port `0` fallback when `--port` wasn't explicit.
   - Web UI features: word wrapping (`overflow-wrap: anywhere; word-break: break-word;`), code-block Copy + hover `.msg-copy` on **both live and history-loaded** messages/compare lanes, `#modelSelect` (local + discovered endpoints + `"Connect OpenAI URL..."`, turning compare off on single-model select), `#systemSelect` + `<dialog>` prompt editor with Save-as preset, `#tempSelect`, live `#statsBar` (with waiting-for-first-token timer & mode badge), `↑`/`↓` cross-session history (on top/bottom lines of textarea), slash autocomplete supporting inline arguments client-side (`/temp 0.2`, `/system ...`, `/compare ...`, `/model ...`, `/combine`, `/export`, `/new`), drag-and-drop / `+ File` attachment chips, type-ahead queue with **Run next** / **Clear** on pause, **preserve partial response & mark `stopped` on Abort**, filtered Compare `<dialog>` picker + `Auto / Simultaneous / Sequential` toggle + `⊕ Combine` + `auto-combine`, and optional `mouseup` copy-on-select inside chat log.
10. **Shared CLI flags:**
    - Support `-h`/`--help`, `--model <spec>`, `--remote <url|model>`, `--api-key <key>`, `--cpu`, `--context-size <n>` (default `8192`), `--system "<prompt>"`, `--temperature <n>`, and `--max-tokens <n>` on both `chat.mjs` and `server.mjs`; `--once`, `--color`, `--resume [id]`, `--compare`, and `--check` on `chat.mjs`; `--port <n>`, `--host <h>`, and `--open` on `server.mjs`.

---

## 4. Build & Verification Steps

1. Create `.gitignore` and `package.json` (`"type": "module"`, scripts: `setup`, `test`, `check`, `chat`, `chat:cpu`, `chat:resume`, `chat:compare`, `chat-ui`, `start`) and install dependencies (`marked ink react`, plus `node-llama-cpp` if local inference will be used).
2. Run `node setup.mjs --check` (or `npm run check`) to detect hardware, local models, and existing endpoints; fetch a single-file `Q4_K_M` `.gguf` via `curl -C -` **only if §0.2 allows**.
3. Implement all modules cleanly (`setup.mjs`, `chat.mjs`, `server.mjs`, `lib/engine.mjs`, `lib/lanes.mjs`, `lib/check.mjs`, `lib/runtime.mjs`, `lib/chat-store.mjs`, `lib/qol.mjs`, `lib/latex-math.mjs`, `lib/terminal-markdown.mjs`, `lib/tui.mjs`, `public/index.html`, `tests/run.mjs`) using cross-platform `path.join` and `process.platform` branching for OS commands.
4. **Run `npm test` (`tests/run.mjs`)** and verify zero-weight coverage across:
   - **All 11+ renderer & math cases** at width `46` + color stripping + ANSI-preserving hard-wrap + mid-stream incremental block flush with LaTeX (confirming no offset desync/duplication).
   - **Store, presets & QoL:** path-escape rejection, underscore-only session IDs, macOS `.command` resume launcher (running `chat.mjs --resume` in foreground then `exec "${SHELL:-/bin/zsh}" -il` so Terminal stays open), cross-session deduped prompt history, `@file` (UTF-8, UTF-16 BOM, spaces, `file://`, `\ `-escaped, binary skip), `/`-command and `@`-file completion/dropdown descriptions, `clampContextSizeForModel`, `fitPromptToContext`, `resolveEffectiveCompareMode`, `parseArgs`, and 12-colour stable `laneColor` distinctness.
   - **Ink TUI (mock controller + mock `stdin`/`stdout`, polling with deadlines):** `/` dropdown with descriptions (including `/restart` & `/fix`), `@` file dropdown, formatted single-turn & **side-by-side `/compare` columns (both live streaming and committed/resumed)** showing full model names + elapsed wait timer, `/restart` preserving conversation + active `/compare` lanes, immediate user prompt visibility + `@file` badges, full wrapped queue ordering, `/model` turning compare off, `/compare` Space/Enter picker + pre-ticked defaults, `/combine` & `/compcomb`, `/system` full wrapped prompt + custom edit/save, cross-session `↑`, `80 -> 50` column `<Static>` remount resize, fallback notice, and clean `quit` exit.
   - **CLI & Web Server over mock HTTP `127.0.0.1` OpenAI endpoint:** `--help`, `--once` formatted & `--remote`, fallback chain vs explicit model pin, piped multi-turn `--resume`, `GET /`, `/vendor/*`, `/api/info` (`promptHistory`, `presets`), `/api/model` (including remote URL switch), `/api/system`, `/api/temp`, `/api/chat` SSE + abort/stopped, `/api/compare` (`auto`, `sequential`, `simultaneous`), `/api/combine`, `/api/export`, `/api/chats/:id` (GET + active-DELETE reset), `/api/reset`, `/v1/models`, `/v1/chat/completions`, and Web HTML parity ID checks.
5. Run final live integration sanity checks (if backends/models exist on the machine): `npm run check`, `node chat.mjs --help`, `quit | npm --silent run chat`, and single-command `server.mjs` start -> API probe -> stop check.

---

## 5. One-Line Prompt to Run This Bootstrap

> Follow `CHAT_BOOTSTRAP.md` in this workspace. Section 0 first: check which backends/models I already have (download nothing if one works), keep the controller/view contract testable, build `tests/run.mjs` alongside the code, and ensure `npm test` passes completely before finishing. Set up `<MODEL_NAME_OR_GGUF_URL_OR_EXISTING_BACKENDS>` with both `npm run chat` (Ink TUI) and `npm run chat-ui` (browser), then run all verification checks in Section 4.
