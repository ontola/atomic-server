// Aggregating run records, the markdown table, and comparing two result files.

/** Nearest-rank percentile of a list of numbers (p in 0..100); null when empty. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function totalTokens(usage) {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** One line of numbers for a set of run records. Skipped runs only count as skipped. */
export function summarize(records) {
  const ran = records.filter(r => !r.skipped);
  const latencies = ran.flatMap(r => r.calls.map(c => c.ms));
  return {
    runs: ran.length,
    skipped: records.length - ran.length,
    passRate: ran.length ? ran.filter(r => r.pass).length / ran.length : null,
    meanTurns: mean(ran.map(r => r.turns)),
    meanToolCalls: mean(ran.map(r => r.calls.length)),
    meanFailedCalls: mean(ran.map(r => r.calls.filter(c => c.isError).length)),
    meanTokens: mean(ran.map(r => totalTokens(r.usage))),
    meanCachedTokens: mean(ran.map(r => r.usage.cacheRead)),
    meanWallMs: mean(ran.map(r => r.wallMs)),
    p50ToolMs: percentile(latencies, 50),
    p95ToolMs: percentile(latencies, 95),
  };
}

/** Per group, plus `total`, in a stable order. */
export function summarizeByGroup(records) {
  const groups = [...new Set(records.map(r => r.group))];
  const out = {};
  for (const g of groups) out[g] = summarize(records.filter(r => r.group === g));
  out.total = summarize(records);
  return out;
}

const fmt = (v, digits = 1) => (v === null || v === undefined ? '-' : Number(v).toFixed(digits));
const pct = v => (v === null ? '-' : `${Math.round(v * 100)}%`);

export function table(byGroup) {
  const lines = [
    '| group | runs | pass | turns | tool calls | failed calls | tokens | cached | wall s | tool p50 ms | tool p95 ms | skipped |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const [g, s] of Object.entries(byGroup)) {
    lines.push(`| ${g} | ${s.runs} | ${pct(s.passRate)} | ${fmt(s.meanTurns)} | ${fmt(s.meanToolCalls)} | ${fmt(s.meanFailedCalls)} | ${fmt(s.meanTokens, 0)} | ${fmt(s.meanCachedTokens, 0)} | ${fmt(s.meanWallMs / 1000)} | ${fmt(s.p50ToolMs, 0)} | ${fmt(s.p95ToolMs, 0)} | ${s.skipped} |`);
  }
  return lines.join('\n');
}

/**
 * Compares two result files on the tasks that ran in both. The rule: bash
 * wins if its pass rate is at least mcp's AND its mean tokens per run are at
 * least 20% lower.
 */
export function compare(a, b) {
  const byVariant = { [a.meta.variant]: a, [b.meta.variant]: b };
  const mcp = byVariant.mcp;
  const bash = byVariant.bash;
  if (!mcp || !bash) throw new Error('compare needs one mcp and one bash result file');

  const ranIn = res => new Set(res.records.filter(r => !r.skipped).map(r => r.task));
  const common = [...ranIn(mcp)].filter(t => ranIn(bash).has(t));
  const pick = res => res.records.filter(r => !r.skipped && common.includes(r.task));
  const m = summarizeByGroup(pick(mcp));
  const s = summarizeByGroup(pick(bash));

  const lines = [
    `Common tasks: ${common.length}. mcp: ${mcp.meta.model}, ${mcp.meta.startedAt}. bash: ${bash.meta.model}, ${bash.meta.startedAt}.`,
    '',
    '| group | pass mcp | pass bash | tokens mcp | tokens bash | turns mcp | turns bash | wall s mcp | wall s bash |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const g of Object.keys(m)) {
    const x = m[g];
    const y = s[g] ?? {};
    lines.push(`| ${g} | ${pct(x.passRate)} | ${pct(y.passRate ?? null)} | ${fmt(x.meanTokens, 0)} | ${fmt(y.meanTokens, 0)} | ${fmt(x.meanTurns)} | ${fmt(y.meanTurns)} | ${fmt(x.meanWallMs / 1000)} | ${fmt(y.meanWallMs / 1000)} |`);
  }

  const mt = m.total;
  const st = s.total;
  const passOk = st.passRate !== null && mt.passRate !== null && st.passRate >= mt.passRate;
  const tokenCut = mt.meanTokens ? 1 - st.meanTokens / mt.meanTokens : null;
  const tokensOk = tokenCut !== null && tokenCut >= 0.2;
  const winner = passOk && tokensOk ? 'bash' : 'mcp';
  lines.push('', `Pass rate: bash ${pct(st.passRate)} vs mcp ${pct(mt.passRate)} (${passOk ? 'ok' : 'lower'}). Tokens per run: bash ${tokenCut === null ? '-' : `${Math.round(tokenCut * 100)}% lower`} than mcp (needs at least 20%).`);
  lines.push(`Verdict: ${winner === 'bash' ? 'bash wins' : 'bash does not win; keep mcp'}.`);
  return { winner, passOk, tokensOk, tokenCut, text: lines.join('\n') };
}
