// SARIF 2.1.0 output, the format GitHub code scanning (and other tools) read.
// GitHub's requirements: https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/sarif-support-for-code-scanning
import type { ReviewResult } from './review.ts';
import type { Finding, Severity } from './types.ts';
import { catLabel } from './report.ts';
import { t } from './i18n.ts';

const INFO_URI = 'https://github.com/ernestojost/tollbar';
const CATALOG_URI = 'https://ernestojost.github.io/tollbar/guide.html#rule-catalog';

const LEVEL: Record<Severity, 'error' | 'warning' | 'note'> = { critical: 'error', major: 'error', minor: 'warning', info: 'note' };
const LEVEL_RANK = { note: 0, warning: 1, error: 2 };
// GitHub: over 9.0 is critical, 7.0-8.9 high, 4.0-6.9 medium, 0.1-3.9 low.
const SECURITY_SEVERITY: Record<Severity, number> = { critical: 9.5, major: 8.0, minor: 5.0, info: 2.0 };

/** Rule findings keep their rule id; AI findings are grouped by category so an alert keeps its id when the AI words it differently next time. */
export function sarifRuleId(f: Finding): string {
  return f.source === 'rule' ? (f.rule ?? 'rule') : `ai/${f.category}`;
}

/** Brackets followed by "(" would read as a SARIF embedded link. */
function plain(text: string): string {
  return /\]\(/.test(text) ? text.replace(/[[\]]/g, (c) => `\\${c}`) : text;
}

function uri(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

interface SarifRule {
  id: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  help: { text: string; markdown: string };
  defaultConfiguration: { level: 'error' | 'warning' | 'note' };
  properties: { tags: string[]; 'security-severity'?: string };
}

function ruleFor(id: string, f: Finding): SarifRule {
  const ai = f.source === 'ai';
  const short = ai ? t(`Revisión con IA: ${catLabel(f.category)}`, `AI review: ${catLabel(f.category)}`) : f.title;
  const full = ai
    ? t(
        `Problemas de ${catLabel(f.category).toLowerCase()} que encontró la revisión con IA de tollbar. Cada alerta explica el problema y cómo arreglarlo.`,
        `${catLabel(f.category)} problems found by tollbar's AI review. Each alert explains the problem and how to fix it.`,
      )
    : t(`Regla de tollbar "${id}": ${f.title}. Cada alerta explica el problema y cómo arreglarlo.`, `tollbar rule "${id}": ${f.title}. Each alert explains the problem and how to fix it.`);
  // The category doubles as a tag, so security findings carry the "security" tag GitHub looks for.
  const tags = ['tollbar', ai ? 'ai' : 'rule', f.category];
  return {
    id,
    shortDescription: { text: plain(short) },
    fullDescription: { text: plain(full) },
    help: {
      text: plain(full),
      markdown: ai ? full : `${full}\n\n${t('Todas las reglas', 'All the rules')}: ${CATALOG_URI}`,
    },
    defaultConfiguration: { level: LEVEL[f.severity] },
    properties: { tags },
  };
}

function message(f: Finding): string {
  const parts = [f.title, f.explanation];
  if (f.fix) parts.push(`${t('Arreglo', 'Fix')}: ${f.fix}`);
  return plain(parts.filter(Boolean).join('\n\n'));
}

export function renderSarif(r: ReviewResult, version: string): string {
  // "Asked for and not done" has no file or line, and code scanning needs a location: it goes in the
  // run's notifications instead of inventing one.
  const all = [...r.findings, ...r.hidden];
  const findings = all.filter((f) => f.category !== 'not-done');
  const notDone = all.filter((f) => f.category === 'not-done');
  const rules: SarifRule[] = [];
  const index = new Map<string, number>();
  const worst = new Map<string, Severity>();

  const results = findings.map((f) => {
    const id = sarifRuleId(f);
    let i = index.get(id);
    if (i === undefined) {
      i = rules.push(ruleFor(id, f)) - 1;
      index.set(id, i);
    }
    const rule = rules[i];
    if (LEVEL_RANK[LEVEL[f.severity]] > LEVEL_RANK[rule.defaultConfiguration.level]) rule.defaultConfiguration.level = LEVEL[f.severity];
    if (f.category === 'security') {
      const prev = worst.get(id);
      if (!prev || SECURITY_SEVERITY[f.severity] > SECURITY_SEVERITY[prev]) worst.set(id, f.severity);
      rule.properties['security-severity'] = SECURITY_SEVERITY[worst.get(id)!].toFixed(1);
    }
    return {
      ruleId: id,
      ruleIndex: i,
      level: LEVEL[f.severity],
      message: { text: message(f) },
      locations: [{ physicalLocation: { artifactLocation: { uri: uri(f.file) }, region: { startLine: Math.max(1, f.line || 1) } } }],
      fingerprints: { 'tollbar/v1': f.id },
      properties: {
        severity: f.severity,
        category: f.category,
        source: f.source,
        ...(f.evidence ? { evidence: f.evidence } : {}),
        ...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
      },
    };
  });

  const notifications = [
    ...notDone.map((f) => ({ level: 'warning', message: { text: plain(`${f.title} ("${f.evidence ?? ''}"). ${f.explanation}`.trim()) } })),
    ...r.aiErrors.map((text) => ({ level: 'warning', message: { text: plain(text) } })),
    ...r.notes.map((text) => ({ level: 'note', message: { text: plain(text) } })),
  ];

  return JSON.stringify(
    {
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'tollbar', version, semanticVersion: version, informationUri: INFO_URI, rules } },
          invocations: [{ executionSuccessful: true, ...(notifications.length ? { toolExecutionNotifications: notifications } : {}) }],
          results,
          properties: { reviewed: r.range.label, ai: r.ai, blocked: r.blocked },
        },
      ],
    },
    null,
    2,
  );
}
