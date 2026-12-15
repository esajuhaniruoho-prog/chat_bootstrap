# mac2-baseline — Unified Apple Silicon + Cross-Platform Chat Workbench

Synthesizes the best of [`CHAT_BOOTSTRAP.md`](../CHAT_BOOTSTRAP.md) v4.1+, [`mac-baseline`](../mac-baseline), and [`win-baseline`](../win-baseline) with **zero GGUF lock-in**:

- **First-class Apple Silicon MLX (`mlx` / `mlx:<model>`):** Auto-discovers cached MLX models in `~/.cache/huggingface/hub` (such as `mlx-community/Qwen4-35B-A3B-4bit-text`), connects directly if an `mlx_lm.server` is already listening on `FM_MLX_HOST` / `:8080`, or automatically starts & keeps warm a managed offline `mlx_lm.server` subprocess (`HF_HUB_OFFLINE=1`).
- **Native Apple Foundation Models (`apple-fm` & `apple-fm-pcc`):** Ships `native/apple-fm.swift` (compiled automatically on first use) for real token streaming from `SystemLanguageModel.default` (`apple-fm`, on-device Apple Intelligence) and `PrivateCloudComputeLanguageModel` (`apple-fm-pcc` via macOS Shortcut `apple-fm-pcc`, `pcc-brain`, or signed PCC binary).
- **Convey Fleet, OpenAI & Ollama (`#tags`, `--remote`, `/remote`, `ollama:<tag>`, `gw:<id>`):** Full support for `notes-dispatch.json` `#tags`, local OpenAI/Ollama servers (`:8080`, `:11434`, `:1234`), and remote endpoints.
- **Optional Local GGUF (`node-llama-cpp`):** Preserves `win-baseline`'s GPU-to-CPU fallback pool, `clampContextSizeForModel`, and `fitPromptToContext` whenever `.gguf` files are placed in `models/` — never required when MLX, Apple FM, or remote backends exist.

## Quick Start

```bash
cd mac2-baseline
npm install
npm test                  # 60+ offline verification checks (no weights or external network needed)
node setup.mjs --check    # Inspect Silicon, cached MLX models, Apple FM / PCC, local servers & GGUFs
npm run check             # Live parallel latency & health table across discovered brains
npm run chat              # Ink Terminal UI (side-by-side /compare, /compcomb, /restart, /fix, `/` & `@` menus)
npm run chat-ui           # Offline Browser Web Chat UI + OpenAI /v1 API on http://127.0.0.1:3456
```

## Enabling `apple-fm-pcc` on Any Unentitled Mac (Zero Developer Entitlement Needed)

Apple's `PrivateCloudComputeLanguageModel()` API traps on unsigned CLI binaries unless called by an Apple-entitled host like **Shortcuts.app**:
1. Open **Shortcuts** on macOS → click **+** and name the shortcut **`apple-fm-pcc`**.
2. Add **Use Model** → choose **Cloud (Private Cloud Compute)** with input **Shortcut Input**, followed by **Stop and Output**.
3. `mac2-baseline` auto-detects `apple-fm-pcc` in `shortcuts list` (or `PCC_SHORTCUT=<name>`) and routes `apple-fm-pcc` through it automatically!
