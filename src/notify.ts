import type { ReviewResult } from './review.ts';

const SEV: Record<string, string> = { critical: 'CRÍTICO', major: 'IMPORTANTE', minor: 'MENOR', info: 'INFO' };

export function telegramText(r: ReviewResult, project: string): string {
  const icon = r.light === 'red' ? '🔴' : r.light === 'yellow' ? '🟡' : '🟢';
  const state = r.blocked ? 'BLOQUEADO' : r.light === 'green' ? 'OK' : 'REVISAR';
  const lines = [`${icon} ${state} · ${project}`, `${r.range.label} · ${r.files.length} archivos, +${r.added} −${r.removed}`];
  if (!r.findings.length) lines.push('', 'No encontré problemas.');
  for (const [i, f] of r.findings.slice(0, 8).entries()) {
    lines.push('', `${i + 1}. [${SEV[f.severity]}] ${f.title}`, `   ${f.file}:${f.line}`);
  }
  if (r.findings.length > 8) lines.push('', `… y ${r.findings.length - 8} más.`);
  for (const n of r.notes) lines.push('', n);
  const text = lines.join('\n');
  return text.length > 4000 ? text.slice(0, 3990) + '…' : text;
}

/** Sends a message with the bot in TOLLBAR_TELEGRAM_TOKEN to TOLLBAR_TELEGRAM_CHAT. Returns an error message or null. */
export async function sendTelegram(text: string): Promise<string | null> {
  const token = process.env.TOLLBAR_TELEGRAM_TOKEN;
  const chat = process.env.TOLLBAR_TELEGRAM_CHAT;
  if (!token || !chat) return 'faltan TOLLBAR_TELEGRAM_TOKEN y/o TOLLBAR_TELEGRAM_CHAT';
  const base = (process.env.TOLLBAR_TELEGRAM_API ?? 'https://api.telegram.org').replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return `Telegram respondió ${res.status}: ${(await res.text()).slice(0, 200)}`;
    return null;
  } catch (err) {
    return `no pude conectar con Telegram: ${(err as Error).message}`;
  }
}
