import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sendTelegram, telegramText } from '../src/notify.ts';
import { unmangleRemotePath } from '../src/drift.ts';
import type { ReviewResult } from '../src/review.ts';

const result = {
  light: 'red',
  blocked: true,
  range: { label: 'cambios desde el último deploy (abc1234)' },
  files: [{}, {}],
  added: 10,
  removed: 2,
  notes: [],
  findings: [
    { severity: 'critical', title: 'Inyección SQL', file: 'a.php', line: 5 },
    { severity: 'minor', title: 'catch vacío', file: 'b.js', line: 9 },
  ],
} as unknown as ReviewResult;

test('telegram text', () => {
  const t = telegramText(result, 'mi-sitio');
  assert.match(t, /^🔴 BLOQUEADO · mi-sitio/);
  assert.match(t, /1\. \[CRÍTICO\] Inyección SQL\n {3}a\.php:5/);
});

test('sendTelegram posts to the bot API and reports errors', async () => {
  let got: any = null;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      got = { url: req.url, body: JSON.parse(raw) };
      res.writeHead(req.url === '/botBAD/sendMessage' ? 401 : 200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.TOLLBAR_TELEGRAM_API = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.TOLLBAR_TELEGRAM_CHAT = '123';
  try {
    process.env.TOLLBAR_TELEGRAM_TOKEN = 'TOKEN';
    assert.equal(await sendTelegram('hola'), null);
    assert.equal(got.url, '/botTOKEN/sendMessage');
    assert.deepEqual(got.body, { chat_id: '123', text: 'hola', disable_web_page_preview: true });
    process.env.TOLLBAR_TELEGRAM_TOKEN = 'BAD';
    assert.match((await sendTelegram('hola')) ?? '', /401/);
    delete process.env.TOLLBAR_TELEGRAM_TOKEN;
    assert.match((await sendTelegram('hola')) ?? '', /faltan/);
  } finally {
    server.close();
  }
});

test('unmangleRemotePath undoes Git Bash path conversion', () => {
  assert.equal(unmangleRemotePath('C:/Program Files/Git/home/admin/web'), '/home/admin/web');
  assert.equal(unmangleRemotePath('C:\\Program Files\\Git\\var\\www'), '/var/www');
  assert.equal(unmangleRemotePath('/home/admin'), '/home/admin');
});
