> **mac-baseline**: the macOS build of this bootstrap ("convey chat"), built against a fleet of remote brains (OpenAI-compatible servers,
> Ollama, a gateway, and command-line brains, some pinned to one host and reached over ssh), with no local weights needed. It is built to
> `CHAT_BOOTSTRAP_claude.md`. Hosts are env vars: `FM_MLX_HOST`, `FM_FREE_HOST`, `ZBOOK_HOST`, `CONVEY_MINI_SSH`,
> `CONVEY_MINI_HOSTNAME`, `NOTES_DISPATCH`, `APPLE_BIN`, `REMOTE_APPLE_BIN`. Default-brain fallback: `CHAT_FALLBACK`
> (default `#gemma,#zb,#mlx`); `/compare` pre-ticks `CHAT_COMPARE` (default `#applefm,#pcc,#zb,#mlx`), `npm run chat:compare`
> boots into it. Run `npm install && npm test` (48 checks, no weights, no network).

# Convey Chat

The "perfect chat" bootstrap (Ink TUI + offline Web UI + OpenAI API), with **convey's brains as the models**. No local model weights.

Report card: `convey-chat.feature` · lives on the Mini as Boot pane **Convey Chat** → http://<mini-host>:3456

## Brains (lanes)
| Spec | What |
|---|---|
| `#pcc` `#applefm` `#mlx` `#zbook` `#gemma` `#groq` `#deepseek` `#gemini` `#puter` `#merlib` `#variablereactance` `#rfz` `#all` | every brain in `apple/config/notes-dispatch.json` (same contract as Notes `#tags`) |
| `tags:all` | every single #tag brain (aggregators `#rfz`/`#all` excluded) |
| `mlx` | Mini MLX :8080, streamed |
| `gw:<model>` / `gw:all` | FreeLLMAPI gateway models (Mini :3001, `~/.fm-free.key`) |
| `https://host/v1\|model` | any OpenAI-compatible endpoint |

`#pcc` only works ON the Mini (Private Cloud Compute refuses outside Terminal.app → `pcc-brain`).

## Use
```
npm run chat                    # TUI (default brain #gemma; CHAT_BRAIN=#pcc to change)
npm run chat-ui                 # browser
/model                          # pick any brain
/compare tags:all               # next prompt → every brain side by side
/combine [brain]                # merge the last compare into one answer
/history /system /temp /copy /export /clear /help
```
