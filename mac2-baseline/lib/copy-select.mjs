// Copy-on-select for the macOS terminal chat via Accessibility AXSelectedText (native/selwatch.swift).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "selwatch.swift");
const BIN = () => process.env.SELWATCH_BIN || path.join(os.homedir(), ".cache", "mac2-chat", "selwatch");

export function ensureSelwatch() {
  if (process.platform !== "darwin") return null;
  const bin = BIN();
  try {
    const fresh = fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(SRC).mtimeMs;
    if (fresh) return bin;
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const modCache = path.join(os.tmpdir(), "mac2-chat-swift-cache");
    fs.mkdirSync(modCache, { recursive: true });
    const r = spawnSync("xcrun", ["swiftc", "-O", "-module-cache-path", modCache, "-o", bin, SRC], {
      encoding: "utf8",
      timeout: 180_000,
    });
    return r.status === 0 ? bin : null;
  } catch {
    return null;
  }
}

export const decodeLine = (l) => l.replace(/\\(n|\\)/g, (_, c) => (c === "n" ? "\n" : "\\"));

export function startCopyOnSelect({ title, out = process.stdout, copy, onCopy = () => {}, onError = () => {} } = {}) {
  if (process.env.CHAT_COPY_ON_SELECT === "0" || process.platform !== "darwin" || !out.isTTY) return () => {};
  const bin = ensureSelwatch();
  if (!bin) { onError("copy-on-select unavailable (swiftc missing)"); return () => {}; }
  if (spawnSync(bin, ["--probe"], { encoding: "utf8" }).stdout.trim() !== "trusted") {
    onError("copy-on-select needs Accessibility: System Settings → Privacy & Security → Accessibility → enable your terminal app");
    return () => {};
  }
  out.write(`\x1b]0;${title}\x07`);
  const child = spawn(bin, [title], { stdio: ["ignore", "pipe", "ignore"] });
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const text = decodeLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (text && copy(text)) onCopy(text);
    }
  });
  const stop = () => {
    try { child.kill(); } catch {}
    try { out.write("\x1b]0;\x07"); } catch {}
  };
  process.once("exit", stop);
  return stop;
}
