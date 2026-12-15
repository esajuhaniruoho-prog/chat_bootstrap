// Native macOS Apple Foundation Models integration (on-device SystemLanguageModel & Private Cloud Compute).
// Compiles native/apple-fm.swift once into ~/.cache/mac2-chat/apple-fm.
// For `apple-fm-pcc`, supports (in priority order):
//   1. Explicit APPLE_FM_PCC_CMD or convey's `pcc-brain` (locally on Mini or via CONVEY_MINI_SSH when configured)
//   2. A macOS Shortcut named `PCC_SHORTCUT` or `apple-fm-pcc` (Shortcuts.app holds Apple's PCC entitlement natively)
//   3. Signed `apple-fm --mode pcc` binary (checks com.apple.developer.private-cloud-compute safely without SIGTRAP)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "apple-fm.swift");
const BIN = () => process.env.APPLE_FM_BIN || path.join(os.homedir(), ".cache", "mac2-chat", "apple-fm");

export function ensureAppleFmBin() {
  if (process.platform !== "darwin") return null;
  const bin = BIN();
  try {
    const fresh = fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(SRC).mtimeMs;
    if (fresh) return bin;
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const modCache = path.join(os.tmpdir(), "mac2-chat-swift-cache");
    fs.mkdirSync(modCache, { recursive: true });
    const r = spawnSync("xcrun", ["swiftc", "-parse-as-library", "-O", "-module-cache-path", modCache, "-o", bin, SRC], {
      encoding: "utf8",
      timeout: 180_000,
    });
    return r.status === 0 ? bin : null;
  } catch {
    return null;
  }
}

let _probeCache = null;
export function probeAppleFm({ force = false } = {}) {
  if (_probeCache && !force) return _probeCache;
  if (process.platform !== "darwin") {
    _probeCache = { onDevice: "unsupported", pcc: "unsupported", pccEntitled: false, shortcut: null };
    return _probeCache;
  }
  const bin = ensureAppleFmBin();
  let parsed = { onDevice: "unavailable", pcc: "unavailable", pccEntitled: false };
  if (bin) {
    try {
      const r = spawnSync(bin, ["--probe"], { encoding: "utf8", timeout: 10_000 });
      if (r.status === 0 && r.stdout.trim()) parsed = JSON.parse(r.stdout.trim());
    } catch {}
  }
  let shortcut = process.env.PCC_SHORTCUT || null;
  if (!shortcut) {
    try {
      const sc = spawnSync("shortcuts", ["list"], { encoding: "utf8", timeout: 4000 });
      if (sc.status === 0) {
        const names = sc.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        shortcut = names.find((n) => /^(apple-fm-pcc|pcc-brain|pcc)$/i.test(n)) || null;
      }
    } catch {}
  }
  _probeCache = { ...parsed, shortcut };
  return _probeCache;
}

export function streamAppleFm({ mode = "on-device", prompt, systemPrompt, temperature, maxTokens, signal, onToken = () => {} }) {
  return new Promise((resolve, reject) => {
    if (mode === "pcc") {
      const info = probeAppleFm();
      if (info.shortcut && !info.pccEntitled) {
        const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
        const p = spawn("shortcuts", ["run", info.shortcut], { stdio: ["pipe", "pipe", "pipe"] });
        let out = "", err = "", stopped = false;
        const onAbort = () => { stopped = true; p.kill("SIGTERM"); };
        signal?.addEventListener("abort", onAbort, { once: true });
        p.stdout.on("data", (d) => { const s = d.toString("utf8"); out += s; onToken(s); });
        p.stderr.on("data", (d) => { err += d.toString("utf8"); });
        p.on("error", reject);
        p.on("close", (code) => {
          signal?.removeEventListener("abort", onAbort);
          if (stopped) return resolve({ text: out.trim(), route: `shortcuts/${info.shortcut}`, stopped: true });
          if (code !== 0) return reject(new Error(err.trim() || `shortcuts run ${info.shortcut} exited ${code}`));
          resolve({ text: out.trim(), route: `shortcuts/${info.shortcut}`, stopped: false });
        });
        p.stdin.end(fullPrompt);
        return;
      }
    }

    const bin = ensureAppleFmBin();
    if (!bin) return reject(new Error("apple-fm helper unavailable (requires macOS 26+ and Xcode / Swift toolchain)"));

    const args = ["--mode", mode];
    if (systemPrompt) args.push("--system", systemPrompt);
    if (typeof temperature === "number") args.push("--temperature", String(temperature));
    if (typeof maxTokens === "number") args.push("--max-tokens", String(maxTokens));

    const p = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "", stopped = false;
    const onAbort = () => { stopped = true; p.kill("SIGTERM"); };
    signal?.addEventListener("abort", onAbort, { once: true });

    p.stdout.on("data", (d) => {
      const chunk = d.toString("utf8");
      out += chunk;
      onToken(chunk);
    });
    p.stderr.on("data", (d) => { err += d.toString("utf8"); });
    p.on("error", reject);
    p.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      const route = (err.match(/route=(\S+)/) || [])[1] || null;
      const cleanErr = err.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("route=")).join(" ").trim();
      if (stopped) return resolve({ text: out, route, stopped: true });
      if (code !== 0) return reject(new Error(cleanErr || `apple-fm exited ${code}`));
      resolve({ text: out, route, stopped: false });
    });
    p.stdin.end(prompt);
  });
}
