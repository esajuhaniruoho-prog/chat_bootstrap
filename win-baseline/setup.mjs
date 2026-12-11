import { spawn } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import readline from "readline/promises";
import { fileURLToPath } from "url";
import { getLlama, LlamaLogLevel } from "node-llama-cpp";
import { listModelsBySize } from "./lib/runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODELS_DIR = path.join(__dirname, "models");

function formatGb(bytes) {
    return `${(bytes / (1024 ** 3)).toFixed(2)} GB`;
}

function recommendTier(ramBytes) {
    const gb = ramBytes / (1024 ** 3);
    if (gb < 12) return "0.5B–1.5B Q4_K_M (~0.5–1.1 GB weights)";
    if (gb < 24) return "1.5B–4B Q4_K_M (~1.1–2.5 GB weights)";
    if (gb < 48) return "3B–8B Q4_K_M (~2.0–5.0 GB weights)";
    return "7B–32B Q4_K_M (~4.5–20 GB weights)";
}

async function probeLocalEndpoint(name, url) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 700);
    try {
        const res = await fetch(url, { signal: ac.signal });
        if (!res.ok) return null;
        return { name, url };
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function runCurlDownload(url, destPath) {
    const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
    const args = ["-L", "-C", "-", "--fail", "--retry", "3", "-o", destPath, url];
    return new Promise((resolve, reject) => {
        const child = spawn(curlBin, args, { stdio: "inherit" });
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`${curlBin} exited with code ${code}`));
        });
    });
}

async function inspectEnvironment() {
    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();

    let gpuBackend = "cpu";
    try {
        const llama = await getLlama({ logLevel: LlamaLogLevel.error });
        gpuBackend = llama.gpu || "cpu";
        await llama.dispose();
    } catch {
        gpuBackend = "cpu (probe failed)";
    }

    const [localModels, ollama, lmstudio] = await Promise.all([
        listModelsBySize(MODELS_DIR),
        probeLocalEndpoint("Ollama", "http://127.0.0.1:11434/v1/models"),
        probeLocalEndpoint("LM Studio", "http://127.0.0.1:1234/v1/models")
    ]);

    return {
        platform: `${os.platform()} ${os.arch()}`,
        cpuModel: cpus[0]?.model || "unknown",
        cpuCores: cpus.length,
        totalMem,
        freeMem,
        gpuBackend,
        recommendedTier: recommendTier(totalMem),
        localModels,
        localServers: [ollama, lmstudio].filter(Boolean)
    };
}

async function main() {
    const checkOnly = process.argv.includes("--check") || !process.stdin.isTTY;
    const info = await inspectEnvironment();

    console.log("Local Chat Setup & Pre-flight Check");
    console.log(`- Platform:     ${info.platform}`);
    console.log(`- CPU:          ${info.cpuModel} (${info.cpuCores} threads)`);
    console.log(`- Memory:       ${formatGb(info.totalMem)} total (${formatGb(info.freeMem)} free)`);
    console.log(`- GPU backend:  ${info.gpuBackend}`);
    console.log(`- Recommended:  ${info.recommendedTier}`);
    console.log(`- Local GGUFs:  ${info.localModels.length === 0 ? "none in models/" : info.localModels.map((m) => `${m.name} (${formatGb(m.sizeBytes)})`).join(", ")}`);
    if (info.localServers.length > 0) {
        console.log(`- Local APIs:   ${info.localServers.map((s) => `${s.name} (${s.url})`).join(", ")}`);
    }

    if (checkOnly) return;

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        console.log("");
        const answer = (await rl.question("Paste a direct single-file .gguf URL to download into models/ (or press Enter to finish): ")).trim();
        if (!answer) {
            console.log("Setup complete. Run: npm run chat   or   npm run chat-ui");
            return;
        }
        if (!/^https?:\/\//i.test(answer)) {
            throw new Error("URL must start with http:// or https://");
        }
        const parsed = new URL(answer);
        const suggested = path.basename(parsed.pathname) || "model.gguf";
        const customName = (await rl.question(`Filename [${suggested}]: `)).trim() || suggested;
        const safeName = path.basename(customName).endsWith(".gguf") ? path.basename(customName) : `${path.basename(customName)}.gguf`;

        await fs.mkdir(MODELS_DIR, { recursive: true });
        const destPath = path.join(MODELS_DIR, safeName);
        console.log(`Downloading -> ${destPath} (resumable with curl -C -)...`);
        await runCurlDownload(answer, destPath);
        const stat = await fs.stat(destPath);
        console.log(`Verified saved file: ${safeName} (${stat.size.toLocaleString()} bytes)`);
        console.log("Ready! Run: npm run chat   or   npm run chat-ui");
    } finally {
        rl.close();
    }
}

main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
});
