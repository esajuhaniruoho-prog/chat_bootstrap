// Copy-on-select for the terminal chat (macOS).
// The terminal owns selection, so the chat can't see a mouse drag. Terminal.app (and iTerm) publish the
// current selection through Accessibility as AXSelectedText; native/selwatch.swift watches it while the
// focused window is THIS chat (matched by the window title we set) and prints each finished selection.
// We copy it with pbcopy. Native selection and scrollback keep working; nothing about the screen changes.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "selwatch.swift");
const BIN = path.join(os.homedir(), ".cache", "convey-chat", "selwatch");

/** Compile selwatch once (and again whenever the .swift is newer). Returns the binary path or null. */
export function ensureSelwatch() {
  if (process.platform !== "darwin") return null;
  try {
    const fresh = fs.existsSync(BIN) && fs.statSync(BIN).mtimeMs >= fs.statSync(SRC).mtimeMs;
    if (fresh) return BIN;
    fs.mkdirSync(path.dirname(BIN), { recursive: true });
    const r = spawnSync("swiftc", ["-O", "-o", BIN, SRC], { encoding: "utf8", timeout: 180000 });
    return r.status === 0 ? BIN : null;
  } catch { return null; }
}

export const decodeLine = (l) => l.replace(/\\(n|\\)/g, (_, c) => (c === "n" ? "\n" : "\\"));

/**
 * Start copy-on-select. onCopy(text) fires after each copy; onError(msg) once if it can't run.
 * Returns stop(). Disabled with CHAT_COPY_ON_SELECT=0.
 */
export function startCopyOnSelect({ title, out = process.stdout, copy, onCopy = () => {}, onError = () => {} } = {}) {
  if (process.env.CHAT_COPY_ON_SELECT === "0" || process.platform !== "darwin" || !out.isTTY) return () => {};
  const bin = ensureSelwatch();
  if (!bin) { onError("copy-on-select unavailable (swiftc missing)"); return () => {}; }
  if (spawnSync(bin, ["--probe"], { encoding: "utf8" }).stdout.trim() !== "trusted") {
    onError("copy-on-select needs Accessibility: System Settings → Privacy & Security → Accessibility → enable your terminal app");
    return () => {};
  }
  out.write(`\x1b]0;${title}\x07`); // the window title selwatch matches, so only THIS chat's selections copy
  const child = spawn(bin, [title], { stdio: ["ignore", "pipe", "ignore"] });
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const text = decodeLine(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (text && copy(text)) onCopy(text);
    }
  });
  const stop = () => { try { child.kill(); } catch {} try { out.write("\x1b]0;\x07"); } catch {} };
  process.once("exit", stop);
  return stop;
}
