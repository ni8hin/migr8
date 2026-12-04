import type { AnalysisResult, RiskLevel } from "./analysis/types.js";
import type { PreviewReport } from "./workflow/workflow.js";

const ICON: Record<RiskLevel, string> = { low: "🟢", medium: "🟡", high: "🟠", critical: "🔴" };

export function riskBadge(r: RiskLevel): string {
  return `${ICON[r]} ${r.toUpperCase()}`;
}

export function renderAnalysis(a: AnalysisResult, opts: { includeSql?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`## Risk: ${riskBadge(a.overallRisk)}`, "", a.summary, "");
  for (const s of a.statements) {
    const top = s.findings.length ? s.findings : [];
    lines.push(`### #${s.index + 1} (line ${s.line}) — ${riskBadge(s.risk)}${s.transactional ? "" : " — non-transactional"}`);
    if (opts.includeSql !== false) lines.push("```sql", s.sql.length > 1200 ? s.sql.slice(0, 1200) + "\n-- …" : s.sql, "```");
    for (const f of top) {
      lines.push(`- **${f.title}** (${f.risk})${f.willFail ? " — ❌ will fail" : ""}${f.dataLoss ? " — 🗑️ data loss" : ""}${f.breaksRunningApp ? " — 💥 breaks running app" : ""}`);
      lines.push(`  ${f.why}`);
      if (f.lock) lines.push(`  Lock: ${f.lock}`);
      if (f.saferAlternative) lines.push(`  Safer: ${f.saferAlternative}`);
      if (f.saferSql) lines.push("  ```sql", ...f.saferSql.split("\n").map((l) => `  ${l}`), "  ```");
    }
    lines.push("");
  }
  const global = a.findings.filter((f) => f.statement === -1);
  if (global.length) {
    lines.push("### Migration-wide");
    for (const f of global) {
      lines.push(`- **${f.title}** (${f.risk}) — ${f.why}${f.saferAlternative ? ` Safer: ${f.saferAlternative}` : ""}`);
    }
    lines.push("");
  }
  lines.push(`### Rollback (${a.rollback.reversibility})`);
  if (a.rollback.sql.length) lines.push("```sql", a.rollback.sql.join("\n"), "```");
  else lines.push("No automatic rollback could be generated.");
  for (const w of a.rollback.warnings) lines.push(`- ⚠️ ${w}`);
  lines.push("- A generated rollback restores structure; it is not a data backup.");
  if (a.dataChecks.length) {
    lines.push("", "### Data checks");
    for (const d of a.dataChecks) {
      const res = d.result === undefined ? (d.message ? ` → ${d.message}` : " (not run)") : ` → ${d.failed ? "❌" : "✅"} ${d.message}`;
      lines.push(`- #${d.statement + 1} ${d.description}${res}`);
    }
  }
  return lines.join("\n");
}

export function renderPreview(p: PreviewReport, opts: { userApprovalDialog?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`# Migr8 preview — ${p.environment}`, "");
  if (p.blockers.length) {
    lines.push("## ❌ Blocked", ...p.blockers.map((b) => `- ${b}`), "");
  }
  if (p.shadow) {
    const sh = p.shadow;
    lines.push("## Shadow validation (real PostgreSQL, structure only, no data)");
    if (sh.ok) lines.push(`✅ All ${sh.statementsRun} statement(s) executed successfully in ${sh.durationMs} ms.`);
    else if (sh.error) lines.push(`${sh.error.inconclusive ? "⚠️ Inconclusive" : "❌ Failed"}: ${sh.error.statement >= 0 ? `statement #${sh.error.statement + 1}: ` : ""}${sh.error.message}`);
    if (sh.changes.length) {
      lines.push("", "Resulting schema changes:");
      for (const c of sh.changes) lines.push(`- ${c}`);
    }
    if (sh.replayWarnings.length) {
      lines.push("", `Replay notes (${sh.replayWarnings.length}):`);
      for (const w of sh.replayWarnings.slice(0, 10)) lines.push(`- ${w}`);
      if (sh.replayWarnings.length > 10) lines.push(`- … ${sh.replayWarnings.length - 10} more`);
    }
    lines.push("");
  }
  lines.push(renderAnalysis({ ...p.analysis, dataChecks: p.dataChecks }), "");
  lines.push("## Next step");
  if (p.executable && p.confirmationPhrase && opts.userApprovalDialog) {
    lines.push(
      `Plan **${p.planId}** is ready (expires ${p.expiresAt}).`,
      "If the user wants to apply it, call migr8_apply_migration with this plan_id. Migr8 will show the user an approval dialog where they review the SQL and type the confirmation themselves. You do not need, and will not receive, the confirmation phrase.",
    );
  } else if (p.executable && p.confirmationPhrase) {
    lines.push(
      `Plan **${p.planId}** is ready (expires ${p.expiresAt}).`,
      `To execute, the user must explicitly approve by replying with: \`${p.confirmationPhrase}\``,
      p.analysis.overallRisk === "high" || p.analysis.overallRisk === "critical"
        ? `Because the risk is ${p.analysis.overallRisk.toUpperCase()}, applying also requires acknowledge_risk=true, which only the user may grant after reading the risks above.`
        : "",
    );
  } else {
    lines.push(p.executionNote ?? "Not executable.", p.planId ? `Plan id for verification: ${p.planId}` : "");
  }
  return lines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n");
}
