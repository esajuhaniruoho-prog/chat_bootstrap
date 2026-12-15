# Local / Remote Chat Bootstrap — v4 (Claude edition)

**This is `CHAT_BOOTSTRAP.md` (v3) with every gap that two independent builds fell into closed.** Two agents built from this
blueprint on 2026-12-10/11: the `win-baseline/` in this repo (Antigravity, Windows, local GGUF) and `convey chat`
(Claude Code, macOS, remote "brains"). Both shipped bugs a human had to find by hand. Every rule marked **[v4]** below is
one of those bugs turned into a requirement *and* a test. Where v4 and v3 disagree, v4 wins.
The full side-by-side evaluation is in `EVAL-convey-chat-vs-win-baseline.md`.

---

## 0. Non-negotiables [v4]: read these before writing any code

1. **`npm test` IS the acceptance gate, not a manual checklist.** Write `tests/run.mjs` *with* the code, drive the real Ink
   TUI through mock `stdin`/`stdout` (`render(App, { stdin, stdout })`, `isTTY = true`, `setRawMode(){}`), and do not call
   the build done until it passes. A step you verified by hand once is not verified. **Every bug a human reports becomes a
   test first, then gets fixed.** (Agent 2 "verified" with ad-hoc scripts; the human then found 9 TUI bugs in an evening.)
2. **Never download model weights unless the user asked for that model on that machine.** Run `setup --check` first. If
   the user already has *any* working backend (a running Ollama/LM Studio/MLX/OpenAI-compatible endpoint, a gateway, a
   command-line "brain"), use it and download nothing. Ask when unsure. (Agent 2 pulled 4.5 GB onto a laptop whose owner
   uses only remote models.)
3. **Read the user's context before the spec's defaults.** "Local GGUF" is the default *example*. If the user's environment
   has its own model fleet, those are the backends (§3.11). The spec describes the *quality bar*; the user's machines
   describe the *backends*.
4. **The formatting rule covers every surface (§3.5).** It is the rule the human cares about most. Check it on each
   surface in the list, in tests.
5. **The view is a function of (data, current terminal width) (§3.10).** Never store pre-rendered strings in scrollback.


---

## 1. Prerequisites & Stack

1. **Prerequisites:** Verify `node -v` (`>= 22`, required by `ink@8.0.0`) and `curl` (`curl.exe` on Windows PowerShell).
2. **Stack:** `node-llama-cpp` + `marked` + `ink` + `react` (all ESM, pure Node.js `.mjs` with `React.createElement`—no JSX/TypeScript build step).
   - `node-llama-cpp` ships prebuilt native binaries inside npm `optionalDependencies` for **macOS** (`mac-arm64-metal`, `mac-x64`), **Linux** (`linux-x64`, `linux-arm64`, `linux-x64-vulkan`, `linux-x64-cuda`), and **Windows** (`win-x64`, `win-arm64`, `win-x64-vulkan`, `win-x64-cuda`).
   - `ink@8.0.0` + `react@19.3.1` use pure JS / WASM (`yoga-layout`) with zero native build steps.
3. **Hardware sizing check before downloading a model:**
   - **macOS:** `sysctl -n machdep.cpu.brand_string` and `sysctl -n hw.memsize`
   - **Linux:** `nproc`, `free -h`, `nvidia-smi` / `vulkaninfo --summary`
   - **Windows:** CPU/RAM WMI properties (`Win32_Processor`, `Win32_ComputerSystem`, `Win32_OperatingSystem`)
   - **Cross-platform (`node-llama-cpp`):** `node node_modules/node-llama-cpp/dist/cli/cli.js inspect gpu`
   - Sizing rule of thumb: on 24–32 GB RAM (or 16+ GB Apple Silicon), `0.5B–4B Q4_K_M` (~0.5–2.5 GB) runs fast and `7B–8B Q4_K_M` (~4.5–5 GB) fits comfortably. Prefer **single-file** `.gguf` weights over multi-part split files.
4. **Downloading a `.gguf` model:**
   - **[v4] Only after §0.2 allows it.** Fetch the `.gguf` into `models/` with `curl -L -C - --fail --retry 3` (`curl.exe` on Windows) and verify the downloaded byte length matches `content-length` (`-C -` ensures multi-GB downloads resume if interrupted). Do **not** `git clone` large model repositories.

---

## 2. Target Architecture & Scripts

Keep terminal and browser strictly separated:

| Command | Script | Behavior |
|---|---|---|
| `npm run setup` | `node setup.mjs` | Inspect hardware/existing models/local APIs and download `.gguf` via `curl -C -` |
| `npm test` | `node tests/run.mjs` | Run standalone portable unit/TUI/HTML verification suite (no weights needed) |
| `npm run chat` | `node chat.mjs` | **Ink TUI chat** (headless Markdown output when piped or `--once`) |
| `npm run chat:cpu` | `node chat.mjs --cpu` | Terminal chat forced to CPU |
| `npm run chat:resume` | `node chat.mjs --resume` | Resume latest chat (or `npm run chat:resume -- <id>` for a specific chat) |
| `npm run chat-ui` | `node server.mjs --open` | **Browser Web Chat UI** (`http://127.0.0.1:3456`) |
| `npm start` | `node server.mjs` | Start Web Chat server without auto-opening browser |

Directory layout:
```text
<workspace>/
├── .gitignore                 # Ignore node_modules/, package-lock.json, models/, chats/
├── package.json
├── setup.mjs                  # Interactive hardware/endpoint check & resumable GGUF fetcher
├── chat.mjs                   # Entrypoint: Ink TUI (TTY) + headless mode (--once / piped)
├── server.mjs                 # Local HTTP + SSE server
├── tests/
│   └── run.mjs                # Standalone portable verification suite (npm test)
├── lib/
│   ├── runtime.mjs            # Shared arg parsing, GGUF auto-discovery, sampling defaults
│   ├── chat-store.mjs         # Shared JSON conversation persistence under chats/
│   ├── qol.mjs                # Clipboard copy, @file attach/complete, presets, MD export
│   ├── latex-math.mjs         # Shared LaTeX math -> Unicode formatter (used by TUI & Web)
│   ├── terminal-markdown.mjs  # marked.lexer() -> ANSI blocks, Unicode tables, word-wrap
│   └── tui.mjs                # Ink TUI (React.createElement, no JSX build step)
├── public/
│   └── index.html             # Offline Web Chat UI with history sidebar
├── models/
│   └── <model-name>.gguf
└── chats/                     # Auto-created JSON conversation logs
```

---

## 3. Core Requirements

1. **`.gitignore` and zero hardcoded model filenames:**
   - Ignore `node_modules/`, `package-lock.json`, `models/`, and `chats/` in `.gitignore`.
   - Never hardcode a model filename in code or HTML. When `--model` is omitted, auto-discover the newest `.gguf` file in `models/`, and drive all UI headers/labels/placeholders dynamically from the loaded filename.
2. **Prevent endless repetition loops:**
   - `node-llama-cpp` defaults `temperature` to `0` (greedy decoding) with no repetition penalty or token cap, which causes small models to get stuck in verbatim loops.
   - Always pass non-greedy sampling + DRY penalty + token cap on **every** `session.prompt(...)` call (both CLI and Web), with `--temperature` and `--max-tokens` overrides:
     ```js
     {
       temperature: 0.6,
       minP: 0.05,
       topP: 0.9,
       maxTokens: 1024,
       dryRepeatPenalty: { strength: 0.8 }
     }
     ```
3. **Quiet startup & GPU-to-CPU memory fallback (`lib/runtime.mjs`):**
   - Pass `logLevel: LlamaLogLevel.error` to `getLlama(...)` so `llama.cpp` tokenizer warnings do not clutter output.
   - In `createModelPool`, load weights and contexts with `gpuLayers: { fitContext: { contextSize } }`, catching allocation errors to dispose partial GPU state and retry with `gpuLayers: 0` (CPU RAM) so multi-model compares do not crash when VRAM is tight.
   - When reusing a pooled `contextSequence` across `/model`, `/system`, `/compare`, or `/v1/chat/completions`, pass `disposeSequence: false` to `session.dispose(...)` and call `sequence.eraseContextTokenRanges([{ start: 0, end: sequence.nextTokenIndex }])` first so pooled sequences remain valid.
   - **Per-model context clamping & token-budget fitting (`fitPromptToContext`):** Default requested `contextSize` to `8192` (with `--context-size 16384` / `32768` override for large-context models), and clamp each local model's actual context to `Math.min(requestedContextSize, model.trainContextSize)` (`clampContextSizeForModel`) so smaller-window models (e.g., 2K/4K native limits) are never forced past their trained context, while remote/cloud OpenAI compare targets receive the full prompt and can use larger server-side windows. Before calling `session.prompt(...)` locally, tokenize with `model.tokenize(prompt)` against that model's remaining `contextSize` budget (`contextSize - usedTokens - outputReserve - shiftMargin`) and binary-search-trim attached `<file>` blocks if needed so `node-llama-cpp`'s `contextShift` never drops an oversized user turn into a blank greeting.
4. **2026 Ink TUI (`lib/tui.mjs`):**
   - **Scrollback-friendly `<Static>` + incremental block streaming + viewport-capped `/compare`:** In single-model chat, commit `You` + model header immediately and flush completed `marked.lexer()` blocks incrementally into `<Static>` so you can scroll up freely even mid-stream. For side-by-side `/compare`, pass `Math.max(16, colWidth - 4)` wrap width, put `wrap="truncate"` on headers/footers, and cap live `/compare` height strictly below `useWindowSize().rows` with a `-5`-row safety cushion (`… (N lines above)`) so Ink never enters `outputHeight >= viewportRows` fullscreen rewrite mode or repeats `You [compare]` lines; the full untruncated comparison writes to `<Static>` on completion.
   - **Visual turn separation:** Render the User message in a left-bordered `You` block, followed by an **explicit blank row (`<Box height={1} />`)**, followed by the left-bordered `<model>` block—so long pasted prompts never run visually into the assistant's reply.
   - **Type-ahead & prompt queue:** Keep the composer, `usePaste`, and `useInput` active while generating (whenever no picker overlay is open). Pressing `Enter` during generation appends the prompt to a visible `Queued (N)` bar and auto-dispatches queued turns one-by-one when active generation finishes. `Esc`/`Ctrl+C` aborts active generation and pauses the queue (`Enter` when idle resumes, `Esc` when idle clears input then queue); `quit`/`exit` exits immediately.
   - **Paste-safe multi-line composer & live `/` / `@` autofill dropdowns:** Use Ink's `usePaste` hook (bracketed paste) so pasted multi-line text inserts `\n` rather than submitting on line 1. Support `Shift+Enter` / `Ctrl+J` (`\n`) for newlines, `Left`/`Right`/`Home`/`End`/`Backspace`/`Delete`/`Ctrl+U` for editing, cross-session `Up`/`Down` prompt history (`getRecentUserPrompts`), and `Tab` completion. **Explicitly render a live dropdown menu above the composer whenever typing `/` (showing every matching `command` + `description` from `SLASH_COMMANDS`) or `@` (showing matching local files/directories).**
   - **[v4] No silent waiting.** A backend that has not produced a token after ~3 s must show elapsed time and *which* lane is
     waiting. Slow backends must stream (prefer a backend's native streaming API over a wrapper that returns only at the end).
   - **Thinking spinner & status bar:** Show an animated Braille spinner (`Thinking... (1.2s)`) before the first token arrives, plus live tokens, `tok/s`, queued count, context usage (`<used>/<contextSize> ctx`), temperature, and `Esc stop · Enter queue`.
   - **`@file` attachment, Tab completion & Drag-and-Drop:** Typing `@path` autocompletes local files/dirs on `Tab`. Both pasted/dragged terminal file paths (unquoted paths, `"quoted paths with spaces"`, POSIX `\`-escaped spaces, and `file://` URIs) and explicit `@path` references auto-normalize on paste and expand readable UTF-8 / UTF-16 BOM text files (capped at ~64 KB/file and fitted to `contextSize`) into `<file path="...">` context blocks on submit (with `[ @name ]` badges in both single-turn and `/compare` history). Warn explicitly when binary/image files are skipped (`text-only models`).
   - **Interactive pickers & commands (with `.catch` error reporting):**
     - `/history`: arrow-key (`↑`/`↓` + `Enter`, `d`/`Del` to delete, `Esc` cancel) picker to resume saved chats from `chats/`.
     - `/model`: arrow-key picker to hot-swap between `.gguf` files in `models/` **and** discovered running local OpenAI endpoints (`127.0.0.1:11434`, `:1234`, `:8080`).
     - `/remote <url|model>`: connect single-model chat directly to any OpenAI-compatible remote or local endpoint (including `--remote <url|model>` + `--api-key <key>` CLI flags and `OPENAI_BASE_URL` / `OPENAI_API_KEY` env vars, usable even with zero `.gguf` files in `models/`).
     - **[v4] `/compare` with no arguments opens a multi-select picker** (`Space` toggles, `Enter` starts, `Esc` cancels; the
       highlighted row is used if nothing is ticked) listing every backend by display name, so the user can put **exactly two
       specific models** side by side. Every lane header states **which model it actually is** (`#zbook — qwen3:8b`, never just
       `zbook`); when the backend reports the route it took (fallbacks!), show it in the lane footer (`→ openai/gpt-oss-120b`).
     - **[v4] Compare is a visible mode.** While armed, the status bar starts with `⚖ COMPARE <lanes> (/compare off)`.
       **Picking a single model in `/model` turns compare off**; the next prompt goes to that model only.
     - **[v4] Each lane has its own stable colour**, from a palette of at least 12 plus a name hash (same model → same colour in
       every session, TUI and Web). Never `idx === 0 ? cyan : magenta`: with 3+ lanes that is just two colours again.
     - **[v4] More than 3 lanes:** columns become unreadable. Commit each lane's **full formatted** answer to `<Static>` as soon
       as it finishes, and show one live status line per still-running lane (`⠙ #pcc — waiting… / last words`).
     - **[v4] `/combine [model]`:** after a compare, send the question plus every non-error answer to one model with "merge into
       one best answer, note real disagreements"; stream it like a normal turn, labelled `⊕ combined by <model> (N answers)`.
     - `/compare [auto|sim|seq|off] [targets...]`: resolve lane display names upfront before loading, and stream N side-by-side columns across local `.gguf` models and/or remote OpenAI-compatible URLs (`https://host/v1|model`). Default `auto` uses **sequential** when all lanes are local (avoiding single-machine GPU/CPU thread stalls) and **simultaneous** whenever any lane is remote.
     - `/system [prompt]`: arrow-key preset picker (*Concise*, *Coder*, *Reviewer*, *JSON Extractor*) or custom system prompt override.
       **[v4]** The picker shows the **full text** of the highlighted prompt (wrapped, never truncated), has a `● Current` row
       and a `✎ Custom…` row, and `e` loads the highlighted prompt into the composer for editing. `/system save <name>` and
       `/system delete <name>` persist user presets (e.g. `~/.config/<app>/presets.json`); the Web UI offers the same through a
       `<dialog>` editor with a textarea and an optional "save as" name.
     - `/temp <0..2>`: adjust sampling temperature mid-session.
     - `/copy` & `/copy code`: copy last reply (including `compare` outputs) or last fenced code block to OS clipboard (`clip.exe` UTF-16LE on Windows, `pbcopy` on macOS, `wl-copy`/`xclip`/`xsel` on Linux).
     - `/print` & `/export`: write a clean Markdown transcript (`chats/<id>.md`) containing session metadata, every question, every assistant or `compare` turn (with per-model `tokens`, `tok/s`, `elapsedSec`, and `stopped` status), `@file` attachments, and per-turn UTC timestamps.
     - `/clear`: start a new saved session; `/help`: show commands and shortcuts.
     - `/exit`, `/quit`, `exit`, `quit` (case-insensitive trimmed): exit cleanly without sending to the model, and print `Session saved: <id>`, `Resume this chat: npm run chat:resume -- <id>` (plus `node chat.mjs --resume <id>`), and `Resume latest chat: npm run chat:resume` whenever the session has messages.
   - **`Esc` and `Ctrl+C` handling:** Pass `{ exitOnCtrlC: false }` to Ink `render(...)`. While generating, `Esc` or `Ctrl+C` aborts `AbortController` (`stopOnAbortSignal: true`) without exiting; when idle, `Ctrl+C` disposes the model/context and exits cleanly. Ignore `key.eventType === "release"`.
5. **Real `marked.lexer()` ANSI Markdown + LaTeX math renderer (`lib/terminal-markdown.mjs` + `lib/latex-math.mjs`):**
   - **[v4] Surfaces: the rules below apply to EVERY place model text appears:** single-chat live stream, single-chat
     committed blocks, **each `/compare` lane while it is still streaming**, each finished lane, `/combine`, `/history` replay,
     `--resume` replay, headless `--once`/pipe output, and the Web UI (live and final). A build that formats only the final
     single-chat answer fails this section. (Agent 2 shipped raw `**` and `\(` in live compare columns.)
   - Never print raw `**bold**`, `` `code` ``, `### Heading`, or mangled `\[ ... \]` LaTeX (`[` / `]` / raw `\frac` / `\times`) in the terminal, and never break words mid-word at the terminal edge.
   - Normalize LaTeX math (`\[...\]`, `\(...\)`, `$$...$$`, math `$...$` outside fenced/inline code) into readable Unicode symbols (`×`, `÷`, `±`, `°`, `√`, `φ`, nested `\frac{a}{b}`, superscripts) before lexing so `marked` does not strip `\` escapes into bare `[` / `]`.
   - **[v4] Math is converted into a *marked* inline-code span** (prefix the text with an invisible U+2061), so Markdown can
     never eat the `*` and `_` inside it, and the renderers draw it as math rather than code: cyan in the terminal,
     `<span class="math">` in the browser. **Display math keeps the indentation of the line it sits on**, so a `\[ … \]` inside a
     list item stays inside the bullet. `\\` in display math starts a new line.
   - **[v4] Named renderer cases. Each one is a test with this exact expected output:**

     | Input | Expected |
     |---|---|
     | `- **Active:**\n  \[ P = V \times I \cos(\phi) \approx \frac{\sqrt{2}}{2}\,\text{W} \]\n- next` | `• Active:` / `  P = V × I cos(φ) ≈ √2/2 W` / `• next` |
     | `\( S\sin\phi \)` | `S sin φ` (space between product and function) |
     | `\cos(\phi)` | `cos(φ)` (no space before `(`) |
     | `V_0`, `x_1`, `V_{rms}` | `V₀`, `x₁`, `V_rms` (Unicode subscripts where they exist, never `V_(rms)`) |
     | `\frac{\sqrt{2}}{2}` / `\frac{a+b}{2}` | `√2/2` / `(a+b)/2` (parenthesise only compound parts) |
     | `\hat{H}`, `\mathcal{L}`, `\mathbb{R}` | `Ĥ`, `L`, `ℝ` (combining accents, NFC-normalised) |
     | `\foo{x}` (unknown command) | `\foo` stays **visible**; never silently drop the backslash and glue words |
     | `$50 and $100` | unchanged (currency is not math) |
     | ```` ```tex\n\frac{a}{b}\n``` ```` | raw TeX inside a code frame whose **every line has the same visible width** |
     | an unbroken 70-char path at width 46 | hard-split, no line longer than 46 |

   - Parse with `marked.lexer(normalized, { gfm: true, breaks: true })` and render headings, bold, italic, strikethrough, inline code, links, framed fenced code blocks, Unicode-bordered tables (`┌─┬─┐`), nested lists, blockquotes, and rules with ANSI-aware word wrapping (hard-wrapping unbroken paths/URLs wider than `width` while preserving active ANSI color codes across breaks).
6a. **[v4] Resize correctness (`lib/tui.mjs`).** Store scrollback items as **data or render functions of width**, never as
    strings pre-wrapped at the old width. On `useWindowSize()` change, debounce ~120 ms, write `\x1b[2J\x1b[3J\x1b[H`, and
    remount `<Static>` (bump its `key`) so the history re-prints at the new width. Test: send a long answer at 80 columns, set
    `stdout.columns = 50` and emit `resize`; no re-printed line may be wider than 50.
6b. **[v4] Controller / view split.** `ChatTuiApp({ controller })` (or `App({ engine })`) talks to a documented controller
    interface only (`send`, `compare`, `combine`, `brains`, `setModel`, `setSystem`, `reset`, `resume`, `promptHistory`, plus
    read-only `modelName`, `temperature`, `systemPrompt`, `used`, `contextSize`, `chat`), and `startTui(controller, { stdin,
    stdout })` accepts injected streams. The view never touches models, files or the network itself, so tests drive it with a
    mock.
6c. **[v4] Pluggable backends (`lib/lanes.mjs`).** One `runLane(lane, prompt, ctx, onToken)` with lane kinds `local` (gguf),
    `openai` (any `/v1/chat/completions` URL, streaming), `ollama` (native `/api/chat` streaming, `think:false` for reasoning
    models when speed matters), and `command` (an executable that reads the prompt on stdin and streams the answer on stdout;
    a non-zero "busy" exit code is reported as *busy*, not as a crash). A backend that only works on one host runs there
    (e.g. via `ssh host '<absolute path> …'`) instead of failing or popping windows locally. History is sent as a
    `messages` array to `openai`/`ollama` lanes and folded into the prompt (`User: … / Assistant: …`) for single-shot lanes.
6d. **[v4] Backend health (`npm run check`).** One table: every backend, ✅/❌, time to first token, total, actual route or
    model, and a **one-line** error (framework errors can be kilobytes of nested text, so trim them).
6. **Headless / non-TTY fallback (`chat.mjs`):**
   - When `--once "<prompt>"` is passed or `stdin`/`stdout` is not a TTY (pipes/scripts/CI), bypass Ink's raw-mode TUI and run headless using `renderTerminalMarkdown` (`--once` skips saving; piped stdin enforces `quit`/`exit`, replays saved `compare` + `assistant` turns on `--resume`, saves each turn to `chats/`, and prints the resume hint on exit).
7. **Chat persistence & model restoration (`chats/<id>.json`):**
   - Save every session to `chats/<id>.json` after **each completed or `Esc`/Stop-aborted turn**, storing `{ id, title, model, systemPrompt, createdAt, updatedAt, messages, chatHistory }` using `session.getChatHistory()`. Store compare turns as a `{ role: "user", text, attachedFiles, timestamp }` entry paired with `{ role: "compare", mode, timestamp, results: [{ model, text, tokens, elapsedSec, tokPerSec, stopped }] }`.
   - Validate session IDs (`^[a-zA-Z0-9_-]+$`).
   - Support `--resume` / `--resume <id>` in CLI (`session.setChatHistory`, automatically loading the session's saved `model` from `models/` unless `--model` was explicitly passed), TUI `/history`, and `GET /api/chats`, `GET /api/chats/:id` (restoring the saved session's model & updating the header dropdown), `DELETE /api/chats/:id` + sidebar in Web UI.
8. **Offline Web Chat UI (`server.mjs` + `public/index.html`), Compare Mode & OpenAI API:**
   - Serve `node_modules/marked/lib/marked.esm.js` at `/vendor/marked.esm.js` and `lib/latex-math.mjs` at `/vendor/latex-math.mjs` locally (zero external CDNs), passing chat text through `formatMathMarkdown(...)` before `marked.parse(...)`.
   - Escape raw `html` tokens, restrict `link`/`image` href schemes to `http(s):` / `mailto:`, and use `this.parser.parseInline(tokens)` in `marked`'s custom `link` renderer.
   - Support `GET /api/info` (including `systemPresets`, `temperature`, `systemPrompt`, `contextUsed`, `contextSize`, and cross-session `promptHistory`), `POST /api/model` (hot-swap single-chat `.gguf` model from header dropdown), `POST /api/system` (apply preset or custom system prompt and reset KV/session), `POST /api/temp` (set temperature `0..2`), `GET /api/export` (**Export .md** button returning formatted Markdown with per-turn timestamps and compare stats), `POST /api/chat` (SSE streaming returning `{ done: true, tokens, tokPerSec, elapsedSec, contextUsed, contextSize }` + `req.on("close")` abort + 409 lock if busy), `POST /api/reset`, plus OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions` (streaming & non-streaming) so remote tools or other machines can call this server directly. Always persist session history and clear `busy = false` **before** emitting the final SSE `{ done: true }` / `{ allDone: true }` event and closing the stream so immediate queued follow-ups do not race into `409`.
   - Support `POST /api/compare` with dynamic `targets` (any 2+ local `.gguf` files or `{ url, model, apiKey }` remote OpenAI endpoints) and `mode: "auto" | "simultaneous" | "sequential"`, streaming tagged `{ lane, token, tokPerSec }` SSE events.
   - Handle `EADDRINUSE` cleanly by falling back to an ephemeral port (`0`) when `--port` was not explicitly passed.
   - Include word-wrapping (`overflow-wrap: anywhere; word-break: break-word;`), code-block Copy buttons **and per-message Copy buttons** (`.msg-copy-btn`), header **System preset/custom selector** (`#systemSelect`) + **Temperature selector** (`#tempSelect`), live **`#statsBar`** (`tokens · tok/s · used/max ctx · t=...`), **`ArrowUp`/`ArrowDown` prompt history**, drag-and-drop / **+ File** attachment (reading dropped text files client-side up to 64 KB, skipping binaries, showing removable `@name` chips, and expanding into `<file>` blocks for both single chat and Compare), type-ahead queueing (`Enter` / **Queue** button during streaming appends to a removable queue strip and auto-dispatches sequentially; **Stop** pauses with **Run next** / **Clear** controls), `Shift+Enter` for newline, **+ New chat**, the history sidebar, header model switcher (including local `.gguf`s, discovered local endpoints, and `Connect OpenAI URL...`), and Compare controls (add/remove/pick local or remote lanes + **Auto / Simultaneous / Sequential** toggle).
9. **Shared CLI flags:**
   - Support `-h`/`--help` (print usage and exit without loading a model), `--model <path>`, `--remote <url|model>`, `--api-key <key>`, `--cpu`, `--context-size <n>` (default `8192`), `--system "<prompt>"`, `--temperature <n>`, and `--max-tokens <n>` on both `chat.mjs` and `server.mjs`, plus `--once "<prompt>"`, `--color`, and `--resume [id]` on `chat.mjs`.

---

## 4. Build & Verification Steps

1. Create `.gitignore` and `package.json` (`"type": "module"`) with the 7 scripts (`setup`, `test`, `chat`, `chat:cpu`, `chat:resume`, `chat-ui`, `start`), then run `npm install node-llama-cpp marked ink react`.
2. Run `node setup.mjs --check` first to discover existing models/local endpoints and check hardware sizing, then download a single-file `Q4_K_M` `.gguf` into `models/` (via `npm run setup` or `curl -C -`) only if needed.
3. Implement `setup.mjs`, `tests/run.mjs`, `lib/runtime.mjs`, `lib/chat-store.mjs`, `lib/qol.mjs`, `lib/latex-math.mjs`, `lib/terminal-markdown.mjs`, `lib/tui.mjs`, `chat.mjs`, `server.mjs`, and `public/index.html` (using `path.join`, and branching browser open on `process.platform`: `win32` -> `cmd /c start`, `darwin` -> `open`, Linux -> `xdg-open`).
4. Verify every path after the final edit:
   - **[v4] Required TUI tests** (mock controller + mock terminal, no weights, no network beyond `127.0.0.1` mocks):
     `/` opens the dropdown listing every command **with descriptions**; single answer contains no `**` / `\(`; **live compare
     frames** (not only the final output) contain formatted text and every lane's model name; type-ahead queue runs prompts in
     order and shows `Queued (1)`; `/model` pick → status bar loses `COMPARE` and the next turn calls `send`, not `compare`;
     `/compare` picker with `Space` picks exactly two lanes; `/system` picker shows the full text and `/system <text>` sets
     it; `↑` recalls a prompt from **another** session; resize re-prints at the new width; N lanes → N distinct colours.
     Plus a mock OpenAI server for `--once`, multi-turn piped history, and the Web server endpoints.
   - **[v4] Tests must not depend on fragile sleeps around asynchronous commits.** Poll for the condition with a deadline
     instead (v3's compare-badge assertion fails on a fast macOS machine).
   - **Portable unit & TUI suite (`npm test`):** Run `npm test` (`tests/run.mjs`) and confirm zero-model-weight verification passes across CLI `--help`/`setup --check`, `ChatStore` cross-session history, drag-and-drop/`@file`, `clampContextSizeForModel`, `fitPromptToContext`, ANSI Markdown + LaTeX math, Ink `/` dropdown rendering, type-ahead queue, scrollback safety, and Web HTML integrity.
   - **Markdown, LaTeX math & table renderer:** Confirm `renderTerminalMarkdown` renders headings, bold, inline code, fenced code blocks, Unicode tables (`┌─┬─┐`), and LaTeX `\[...\]` (`\frac`, `\sqrt`, `\times`, `\phi`, `^\circ`, `\text{...}`) cleanly with zero raw `**`, `[`, `]`, or `\times`.
   - **Ink TUI:** Confirm `lib/tui.mjs` renders via `ink`'s `renderToString`, simulated TTY keypresses (`q`,`u`,`i`,`t`,`\r`) exit cleanly without invoking inference, and typing + `Enter` while a turn is actively generating queues the prompt and auto-dispatches it once the first turn resolves.
   - **CLI one-shot, context fitting & drag-and-drop file expansion:** Run `node chat.mjs --help` (`0`, without loading a model), `node chat.mjs --color --once "Explain HTTP status codes in 3 short bullet points with bold labels."`, and verify `@package.json`, quoted paths with spaces, `\ `-escaped paths, UTF-16 BOM text files, and `file://` URIs expand into `<file>` blocks, `fitPromptToContext` trims oversized files to fit `contextSize` while preserving the user's question, and binary/image files return explicit `skippedFiles` warnings without attaching raw bytes.
   - **CLI persistence, `--resume`, exit hint, `quit` & anti-loop:** Pipe `"Count from 1 to 10 with brief explanations"` + `"quit"` into `node chat.mjs --color` (confirm `Resume this chat:` prints exact session ID), then pipe `"quit"` into `npm --silent run chat:resume -- <id>` and verify restored turns and exit code `0`.
   - **Script wiring:** Pipe `"quit"` into `npm --silent run chat` and confirm exit code `0`.
   - **Web Chat, Model Switch, Export, OpenAI API & Compare (single command: start -> probe -> stop):** Start `node server.mjs --port 3457`, poll `GET /api/info` until `200`, verify `GET /` (`200`), `GET /vendor/marked.esm.js` (`200`), `GET /vendor/latex-math.mjs` (`200`), `POST /api/model`, `POST /api/temp`, `POST /api/system`, `POST /api/chat` SSE (`200` + `tokens`/`tokPerSec`/`contextUsed`), `GET /api/export` (`200`), `GET /api/chats`, `GET /api/chats/<id>`, `POST /api/reset`, `POST /v1/chat/completions`, and `POST /api/compare` (both `simultaneous` and `sequential`, including remote URL target), then stop the test server.

---

## 5. One-Line Prompt to Run This Bootstrap

> Follow `CHAT_BOOTSTRAP_claude.md` in this workspace. Section 0 first: check which backends I already have (and download
> nothing if one works); build the tests with the code; `npm test` must pass before you say done. Then set up `<MODEL_NAME_OR_GGUF_URL_OR_MY_EXISTING_BACKENDS>` (`Q4_K_M`) with both `npm run chat` (Ink TUI) and `npm run chat-ui` (browser), then run all verification checks in Section 4.
