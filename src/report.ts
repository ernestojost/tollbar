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
    'not-done': t('Pedido sin hacer', 'Asked, not done'),
    unrequested: t('No pedido', 'Not asked for'),
  };
  return labels[c] ?? c;
}

/** Where a finding points: file:line, the file alone (a deleted file), or the request itself. */
export function where(f: Pick<Finding, 'file' | 'line'>): string {
  if (!f.file) return t('el pedido', 'the request');
  return f.line ? `${f.file}:${f.line}` : f.file;
}

export interface Paint {
  red(s: string): string;
  yellow(s: string): string;
  green(s: string): string;
  dim(s: string): string;
  bold(s: string): string;
  badge(light: ReviewResult['light'], s: string): string;
}

export function paint(enabled: boolean): Paint {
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

export function headline(r: ReviewResult): { label: string; text: string } {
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

export function sevColor(p: Paint, s: Severity): (x: string) => string {
  return s === 'critical' ? (x) => p.bold(p.red(x)) : s === 'major' ? p.red : s === 'minor' ? p.yellow : p.dim;
}

/** The code problems, for the agent to fix. */
export function codePrompt(findings: Finding[]): string {
  if (!findings.length) return '';
  const lines = findings.map((f, i) => `${i + 1}. ${where(f)} — ${f.title}.${f.fix ? ` ${f.fix}` : ''}`);
  return t(
    `Revisá y corregí estos problemas que encontró un review automático. Verificá cada uno antes de cambiar nada; si alguno no es real, explicá por qué y no lo toques:\n${lines.join('\n')}`,
    `Review and fix these problems found by an automated review. Check each one before changing anything; if one isn't real, explain why and leave it alone:\n${lines.join('\n')}`,
  );
}

/** What was asked and looks not done: the agent either does it or tells the person plainly. */
export function notDonePrompt(findings: Finding[], start = 0): string {
  if (!findings.length) return '';
  const lines = findings.map((f, i) => `${start + i + 1}. "${f.evidence ?? f.title}": ${f.explanation || f.title}`);
  return t(
    `Esto parece pedido y no hecho:\n${lines.join('\n')}\nPara cada uno: si está hecho, decí dónde. Si no, hacelo ahora o decile claramente al usuario que no está hecho y por qué. No hagas nada que el usuario no pidió.`,
    `This looks asked for and not done:\n${lines.join('\n')}\nFor each one: if it is done, say where. If it is not, either do it now or tell the user plainly that it is not done and why. Do not do anything the user did not ask for.`,
  );
}

/**
 * A single prompt the person can paste into their coding agent: the code problems and what looks not
 * done. Changes nobody asked for are left out: whether to undo them is the person's call, not the agent's.
 */
export function agentPrompt(r: ReviewResult): string {
  const code = r.findings.filter((f) => f.category !== 'not-done' && f.category !== 'unrequested');
  const notDone = r.findings.filter((f) => f.category === 'not-done');
  return [codePrompt(code), notDonePrompt(notDone, code.length)].filter(Boolean).join('\n\n');
}

/**
 * For the person, not the agent (the Stop hook's systemMessage): what changed without anyone asking,
 * and what looks not done when it doesn't block. Numbers are the ones "tollbar ignore" takes.
 */
export function requestNotice(findings: Finding[], number: (f: Finding) => number): string {
  const unrequested = findings.filter((f) => f.category === 'unrequested');
  const notDone = findings.filter((f) => f.category === 'not-done');
  const out: string[] = [];
  const item = (f: Finding) => [`  ${number(f)}. ${f.file ? `${where(f)}  ` : `"${f.evidence ?? ''}"  `}${f.title}`, ...(f.explanation ? [`     ${f.explanation}`] : [])];
  if (unrequested.length) {
    const n = unrequested.length;
    out.push(t(`tollbar: el agente cambió ${n === 1 ? '1 cosa que no pediste' : `${n} cosas que no pediste`}.`, `tollbar: the agent changed ${n === 1 ? '1 thing' : `${n} things`} you didn't ask for.`));
    for (const f of unrequested.slice(0, 3)) out.push(...item(f));
    if (n > 3) out.push(t(`  (+${n - 3} más: tollbar review --uncommitted)`, `  (+${n - 3} more: tollbar review --uncommitted)`));
  }
  if (notDone.length) {
    out.push(t('tollbar: esto parece pedido y no hecho.', 'tollbar: this looks asked for and not done.'));
    for (const f of notDone.slice(0, 3)) out.push(...item(f));
  }
  if (!out.length) return '';
  const first = number([...unrequested, ...notDone][0]);
  out.push(
    unrequested.length
      ? t(`¿Lo querés deshecho? Decíselo al agente. ¿Está bien así? tollbar ignore ${first}`, `Want it undone? Tell the agent. Fine as it is? tollbar ignore ${first}`)
      : t(`¿Es una falsa alarma? tollbar ignore ${first}`, `A false alarm? tollbar ignore ${first}`),
  );
  return out.join('\n');
}

/** The --dry-run report: what would leave the machine and where. Nothing did. */
export function dryRunLines(r: ReviewResult): string[] {
  const d = r.dryRun;
  if (!d) return [];
  const out = [t('SIMULACRO: no se mandó nada a la IA ni a npm.', 'DRY RUN: nothing was sent to the AI or to npm.')];
  if (!d.destination) {
    out.push(t('  Sin IA configurada: con esta configuración el código no sale de tu máquina.', '  No AI configured: with these settings the code never leaves your machine.'));
  } else if (!d.parts && !d.request) {
    out.push(t(`  Iría a: ${d.destination}. Esta vez no habría nada para mandar.`, `  Would go to: ${d.destination}. There would be nothing to send this time.`));
    if (d.cached.length) out.push(t(`  Ya revisados así: ${d.cached.join(', ')}`, `  Already reviewed as they are: ${d.cached.join(', ')}`));
  } else {
    const model = d.model ? ` (${d.provider}, ${d.model})` : ` (${d.provider})`;
    const cost =
      d.costUsd !== undefined
        ? ` · ~US$${d.costUsd.toFixed(3)}`
        : d.provider === 'claude-cli'
          ? t(' · lo paga la cuenta de Claude Code (suscripción o API key)', ' · paid by the Claude Code account (subscription or API key)')
          : t(' · costo: precio del modelo desconocido', ' · cost: unknown model price');
    out.push(t(`  Iría a: ${d.destination}${model}`, `  Would go to: ${d.destination}${model}`));
    out.push(
      t(
        `  ${d.files.length} ${d.files.length === 1 ? 'archivo' : 'archivos'} en ${d.parts} ${d.parts === 1 ? 'parte' : 'partes'} · ~${Math.round(d.inputTokens / 1000)}k tokens de entrada${cost}`,
        `  ${d.files.length} ${d.files.length === 1 ? 'file' : 'files'} in ${d.parts} ${d.parts === 1 ? 'part' : 'parts'} · ~${Math.round(d.inputTokens / 1000)}k input tokens${cost}`,
      ),
    );
    if (d.files.length) out.push(t(`  Archivos: ${d.files.join(', ')}`, `  Files: ${d.files.join(', ')}`));
    if (d.left.length) out.push(t(`  Quedan afuera (muy grandes): ${d.left.join(', ')}`, `  Left out (too large): ${d.left.join(', ')}`));
    if (d.secretFiles.length) out.push(t(`  Nunca se mandan (secretos o datos; solo los ven las reglas): ${d.secretFiles.join(', ')}`, `  Never sent (secrets or data; only the rules see them): ${d.secretFiles.join(', ')}`));
    if (d.cached.length) out.push(t(`  Ya revisados así, no se vuelven a mandar: ${d.cached.join(', ')}`, `  Already reviewed as they are, not sent again: ${d.cached.join(', ')}`));
    if (d.extras.length) out.push(t(`  También va: ${d.extras.join(', ')}`, `  Also sent: ${d.extras.join(', ')}`));
    if (d.definitions) {
      const n = d.definitions.count;
      const from = d.definitions.files.slice(0, 5).join(', ') + (d.definitions.files.length > 5 ? '…' : '');
      out.push(
        t(
          `  También va: el código de ${n} ${n === 1 ? 'función' : 'funciones'} que el cambio llama, de: ${from}`,
          `  Also sent: the code of ${n} ${n === 1 ? 'function' : 'functions'} the change calls, from: ${from}`,
        ),
      );
    }
    if (d.request) {
      const m = d.request.messages;
      const chars = d.request.chars >= 1000 ? `~${(d.request.chars / 1000).toFixed(1)}k` : `~${d.request.chars}`;
      out.push(
        t(
          `  También va: lo pedido (${m} ${m === 1 ? 'mensaje' : 'mensajes'}, ${chars} caracteres) y un resumen del cambio, en una llamada aparte`,
          `  Also sent: what was asked (${m} ${m === 1 ? 'message' : 'messages'}, ${chars} characters) and a summary of the change, in one extra call`,
        ),
      );
    }
    out.push(
      d.redacted
        ? t(`  Secretos ocultos antes de mandar: ${d.redacted}`, `  Secrets masked before sending: ${d.redacted}`)
        : t('  Secretos ocultos antes de mandar: ninguno encontrado', '  Secrets masked before sending: none found'),
    );
    out.push(t('  Si encuentra algo, una segunda llamada verifica cada hallazgo (con un poco de código alrededor).', '  If it finds something, a second call checks each finding (with some code around it).'));
  }
  out.push(
    d.npmLookups
      ? t('  npm: los imports que no están en package.json se buscarían en registry.npmjs.org (solo el nombre del paquete).', "  npm: imports missing from package.json would be looked up on registry.npmjs.org (the package name only).")
      : t('  npm: no se consulta (check_registry: false).', '  npm: never queried (check_registry: false).'),
  );
  out.push(t('  El texto exacto: tollbar review --dry-run --dump <archivo>', '  The exact text: tollbar review --dry-run --dump <file>'));
  return out;
}

export function renderText(r: ReviewResult, color: boolean): string {
  const p = paint(color);
  const out: string[] = [];
  const h = headline(r);
  out.push(p.dim(`tollbar · ${r.range.label} · ${r.files.length} ${r.files.length === 1 ? t('archivo', 'file') : t('archivos', 'files')}, +${r.added} −${r.removed}`));
  out.push('');
  if (r.dryRun) out.push(...dryRunLines(r).map((l, i) => (i === 0 ? p.bold(l) : l)), '');
  out.push(`${p.badge(shownLight(r), h.label)} ${p.bold(h.text)}`);

  r.findings.forEach((f: Finding, i: number) => {
    out.push('');
    const sc = sevColor(p, f.severity);
    out.push(`${p.bold(`${i + 1}.`)} ${sc(`[${sevLabel(f.severity)}]`)} ${p.bold(f.title)}`);
    out.push(`   ${p.dim(`${catLabel(f.category)} · ${where(f)}${f.source === 'rule' ? ` · ${t('regla', 'rule')} ${f.rule}` : ` · ${t('IA', 'AI')}`}`)}`);
    if (f.evidence) out.push(`   ${p.dim('>')} ${f.category === 'not-done' ? `"${f.evidence}"` : f.evidence}`);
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
  if (r.request?.status === 'checked') {
    const m = r.request.messages;
    meta.push(t(`pedido: ${m} ${m === 1 ? 'mensaje comparado' : 'mensajes comparados'}`, `request: ${m} ${m === 1 ? 'message' : 'messages'} compared`));
  }
  if (r.cachedFiles?.length) {
    const n = r.cachedFiles.length;
    const of = r.aiFiles.length;
    meta.push(t(`${n} de ${of} ya ${n === 1 ? 'revisado' : 'revisados'}`, `${n} of ${of} ${of === 1 ? 'file' : 'files'} already reviewed`));
  }
  if (r.calls) meta.push(t(`${r.calls} ${r.calls === 1 ? 'llamada' : 'llamadas'}`, `${r.calls} ${r.calls === 1 ? 'call' : 'calls'}`), t(`${Math.round(r.inputTokens / 1000)}k tokens de entrada`, `${Math.round(r.inputTokens / 1000)}k input tokens`));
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
    out.push(`\`${where(f)}\` · ${catLabel(f.category)}${f.source === 'rule' ? ` · ${t('regla', 'rule')} \`${f.rule}\`` : ` · ${t('IA', 'AI')}`}`);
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
      dropped: r.dropped.map((d) => ({ file: d.finding.file, line: d.finding.line, title: d.finding.title, reason: d.reason, ...(d.stage ? { stage: d.stage } : {}) })),
      ai: r.ai,
      aiModels: r.aiModels,
      aiErrors: r.aiErrors,
      notes: r.notes,
      calls: r.calls,
      costUsd: r.costUsd,
      monthSpentUsd: r.monthSpentUsd,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      stages: r.stages,
      durationMs: r.durationMs,
      agentPrompt: agentPrompt(r),
      ...(r.request ? { request: r.request } : {}),
      ...(r.dryRun ? { dryRun: r.dryRun } : {}),
    },
    null,
    2,
  );
}
