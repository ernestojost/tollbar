import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCodeRule } from '../src/rules/code.ts';
import type { FileDiff, Finding } from '../src/types.ts';

/** Rules that fire for these new lines of `path` (the whole new file is the lines themselves). */
async function fired(path: string, ...lines: string[]): Promise<string[]> {
  const file: FileDiff = { path, status: 'added', binary: false, hunks: [], added: lines.map((text, i) => ({ n: i + 1, text })), removedCount: 0 };
  const content = lines.join('\n');
  const found = (await makeCodeRule([]).check(file, { root: '.', readFile: () => content, checkRegistry: false })) as Finding[];
  return [...new Set(found.map((f) => f.rule!))];
}

test('a secret in a browser-public variable', async () => {
  assert.deepEqual(await fired('lib/stripe.ts', 'const k = process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY;'), ['public-env-secret']);
  assert.deepEqual(await fired('.env.local', 'VITE_SUPABASE_SERVICE_ROLE_KEY=abc'), ['public-env-secret']);
  assert.deepEqual(await fired('lib/a.ts', 'const k = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;'), []);
  assert.deepEqual(await fired('lib/a.ts', 'const k = process.env.STRIPE_SECRET_KEY;'), [], 'server-only variable');
});

test('Supabase: service_role in a "use client" file, tables without RLS', async () => {
  assert.deepEqual(await fired('app/admin/page.tsx', "'use client';", 'const s = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!);'), ['supabase-service-role-client']);
  assert.deepEqual(await fired('app/api/admin/route.ts', 'const s = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!);'), [], 'server route');
  assert.deepEqual(await fired('supabase/migrations/001_init.sql', 'create table public.notes (id uuid primary key, body text);'), ['supabase-table-without-rls']);
  assert.deepEqual(await fired('supabase/migrations/001_init.sql', 'create table public.notes (id uuid primary key);', 'alter table public.notes enable row level security;'), []);
  assert.deepEqual(await fired('db/schema.sql', 'create table notes (id int);'), [], 'not a Supabase project');
});

test('Firebase rules open to anyone', async () => {
  assert.deepEqual(await fired('firestore.rules', '    match /{document=**} {', '      allow read, write: if true;'), ['firebase-rules-open']);
  assert.deepEqual(await fired('database.rules.json', '{ "rules": { ".read": true, ".write": "auth != null" } }'), ['firebase-rules-open']);
  assert.deepEqual(await fired('firestore.rules', '      allow read, write: if request.auth != null && request.auth.uid == userId;'), []);
});

test('React dangerouslySetInnerHTML', async () => {
  assert.deepEqual(await fired('components/Post.tsx', '<div dangerouslySetInnerHTML={{ __html: post.body }} />'), ['react-dangerous-html']);
  assert.deepEqual(await fired('components/Post.tsx', '<div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(post.body) }} />'), []);
  assert.deepEqual(await fired('components/Icon.tsx', '<span dangerouslySetInnerHTML={{ __html: "&nbsp;" }} />'), []);
  assert.deepEqual(await fired('components/Seo.tsx', '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }} />'), [], 'JSON-LD');
  assert.deepEqual(await fired('components/Hero.tsx', "<p dangerouslySetInnerHTML={{ __html: fix(t('Hero:Title')) }} />"), [], "the site's own translations");
});

test('SQL built with variables in JS and Python', async () => {
  assert.deepEqual(await fired('api/users.ts', 'const r = await db.query(`SELECT * FROM users WHERE id = ${req.query.id}`);'), ['js-sql-injection']);
  assert.deepEqual(await fired('api/users.ts', 'await pool.query("DELETE FROM users WHERE id = " + id);'), ['js-sql-injection']);
  assert.deepEqual(await fired('api/users.ts', 'const r = await db.query("SELECT * FROM users WHERE id = $1", [id]);'), []);
  assert.deepEqual(await fired('api/users.ts', 'const r = await prisma.$queryRaw`SELECT * FROM users WHERE id = ${id}`;'), [], 'tagged template is parameterized');
  assert.deepEqual(await fired('app/db.py', 'cur.execute(f"SELECT * FROM users WHERE id = {user_id}")'), ['py-sql-injection']);
  assert.deepEqual(await fired('app/db.py', 'cur.execute("SELECT * FROM users WHERE id = %s" % user_id)'), ['py-sql-injection']);
  assert.deepEqual(await fired('app/db.py', 'cur.execute("SELECT * FROM users WHERE id = %s", (user_id,))'), []);
});

test('CORS, Math.random tokens and JWT secrets', async () => {
  assert.deepEqual(await fired('server.ts', "app.use(cors({ origin: '*', credentials: true }));"), ['cors-any-origin-with-credentials']);
  assert.deepEqual(await fired('server.ts', "app.use(cors({ origin: '*' }));"), [], 'no credentials');
  assert.deepEqual(await fired('auth.ts', 'const resetToken = Math.random().toString(36).slice(2);'), ['insecure-random-secret']);
  assert.deepEqual(await fired('ui.ts', 'const delay = Math.random() * 300;'), []);
  assert.deepEqual(await fired('auth.ts', "const t = jwt.sign({ id }, 'super-secret-123');"), ['jwt-secret-in-code']);
  assert.deepEqual(await fired('auth.ts', 'const t = jwt.sign({ id }, process.env.JWT_SECRET!);'), []);
});

test('Python: shell commands, pickle/yaml and debug', async () => {
  assert.deepEqual(await fired('tools/run.py', 'subprocess.run(f"convert {name} out.png", shell=True)'), ['py-shell-injection']);
  assert.deepEqual(await fired('tools/run.py', 'subprocess.run(["convert", name, "out.png"], check=True)'), []);
  assert.deepEqual(await fired('app/cache.py', 'data = pickle.loads(blob)'), ['py-unsafe-deserialize']);
  assert.deepEqual(await fired('app/conf.py', 'cfg = yaml.load(text)'), ['py-unsafe-deserialize']);
  assert.deepEqual(await fired('app/conf.py', 'cfg = yaml.load(text, Loader=yaml.SafeLoader)'), []);
  assert.deepEqual(await fired('app/main.py', 'app.run(host="0.0.0.0", debug=True)'), ['py-debug-on']);
});

test('security patterns in test files stay quiet', async () => {
  assert.deepEqual(await fired('tests/test_db.py', 'cur.execute(f"SELECT * FROM t WHERE id = {x}")'), []);
});
