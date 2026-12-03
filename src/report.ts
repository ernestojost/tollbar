import type { ReviewResult } from './review.ts';
import type { Finding, Severity } from './types.ts';

const SEV_LABEL: Record<Severity, string> = { critical: 'CRÍTICO', major: 'IMPORTANTE', minor: 'MENOR', info: 'INFO' };
const CAT_LABEL: Record<string, string> = {
  security: 'Seguridad',
  bug: 'Bug',
  data: 'Datos',
  performance: 'Rendimiento',
  maintainability: 'Mantenimiento',
  deploy: 'Deploy',
  'ai-slop': 'Error típico de IA',
};

interface Paint {
  red(s: string): string;
  yellow(s: string): string;
  green(s: string): string;
  dim(s: string): string;
  bold(s: string): string;
  badge(light: ReviewResult['light'], s: string): string;
}

function paint(enabled: boolean): Paint {
  const c = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    red: c('31'),
    yellow: c('33'),
    green: c('32'),
    dim: c('2'),
    bold: c('1'),
    badge: (light, s) => (enabled ? `\x1b[1;${light === 'red' ? '97;41' : light === 'yellow' ? '30;43' : '30;42'}m ${s} \x1b[0m` : `[${s}]`),
  };
}

function headline(r: ReviewResult): { label: string; text: string } {
  const n = r.findings.length + r.hiddenCount;
  if (r.light === 'green') return { label: 'OK', text: n ? 'Nada grave.' : 'No encontré problemas.' };
  const graves = r.findings.filter((f) => f.severity === 'critical' || f.severity === 'major').length;
  if (r.light === 'red') {
    const label = r.blocked ? 'BLOQUEA' : 'REVISAR';
    return { label, text: `${graves} ${graves === 1 ? 'problema importante' : 'problemas importantes'}${r.blocked ? ': no deployes así.' : '.'}` };
  }
  return { label: 'REVISAR', text: `${n} ${n === 1 ? 'detalle menor' : 'detalles menores'}.` };
}

function sevColor(p: Paint, s: Severity): (x: string) => string {
  return s === 'critical' ? (x) => p.bold(p.red(x)) : s === 'major' ? p.red : s === 'minor' ? p.yellow : p.dim;
}

/** A single prompt the person can paste into their coding agent to fix everything. */
export function agentPrompt(r: ReviewResult): string {
  if (!r.findings.length) return '';
  const lines = r.findings.map(
    (f, i) => `${i + 1}. ${f.file}:${f.line} — ${f.title}.${f.fix ? ` ${f.fix}` : ''}`,
  );
  return `Revisá y corregí estos problemas que encontró un review automático. Verificá cada uno antes de cambiar nada; si alguno no es real, explicá por qué y no lo toques:\n${lines.join('\n')}`;
}

export function renderText(r: ReviewResult, color: boolean): string {
  const p = paint(color);
  const out: string[] = [];
  const h = headline(r);
  out.push(p.dim(`tollbar · ${r.range.label} · ${r.files.length} archivos, +${r.added} −${r.removed}`));
  out.push('');
  out.push(`${p.badge(r.light, h.label)} ${p.bold(h.text)}`);

  r.findings.forEach((f: Finding, i: number) => {
    out.push('');
    const sc = sevColor(p, f.severity);
    out.push(`${p.bold(`${i + 1}.`)} ${sc(`[${SEV_LABEL[f.severity]}]`)} ${p.bold(f.title)}`);
    out.push(`   ${p.dim(`${CAT_LABEL[f.category] ?? f.category} · ${f.file}:${f.line}${f.source === 'rule' ? ` · regla ${f.rule}` : ' · IA'}`)}`);
    if (f.evidence) out.push(`   ${p.dim('>')} ${f.evidence}`);
    if (f.explanation) out.push(`   ${f.explanation}`);
    if (f.fix) out.push(`   ${p.green('Arreglo:')} ${f.fix}`);
    if (f.suggestion) {
      out.push(`   ${p.green('Código sugerido:')}`);
      for (const l of f.suggestion.split('\n')) out.push(`   ${p.green('+')} ${l}`);
    }
  });

  if (r.hiddenCount) out.push('', p.dim(`(+${r.hiddenCount} detalles menores sin mostrar; usá --max-findings para verlos)`));

  const prompt = agentPrompt(r);
  if (prompt) {
    out.push('', p.bold('Prompt para tu agente (copiá y pegá):'), p.dim('─'.repeat(40)), prompt, p.dim('─'.repeat(40)));
    out.push(p.dim('¿Alguno es una falsa alarma? tollbar ignore <número> --reason "por qué"  (no se vuelve a marcar)'));
  }

  out.push('');
  const meta: string[] = [];
  if (r.ai) meta.push(`IA: ${r.ai}`);
  else meta.push('sin IA (solo reglas)');
  if (r.calls) meta.push(`${r.calls} llamadas`, `${Math.round(r.inputTokens / 1000)}k tokens de entrada`);
  if (r.costUsd) meta.push(`costo ~US$${r.costUsd.toFixed(3)}`);
  if (r.monthSpentUsd !== undefined) {
    meta.push(`este mes US$${r.monthSpentUsd.toFixed(2)}${r.config.budgetUsdMonth !== undefined ? ` de ${r.config.budgetUsdMonth}` : ''}`);
  }
  if (r.dropped.length) meta.push(`${r.dropped.length} descartados`);
  meta.push(`${(r.durationMs / 1000).toFixed(1)} s`);
  out.push(p.dim(meta.join(' · ')));
  for (const n of r.notes) out.push(p.yellow(n));
  for (const e of r.aiErrors) out.push(p.yellow(`Aviso: la IA falló (${e}). Lo que no revisó la IA quedó solo con reglas.`));
  return out.join('\n');
}

export function renderMarkdown(r: ReviewResult): string {
  const h = headline(r);
  const icon = r.light === 'red' ? '🔴' : r.light === 'yellow' ? '🟡' : '🟢';
  const out: string[] = [];
  out.push(`### ${icon} ${h.label}: ${h.text}`);
  out.push(`<sub>${r.range.label} · ${r.files.length} archivos, +${r.added} −${r.removed}</sub>`);
  for (const [i, f] of r.findings.entries()) {
    out.push('');
    out.push(`**${i + 1}. [${SEV_LABEL[f.severity]}] ${f.title}**  `);
    out.push(`\`${f.file}:${f.line}\` · ${CAT_LABEL[f.category] ?? f.category}${f.source === 'rule' ? ` · regla \`${f.rule}\`` : ' · IA'}`);
    if (f.evidence) out.push('', '```', f.evidence, '```');
    if (f.explanation) out.push('', f.explanation);
    if (f.fix) out.push('', `**Arreglo:** ${f.fix}`);
    if (f.suggestion) out.push('', '```', f.suggestion, '```');
  }
  if (r.hiddenCount) out.push('', `_+${r.hiddenCount} hallazgos menores sin mostrar._`);
  for (const n of [...r.notes, ...r.aiErrors.map((e) => `La IA falló: ${e}`)]) out.push('', `> ${n}`);
  const prompt = agentPrompt(r);
  if (prompt) out.push('', '<details><summary>Prompt para tu agente</summary>', '', '```', prompt, '```', '', '</details>');
  return out.join('\n');
}

export function renderJson(r: ReviewResult): string {
  return JSON.stringify(
    {
      range: r.range,
      light: r.light,
      blocked: r.blocked,
      gate: r.gate,
      files: r.files.length,
      added: r.added,
      removed: r.removed,
      findings: r.findings,
      hidden: r.hidden,
      hiddenCount: r.hiddenCount,
      dropped: r.dropped.map((d) => ({ file: d.finding.file, line: d.finding.line, title: d.finding.title, reason: d.reason })),
      ai: r.ai,
      aiErrors: r.aiErrors,
      notes: r.notes,
      calls: r.calls,
      costUsd: r.costUsd,
      monthSpentUsd: r.monthSpentUsd,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      durationMs: r.durationMs,
      agentPrompt: agentPrompt(r),
    },
    null,
    2,
  );
}
