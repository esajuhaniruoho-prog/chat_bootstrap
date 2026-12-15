// `npm run check` — is every brain actually answering, how fast, and which model is it? One row per brain.
import { dispatchBrains, resolveTargets, runLane, scrubHosts } from "./lanes.mjs";
import { listModels, modelLabel } from "./runtime.mjs";

// first meaningful line, quotes/escapes stripped — Apple framework errors are 2 KB of nested NSError
const oneLine = (e) => e ? (String(e).replace(/\\+[n"]/g, " ").replace(/["\\]/g, "").split("\n").map((x) => x.trim()).find(Boolean) || "").replace(/\s+/g, " ").slice(0, 90) : "";

export async function healthCheck({ timeoutSec = 60, targets = null, out = process.stdout } = {}) {
  const specs = targets?.length ? targets : [...dispatchBrains().map((b) => b.tag), "mlx"];
  const local = listModels();
  out.write(`checking ${specs.length} brains (parallel, ${timeoutSec}s timeout each)…  local .gguf files: ${local.length ? local.map((m) => modelLabel(m.path)).join(", ") : "none (fine — no local weights needed)"}\n\n`);
  const rows = await Promise.all(specs.map(async (spec) => {
    const t0 = Date.now();
    try {
      const [lane] = await resolveTargets([spec]);
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutSec * 1000);
      let first = 0;
      const r = await runLane(lane, "Reply with exactly the word OK and nothing else.", { systemPrompt: "Be terse.", temperature: 0, maxTokens: 16, signal: ctl.signal, history: [] },
        () => { if (!first) first = Date.now() - t0; });
      clearTimeout(t);
      const ok = !r.error && r.text.trim().length > 0 && !r.stopped;
      return { spec, name: lane.name, ok, first: first / 1000, total: (Date.now() - t0) / 1000, note: oneLine(r.error && scrubHosts(r.error)) || (r.stopped ? "timed out" : r.text.trim().slice(0, 30)), route: r.route };
    } catch (e) { return { spec, name: spec, ok: false, total: (Date.now() - t0) / 1000, note: oneLine(String(e?.message || e)) }; }
  }));
  const w = Math.min(60, Math.max(...rows.map((r) => r.name.length)));
  for (const r of rows) out.write(`${r.ok ? "✅" : "❌"} ${r.name.padEnd(w).slice(0, w)}  ${r.ok ? `first token ${r.first.toFixed(1)}s · total ${r.total.toFixed(1)}s` : `after ${r.total.toFixed(1)}s`}${r.route ? " · → " + r.route : ""}  ${r.ok ? "" : r.note}\n`);
  const good = rows.filter((r) => r.ok).length;
  out.write(`\n${good}/${rows.length} brains answering.\n`);
  return rows;
}
