// `npm run check` — parallel health probe across MLX, Apple FM / PCC, convey brains, local APIs, and local GGUFs.
import { discoverDefaultSpecs, resolveTargets, runLane, scrubHosts } from "./lanes.mjs";
import { listModels, modelLabel, createModelPool } from "./runtime.mjs";
import { listCachedMlxModels, stopManagedMlxServer } from "./mlx-server.mjs";

const oneLine = (e) =>
  e
    ? (String(e).replace(/\\+[n"]/g, " ").replace(/["\\]/g, "").split("\n").map((x) => x.trim()).find(Boolean) || "")
        .replace(/\s+/g, " ")
        .slice(0, 110)
    : "";

export async function healthCheck({ timeoutSec = 90, targets = null, out = process.stdout } = {}) {
  let specs = targets?.length ? targets : await discoverDefaultSpecs();
  if (process.platform === "darwin" && !targets?.length && !specs.includes("apple-fm-pcc")) {
    specs = [...specs, "apple-fm-pcc"];
  }
  const localGguf = listModels();
  const cachedMlx = listCachedMlxModels();
  out.write(
    `checking ${specs.length} backend(s) (${timeoutSec}s timeout)…  ` +
    `MLX cached: ${cachedMlx.length ? cachedMlx.map((m) => m.shortName).join(", ") : "none"} · ` +
    `local .gguf: ${localGguf.length ? localGguf.map((m) => modelLabel(m.path)).join(", ") : "none"}\n\n`,
  );

  const pool = createModelPool();
  try {
    const rows = await Promise.all(
      specs.map(async (spec) => {
        const t0 = Date.now();
        try {
          const [lane] = await resolveTargets([spec]);
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), timeoutSec * 1000);
          let first = 0;
          const r = await runLane(
            lane,
            "Reply with ONLY the word OK.",
            { pool, systemPrompt: "Reply with ONLY the word OK.", temperature: 0, maxTokens: 16, signal: ctl.signal, history: [] },
            () => { if (!first) first = Date.now() - t0; },
          );
          clearTimeout(t);
          const ok = !r.error && r.text.trim().length > 0 && !r.stopped;
          return {
            spec,
            name: lane.name,
            ok,
            first: (first || Date.now() - t0) / 1000,
            total: (Date.now() - t0) / 1000,
            note: oneLine(r.error && scrubHosts(r.error)) || (r.stopped ? "timed out" : r.text.trim().slice(0, 30)),
            route: r.route,
          };
        } catch (e) {
          return { spec, name: spec, ok: false, total: (Date.now() - t0) / 1000, note: oneLine(String(e?.message || e)) };
        }
      }),
    );

    const w = Math.min(64, Math.max(24, ...rows.map((r) => r.name.length)));
    for (const r of rows) {
      out.write(
        `${r.ok ? "✅" : "❌"} ${r.name.padEnd(w).slice(0, w)}  ` +
        `${r.ok ? `first ${(r.first || 0).toFixed(1)}s · total ${r.total.toFixed(1)}s` : `after ${r.total.toFixed(1)}s`}` +
        `${r.route ? " · → " + r.route : ""}  ${r.ok ? "" : r.note}\n`,
      );
    }
    const good = rows.filter((r) => r.ok).length;
    out.write(`\n${good}/${rows.length} backend(s) answering.\n`);
    return rows;
  } finally {
    await pool.disposeAll();
    await stopManagedMlxServer();
  }
}
