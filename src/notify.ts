import type { ReviewResult } from './review.ts';
import { t } from './i18n.ts';
import { sevLabel, shownLight } from './report.ts';


export function telegramText(r: ReviewResult, project: string): string {
  const light = shownLight(r);
  const icon = light === 'red' ? '🔴' : light === 'yellow' ? '🟡' : '🟢';
  const state = r.blocked ? t('BLOQUEADO', 'BLOCKED') : r.light === 'green' ? (light === 'green' ? 'OK' : t('SIN IA', 'NO AI')) : t('REVISAR', 'REVIEW');
  const lines = [`${icon} ${state} · ${project}`, `${r.range.label} · ${r.files.length} ${t('archivos', 'files')}, +${r.added} −${r.removed}`];
  if (!r.findings.length) lines.push('', t('No encontré problemas.', 'No problems found.'));
  for (const [i, f] of r.findings.slice(0, 8).entries()) {
    lines.push('', `${i + 1}. [${sevLabel(f.severity)}] ${f.title}`, `   ${f.file}:${f.line}`);
  }
  if (r.findings.length > 8) lines.push('', t(`… y ${r.findings.length - 8} más.`, `… and ${r.findings.length - 8} more.`));
  for (const n of r.notes) lines.push('', n);
  const text = lines.join('\n');
  return text.length > 4000 ? text.slice(0, 3990) + '…' : text;
}

/** Sends a message with the bot in TOLLBAR_TELEGRAM_TOKEN to TOLLBAR_TELEGRAM_CHAT. Returns an error message or null. */
export async function sendTelegram(text: string): Promise<string | null> {
  const token = process.env.TOLLBAR_TELEGRAM_TOKEN;
  const chat = process.env.TOLLBAR_TELEGRAM_CHAT;
  if (!token || !chat) return t('faltan TOLLBAR_TELEGRAM_TOKEN y/o TOLLBAR_TELEGRAM_CHAT', 'TOLLBAR_TELEGRAM_TOKEN and/or TOLLBAR_TELEGRAM_CHAT are missing');
  const base = (process.env.TOLLBAR_TELEGRAM_API ?? 'https://api.telegram.org').replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return t(`Telegram respondió ${res.status}: `, `Telegram answered ${res.status}: `) + (await res.text()).slice(0, 200);
    return null;
  } catch (err) {
    return t(`no pude conectar con Telegram: ${(err as Error).message}`, `couldn't connect to Telegram: ${(err as Error).message}`);
  }
}
