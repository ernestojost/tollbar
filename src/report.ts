import type { ReviewResult } from './review.ts';
import type { Finding, Severity } from './types.ts';
import { t } from './i18n.ts';

export function sevLabel(s: Severity): string {
  return { critical: t('CRÍTICO', 'CRITICAL'), major: t('IMPORTANTE', 'MAJOR'), minor: t('MENOR', 'MINOR'), info: 'INFO' }[s];
}
export function catLabel(c: string): string {
  const labels: Record<string, string> = {
    security: t('Seguridad', 'Security'),
    bug: 'Bug',
    data: t('Datos', 'Data'),
    performance: t('Rendimiento', 'Performance'),
    maintainability: t('Mantenimiento', 'Maintainability'),
    deploy: 'Deploy',
    'ai-slop': t('Error típico de IA', 'Typical AI mistake'),
  };
  return labels[c] ?? c;
}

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

/** What the AI did, in a few words, when it matters for trusting the verdict (undefined when it ran fully). */
export function coverageNote(r: ReviewResult): string | undefined {
  switch (r.aiStatus) {
    case 'failed':
      return t('La IA no respondió: solo corrieron las reglas, la lógica no se revisó.', "The AI didn't answer: only the rules ran, the logic wasn't reviewed.");
    case 'budget':
      return t('Tope mensual alcanzado: solo corrieron las reglas, la lógica no se revisó.', 'Monthly cap reached: only the rules ran, the logic wasn\'t reviewed.');
    case 'partial':
      return t('Parte del cambio no la revisó la IA (ver abajo).', "Part of the change wasn't reviewed by the AI (see below).");
    case 'off':
      return r.config.ai.provider === 'none' || !r.ai ? t('Solo reglas: la lógica no se revisó.', "Rules only: the logic wasn't reviewed.") : undefined;
    default:
      return undefined;
  }
}

/** The light to show: a green verdict without the AI it was supposed to have reads as yellow. */
export function shownLight(r: ReviewResult): ReviewResult['light'] {
  return r.light === 'green' && (r.aiStatus === 'failed' || r.aiStatus === 'budget') ? 'yellow' : r.light;
}

function headline(r: ReviewResult): { label: string; text: string } {
  const n = r.findings.length + r.hiddenCount;
  if (r.light === 'green') {
    const base = n ? t('Nada grave.', 'Nothing serious.') : t('No encontré problemas.', 'No problems found.');
    if (r.aiStatus === 'failed' || r.aiStatus === 'budget') return { label: t('SIN IA', 'NO AI'), text: `${base} ${coverageNote(r)}` };
    const note = coverageNote(r);
    return { label: 'OK', text: note ? `${base} ${note}` : base };
  }
  const graves = r.findings.filter((f) => f.severity === 'critical' || f.severity === 'major').length;
  if (r.light === 'red') {
    const label = r.blocked ? t('BLOQUEA', 'BLOCKED') : t('REVISAR', 'REVIEW');
    return {
      label,
      text: t(
        `${graves} ${graves === 1 ? 'problema importante' : 'problemas importantes'}${r.blocked ? ': no deployes así.' : '.'}`,
        `${graves} serious ${graves === 1 ? 'problem' : 'problems'}${r.blocked ? ': don\'t ship this.' : '.'}`,
      ),
    };
  }
  return { label: t('REVISAR', 'REVIEW'), text: t(`${n} ${n === 1 ? 'detalle menor' : 'detalles menores'}.`, `${n} minor ${n === 1 ? 'issue' : 'issues'}.`) };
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
  return t(
    `Revisá y corregí estos problemas que encontró un review automático. Verificá cada uno antes de cambiar nada; si alguno no es real, explicá por qué y no lo toques:\n${lines.join('\n')}`,
    `Review and fix these problems found by an automated review. Check each one before changing anything; if one isn't real, explain why and leave it alone:\n${lines.join('\n')}`,
  );
}

export function renderText(r: ReviewResult, color: boolean): string {
  const p = paint(color);
  const out: string[] = [];
  const h = headline(r);
  out.push(p.dim(`tollbar · ${r.range.label} · ${r.files.length} ${r.files.length === 1 ? t('archivo', 'file') : t('archivos', 'files')}, +${r.added} −${r.removed}`));
  out.push('');
  out.push(`${p.badge(shownLight(r), h.label)} ${p.bold(h.text)}`);

  r.findings.forEach((f: Finding, i: number) => {
    out.push('');
    const sc = sevColor(p, f.severity);
    out.push(`${p.bold(`${i + 1}.`)} ${sc(`[${sevLabel(f.severity)}]`)} ${p.bold(f.title)}`);
    out.push(`   ${p.dim(`${catLabel(f.category)} · ${f.file}:${f.line}${f.source === 'rule' ? ` · ${t('regla', 'rule')} ${f.rule}` : ` · ${t('IA', 'AI')}`}`)}`);
    if (f.evidence) out.push(`   ${p.dim('>')} ${f.evidence}`);
    if (f.explanation) out.push(`   ${f.explanation}`);
    if (f.fix) out.push(`   ${p.green(t('Arreglo:', 'Fix:'))} ${f.fix}`);
    if (f.suggestion) {
      out.push(`   ${p.green(t('Código sugerido:', 'Suggested code:'))}`);
      for (const l of f.suggestion.split('\n')) out.push(`   ${p.green('+')} ${l}`);
    }
  });

  if (r.hiddenCount) out.push('', p.dim(t(`(+${r.hiddenCount} detalles menores sin mostrar; usá --max-findings para verlos)`, `(+${r.hiddenCount} minor issues not shown; use --max-findings to see them)`)));

  const prompt = agentPrompt(r);
  if (prompt) {
    out.push('', p.bold(t('Prompt para tu agente (copiá y pegá):', 'Prompt for your agent (copy and paste):')), p.dim('─'.repeat(40)), prompt, p.dim('─'.repeat(40)));
    if (!process.env.GITHUB_ACTIONS) out.push(p.dim(t('¿Alguno es una falsa alarma? tollbar ignore <número> --reason "por qué"  (no se vuelve a marcar)', 'A false alarm? tollbar ignore <number> --reason "why"  (it won\'t be flagged again)')));
  }

  out.push('');
  const meta: string[] = [];
  if (r.ai) meta.push(`${t('IA', 'AI')}: ${r.ai}`);
  else meta.push(t('sin IA (solo reglas)', 'no AI (rules only)'));
  if (r.calls) meta.push(t(`${r.calls} llamadas`, `${r.calls} calls`), t(`${Math.round(r.inputTokens / 1000)}k tokens de entrada`, `${Math.round(r.inputTokens / 1000)}k input tokens`));
  if (r.costUsd) meta.push(t(`costo ~US$${r.costUsd.toFixed(3)}`, `cost ~US$${r.costUsd.toFixed(3)}`));
  if (r.monthSpentUsd !== undefined) {
    meta.push(t(`este mes US$${r.monthSpentUsd.toFixed(2)}${r.config.budgetUsdMonth !== undefined ? ` de ${r.config.budgetUsdMonth}` : ''}`, `this month US$${r.monthSpentUsd.toFixed(2)}${r.config.budgetUsdMonth !== undefined ? ` of ${r.config.budgetUsdMonth}` : ''}`));
  }
  if (r.dropped.length) meta.push(t(`${r.dropped.length} descartados`, `${r.dropped.length} dropped`));
  meta.push(`${(r.durationMs / 1000).toFixed(1)} s`);
  out.push(p.dim(meta.join(' · ')));
  for (const n of r.notes) out.push(p.yellow(n));
  for (const raw of r.aiErrors) {
    const e = raw.trim().replace(/\.$/, '');
    out.push(p.yellow(t(`Aviso: la IA falló (${e}). Lo que no revisó la IA quedó solo con reglas.`, `Warning: the AI failed (${e}). What it didn't review was checked with rules only.`)));
  }
  return out.join('\n');
}

export function renderMarkdown(r: ReviewResult): string {
  const h = headline(r);
  const light = shownLight(r);
  const icon = light === 'red' ? '🔴' : light === 'yellow' ? '🟡' : '🟢';
  const out: string[] = [];
  out.push(`### ${icon} ${h.label}: ${h.text}`);
  out.push(`<sub>${r.range.label} · ${r.files.length} ${r.files.length === 1 ? t('archivo', 'file') : t('archivos', 'files')}, +${r.added} −${r.removed}</sub>`);
  for (const [i, f] of r.findings.entries()) {
    out.push('');
    out.push(`**${i + 1}. [${sevLabel(f.severity)}] ${f.title}**  `);
    out.push(`\`${f.file}:${f.line}\` · ${catLabel(f.category)}${f.source === 'rule' ? ` · ${t('regla', 'rule')} \`${f.rule}\`` : ` · ${t('IA', 'AI')}`}`);
    if (f.evidence) out.push('', '```', f.evidence, '```');
    if (f.explanation) out.push('', f.explanation);
    if (f.fix) out.push('', `**${t('Arreglo', 'Fix')}:** ${f.fix}`);
    if (f.suggestion) out.push('', '```', f.suggestion, '```');
  }
  if (r.hiddenCount) out.push('', t(`_+${r.hiddenCount} hallazgos menores sin mostrar._`, `_+${r.hiddenCount} minor findings not shown._`));
  for (const n of [...r.notes, ...r.aiErrors.map((e) => t(`La IA falló: ${e}`, `The AI failed: ${e}`))]) out.push('', `> ${n}`);
  const prompt = agentPrompt(r);
  if (prompt) out.push('', `<details><summary>${t('Prompt para tu agente', 'Prompt for your agent')}</summary>`, '', '```', prompt, '```', '', '</details>');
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
