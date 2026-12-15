#!/usr/bin/env node
// Hardware, MLX, Apple Foundation Models, local server & optional GGUF pre-flight check + resumable GGUF fetcher.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { MODELS_DIR, listModels } from "./lib/runtime.mjs";
import { listCachedMlxModels, findMlxServerBin, probeRunningMlxServer } from "./lib/mlx-server.mjs";
import { probeAppleFm } from "./lib/apple-fm.mjs";
import { MLX_URL, discoverLocalEndpoints } from "./lib/lanes.mjs";

const formatGb = (b) => `${(b / 1024 ** 3).toFixed(2)} GB`;

function cpuBrand() {
  if (process.platform === "darwin") {
    const r = spawnSync("sysctl", ["-n", "machdep.cpu.brand_string"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return os.cpus()[0]?.model || "unknown";
}

function recommendTier(ramBytes) {
  const gb = ramBytes / 1024 ** 3;
  if (gb < 12) return "0.5B–2B 4-bit (~0.5–1.5 GB)";
  if (gb < 24) return "2B–8B 4-bit (~1.5–5 GB)";
  if (gb < 40) return "4B–14B 4-bit / MoE (~2.5–10 GB)";
  return "8B–35B+ 4-bit / MoE (~5–24 GB)";
}

function runCurlDownload(url, destPath) {
  const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
  const args = ["-L", "-C", "-", "--fail", "--retry", "3", "-o", destPath, url];
  return new Promise((resolve, reject) => {
    const child = spawn(curlBin, args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${curlBin} exited with code ${code}`))));
  });
}

export async function inspectEnvironment() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const cachedMlx = listCachedMlxModels();
  const mlxBin = findMlxServerBin();
  const [liveMlx, endpoints] = await Promise.all([
    probeRunningMlxServer(MLX_URL, 600),
    discoverLocalEndpoints(500),
  ]);
  const appleFm = process.platform === "darwin" ? probeAppleFm() : null;
  const ggufs = listModels();

  return {
    platform: `${os.platform()} ${os.arch()}`,
    cpu: `${cpuBrand()} (${os.cpus().length} cores)`,
    totalMem,
    freeMem,
    recommendedTier: recommendTier(totalMem),
    mlxBin,
    cachedMlx,
    liveMlx,
    appleFm,
    endpoints,
    ggufs,
  };
}

async function main() {
  const checkOnly = process.argv.includes("--check") || !process.stdin.isTTY;
  const info = await inspectEnvironment();

  console.log("mac2-baseline Setup & Hardware / Backend Pre-flight");
  console.log(`- Platform:       ${info.platform}`);
  console.log(`- CPU / Silicon:  ${info.cpu}`);
  console.log(`- Memory:         ${formatGb(info.totalMem)} total (${formatGb(info.freeMem)} free) -> fits ${info.recommendedTier}`);
  console.log(`- MLX runtime:    ${info.mlxBin || "not installed (brew install mlx-lm)"}`);
  console.log(`- MLX cached:     ${info.cachedMlx.length ? info.cachedMlx.map((m) => `${m.repoId}${m.complete === false ? ` (downloading: ${m.readyShards}/${m.totalShards} shards)` : " (ready)"}`).join(", ") : "none in ~/.cache/huggingface/hub"}`);
  if (info.liveMlx) {
    console.log(`- MLX live HTTP:  ${info.liveMlx.url} (${info.liveMlx.modelId})`);
  }
  if (info.appleFm) {
    const pccNote = info.appleFm.pcc === "available"
      ? (info.appleFm.pccEntitled ? "available (signed)" : info.appleFm.shortcut ? `available (Shortcut '${info.appleFm.shortcut}')` : "SDK available (create Shortcut 'apple-fm-pcc' or sign entitlement)")
      : info.appleFm.pcc;
    console.log(`- Apple FM:       on-device=${info.appleFm.onDevice} · PCC=${pccNote}`);
  }
  console.log(`- Local APIs:     ${info.endpoints.length ? info.endpoints.map((e) => `${e.label}:${e.model}`).join(", ") : "none currently listening"}`);
  console.log(`- Local GGUFs:    ${info.ggufs.length ? info.ggufs.map((g) => `${g.file} (${formatGb(g.size)})`).join(", ") : "none in models/ (not required when MLX / Apple FM / remote is available)"}`);

  if (checkOnly) return;

  const hasWorkingBackend = info.cachedMlx.length > 0 || Boolean(info.liveMlx) || info.appleFm?.onDevice === "available" || info.endpoints.length > 0 || info.ggufs.length > 0;
  if (hasWorkingBackend && !process.argv.includes("--download")) {
    console.log("\nReady! Existing local/native backends detected — no GGUF download needed.");
    console.log("Run: npm run check   or   npm run chat   or   npm run chat-ui");
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question("\nOptional: paste a single-file .gguf URL to download into models/ (or press Enter to skip): ")).trim();
    if (!answer) return;
    if (!/^https?:\/\//i.test(answer)) throw new Error("URL must start with http:// or https://");
    const parsed = new URL(answer);
    const suggested = path.basename(parsed.pathname) || "model.gguf";
    const customName = (await rl.question(`Filename [${suggested}]: `)).trim() || suggested;
    const safeName = path.basename(customName).endsWith(".gguf") ? path.basename(customName) : `${path.basename(customName)}.gguf`;
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    const destPath = path.join(MODELS_DIR, safeName);
    console.log(`Downloading -> ${destPath} (resumable curl -C -)...`);
    await runCurlDownload(answer, destPath);
    const st = fs.statSync(destPath);
    console.log(`Saved ${safeName} (${st.size.toLocaleString()} bytes)`);
  } finally {
    rl.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
