import type { Finding } from '../types.ts';
import { ruleFinding, type Rule } from './common.ts';
import { L, type Msg } from '../i18n.ts';

interface FilePattern {
  re: RegExp;
  severity: 'critical' | 'major' | 'minor';
  title: Msg;
  explanation: Msg;
  fix: Msg;
  onlyAdded?: boolean;
  /** Only meaningful when reviewing a change, not when auditing the whole project. */
  changeOnly?: boolean;
  /** Holds secrets or data, not code: flagged here, and its content is never sent to the AI. */
  neverSent?: boolean;
}

const PATTERNS: FilePattern[] = [
  {
    re: /(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?$/i,
    severity: 'critical',
    title: L('Se subió un archivo .env al repositorio', 'A .env file was committed'),
    explanation: L('Los .env suelen tener contraseñas y claves. Si el repo se comparte o se filtra, quedan expuestas.', '.env files usually hold passwords and keys. If the repo is shared or leaks, they\'re exposed.'),
    fix: L('Sacalo del repo (git rm --cached), agregalo al .gitignore y cambiá las claves que tenía.', 'Remove it from the repo (git rm --cached), add it to .gitignore and rotate the keys it had.'),
    onlyAdded: true,
    neverSent: true,
  },
  {
    re: /(^|\/)(id_rsa|id_ed25519|id_ecdsa)[^/]*$|\.(pem|key|p12|pfx|jks|keystore)$|(^|\/)\.htpasswd$/i,
    severity: 'critical',
    title: L('Se subió una clave privada o un archivo de credenciales', 'A private key or credentials file was committed'),
    explanation: L('Con este archivo alguien puede entrar a un servidor o hacerse pasar por vos.', 'With this file someone can log into a server or impersonate you.'),
    fix: L('Sacalo del repo, agregalo al .gitignore y generá una clave nueva.', 'Remove it from the repo, add it to .gitignore and generate a new key.'),
    onlyAdded: true,
    neverSent: true,
  },
  {
    re: /\.(sql|sql\.gz|dump|bak|backup)$/i,
    severity: 'major',
    title: L('Se subió un dump o backup', 'A database dump or backup was committed'),
    explanation: L('Los backups de base de datos suelen tener datos de usuarios, mails y contraseñas cifradas.', 'Database backups usually contain user data, emails and hashed passwords.'),
    fix: L('Guardalo fuera del repo y agregá la extensión al .gitignore.', 'Keep it outside the repo and add the extension to .gitignore.'),
    onlyAdded: true,
    neverSent: true,
  },
  {
    re: /(^|\/)wp-config\.php$/i,
    severity: 'major',
    title: L('Cambió wp-config.php', 'wp-config.php changed'),
    explanation: L('Ahí están las claves de la base de datos de WordPress. Si está en el repo, cualquiera con acceso las ve, y un error acá tira el sitio.', 'It holds the WordPress database credentials. If it\'s in the repo anyone with access sees them, and a mistake here takes the site down.'),
    fix: L('Confirmá que el cambio es intencional y que el archivo no se publica en un repo compartido.', 'Confirm the change is intentional and that the file isn\'t published in a shared repo.'),
    changeOnly: true,
  },
  {
    re: /(^|\/)\.htaccess$/i,
    severity: 'minor',
    title: L('Cambió el .htaccess', '.htaccess changed'),
    explanation: L('Un error en este archivo puede dejar el sitio caído (error 500) o abrir carpetas que deberían estar cerradas.', 'A mistake in this file can take the site down (error 500) or open folders that should stay closed.'),
    fix: L('Probá el sitio en staging antes de deployar y revisá redirecciones y permisos.', 'Test the site on staging before deploying and check redirects and permissions.'),
    changeOnly: true,
  },
  {
    re: /\.log$/i,
    severity: 'minor',
    title: L('Se subió un archivo de log', 'A log file was committed'),
    explanation: L('Los logs pueden tener datos personales, rutas del servidor o errores con información sensible.', 'Logs can contain personal data, server paths or errors with sensitive information.'),
    fix: L('Sacalo del repo y agregá *.log al .gitignore.', 'Remove it from the repo and add *.log to .gitignore.'),
    onlyAdded: true,
    neverSent: true,
  },
];

const NEVER_SENT = PATTERNS.filter((p) => p.neverSent).map((p) => p.re);

/** .env files, private keys and credentials, database dumps and logs: their content never goes to the AI. */
export function isSecretFile(path: string): boolean {
  return NEVER_SENT.some((re) => re.test(path));
}

export const sensitiveFilesRule: Rule = {
  id: 'sensitive-file',
  check(file, ctx) {
    const out: Finding[] = [];
    if (file.status === 'deleted') return out;
    for (const p of PATTERNS) {
      if (!p.re.test(file.path)) continue;
      if (p.changeOnly && ctx.audit) continue;
      if (p.onlyAdded && file.status !== 'added') continue;
      out.push(
        ruleFinding({
          rule: 'sensitive-file',
          file: file.path,
          line: file.added[0]?.n ?? 1,
          severity: p.severity,
          category: p.severity === 'minor' ? 'deploy' : 'security',
          title: p.title,
          explanation: p.explanation,
          fix: p.fix,
          evidence: file.path,
        }),
      );
      break;
    }
    return out;
  },
};
