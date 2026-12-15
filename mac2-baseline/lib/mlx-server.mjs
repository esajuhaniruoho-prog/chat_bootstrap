// Native Apple Silicon MLX discovery & managed mlx_lm.server lifecycle.
// Discovers:
//   1. An already-running MLX OpenAI server on FM_MLX_HOST or http://127.0.0.1:8080/v1
//   2. Cached MLX models in ~/.cache/huggingface/hub/models--* (e.g. mlx-community/Qwen4-35B-A3B-4bit-text)
//   3. Installed `mlx_lm.server` binary (/opt/homebrew/bin/mlx_lm.server or PATH)
// When a local cached MLX model is used and no external server is listening on :8080, spawns and keeps warm
// a single managed `mlx_lm.server` subprocess with HF_HUB_OFFLINE=1 (zero corporate proxy / network issues).
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

export function hfHubCacheDir() {
  if (process.env.MLX_CACHE_DIR) return process.env.MLX_CACHE_DIR;
  if (process.env.HF_HUB_CACHE) return process.env.HF_HUB_CACHE;
  if (process.env.HF_HOME) return path.join(process.env.HF_HOME, "hub");
  return path.join(os.homedir(), ".cache", "huggingface", "hub");
}

export function findMlxServerBin() {
  if (process.env.MLX_SERVER_BIN) return fs.existsSync(process.env.MLX_SERVER_BIN) ? process.env.MLX_SERVER_BIN : null;
  for (const cand of ["/opt/homebrew/bin/mlx_lm.server", "/usr/local/bin/mlx_lm.server", path.join(os.homedir(), ".local/bin/mlx_lm.server")]) {
    if (fs.existsSync(cand)) return cand;
  }
  const which = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["mlx_lm.server"], { encoding: "utf8" });
  return which.status === 0 ? which.stdout.trim().split(/\r?\n/)[0] : null;
}

/** Scan HuggingFace hub cache for downloaded MLX safetensors models, newest first. */
export function listCachedMlxModels(cacheDir = hfHubCacheDir()) {
  if (!fs.existsSync(cacheDir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("models--")) continue;
    const parts = entry.name.slice("models--".length).split("--");
    if (parts.length < 2) continue;
    const repoId = `${parts[0]}/${parts.slice(1).join("--")}`;
    const shortName = parts.slice(1).join("--");
    const modelRoot = path.join(cacheDir, entry.name);
    const snapsDir = path.join(modelRoot, "snapshots");
    if (!fs.existsSync(snapsDir)) continue;

    let preferredRev = null;
    try { preferredRev = fs.readFileSync(path.join(modelRoot, "refs", "main"), "utf8").trim(); } catch {}
    const revs = fs.readdirSync(snapsDir).filter((r) => fs.statSync(path.join(snapsDir, r)).isDirectory());
    if (!revs.length) continue;
    const rev = preferredRev && revs.includes(preferredRev) ? preferredRev : revs[0];
    const snapPath = path.join(snapsDir, rev);
    const cfgPath = path.join(snapPath, "config.json");
    if (!fs.existsSync(cfgPath)) continue;

    const files = fs.readdirSync(snapPath);
    const hasWeights = files.some((f) => f.endsWith(".safetensors") || f.endsWith(".safetensors.index.json"));
    if (!hasWeights) continue;

    let totalShards = 1, readyShards = 1, complete = true;
    const idxPath = path.join(snapPath, "model.safetensors.index.json");
    if (fs.existsSync(idxPath)) {
      try {
        const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
        const expected = [...new Set(Object.values(idx.weight_map || {}))];
        if (expected.length > 0) {
          totalShards = expected.length;
          readyShards = expected.filter((s) => fs.existsSync(path.join(snapPath, s))).length;
          complete = readyShards === totalShards;
        }
      } catch {}
    } else {
      complete = files.some((f) => f.endsWith(".safetensors"));
      readyShards = complete ? 1 : 0;
    }

    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch {}
    const isMlx = /mlx/i.test(repoId) || Boolean(cfg.quantization && typeof cfg.quantization.bits === "number");
    if (!isMlx) continue;

    let supportsEnableThinking = false;
    for (const tf of ["tokenizer_config.json", "chat_template.jinja"]) {
      try {
        if (fs.readFileSync(path.join(snapPath, tf), "utf8").includes("enable_thinking")) {
          supportsEnableThinking = true;
          break;
        }
      } catch {}
    }

    const st = fs.statSync(snapPath);
    found.push({
      repoId,
      shortName,
      snapshotPath: snapPath,
      mtime: st.mtimeMs,
      supportsEnableThinking,
      complete,
      readyShards,
      totalShards,
    });
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

/** Resolve an `mlx` or `mlx:<query>` spec against cached MLX models. */
export function resolveCachedMlxModel(query = "", cacheDir = hfHubCacheDir()) {
  const models = listCachedMlxModels(cacheDir);
  if (!models.length) return null;
  if (!query || query === "mlx" || query === "default" || query === "default_model") return models[0];
  const q = String(query).replace(/^mlx:/i, "").toLowerCase();
  return models.find((m) => m.repoId.toLowerCase() === q || m.shortName.toLowerCase() === q)
    || models.find((m) => m.repoId.toLowerCase().includes(q) || m.shortName.toLowerCase().includes(q))
    || null;
}

export async function probeRunningMlxServer(baseUrl, timeoutMs = 900) {
  const clean = baseUrl.replace(/\/$/, "");
  try {
    const r = await fetch(`${clean}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const data = await r.json();
    const ids = (data?.data || []).map((m) => m.id).filter(Boolean);
    const nonDefault = ids.find((id) => id !== "default_model") || ids[0] || "default_model";
    return { url: clean, modelId: nonDefault, shortName: nonDefault.split("/").pop() };
  } catch {
    return null;
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

let _managed = null; // { proc, port, url, modelPath, repoId, readyPromise }

export async function stopManagedMlxServer() {
  if (!_managed) return;
  const cur = _managed;
  _managed = null;
  try { cur.proc.kill("SIGTERM"); } catch {}
}

process.once("exit", () => {
  if (_managed?.proc) {
    try { _managed.proc.kill("SIGTERM"); } catch {}
  }
});

/**
 * Ensure a local `mlx_lm.server` is running for `cachedModel` (or raw `modelSpec`),
 * returning `{ url: "http://127.0.0.1:<port>/v1", model: "default_model" }`.
 */
export async function ensureManagedMlxServer(cachedOrSpec, { signal } = {}) {
  const bin = findMlxServerBin();
  if (!bin) throw new Error("mlx_lm.server not found (install via `brew install mlx-lm` or start an MLX server on :8080)");

  const cached = typeof cachedOrSpec === "object" && cachedOrSpec?.snapshotPath
    ? cachedOrSpec
    : resolveCachedMlxModel(String(cachedOrSpec || ""));

  if (cached && cached.complete === false) {
    throw new Error(
      `MLX weights for ${cached.repoId} are still downloading in HuggingFace cache (${cached.readyShards}/${cached.totalShards} shards complete)`,
    );
  }

  const modelArg = cached ? cached.snapshotPath : String(cachedOrSpec).replace(/^mlx:/i, "");
  const repoId = cached ? cached.repoId : modelArg;

  if (_managed && _managed.modelPath === modelArg && _managed.proc.exitCode === null) {
    await _managed.readyPromise;
    return { url: _managed.url, model: "default_model", repoId };
  }

  await stopManagedMlxServer();
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}/v1`;
  const args = ["--model", modelArg, "--host", "127.0.0.1", "--port", String(port), "--log-level", "WARNING"];
  if (cached?.supportsEnableThinking && process.env.MLX_THINK !== "1") {
    args.push("--chat-template-args", JSON.stringify({ enable_thinking: false }));
  }

  const env = {
    ...process.env,
    ...(cached ? { HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" } : {}),
    NO_PROXY: [process.env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(","),
  };

  const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr = (stderr + d.toString("utf8")).slice(-2000); });

  const readyPromise = (async () => {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("aborted while starting mlx_lm.server");
      if (proc.exitCode !== null) {
        throw new Error(`mlx_lm.server exited (${proc.exitCode}): ${stderr.trim().split("\n").slice(-3).join(" ")}`);
      }
      const probe = await probeRunningMlxServer(url, 600);
      if (probe) return probe;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`mlx_lm.server timed out starting ${repoId}`);
  })();

  _managed = { proc, port, url, modelPath: modelArg, repoId, readyPromise };
  try {
    await readyPromise;
  } catch (err) {
    await stopManagedMlxServer();
    throw err;
  }
  return { url, model: "default_model", repoId };
}
