import type { Finding } from '../types.ts';
import { ruleFinding, type Rule } from './common.ts';

interface FilePattern {
  re: RegExp;
  severity: 'critical' | 'major' | 'minor';
  title: string;
  explanation: string;
  fix: string;
  onlyAdded?: boolean;
  /** Only meaningful when reviewing a change, not when auditing the whole project. */
  changeOnly?: boolean;
}

const PATTERNS: FilePattern[] = [
  {
    re: /(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?$/i,
    severity: 'critical',
    title: 'Se subió un archivo .env al repositorio',
    explanation: 'Los .env suelen tener contraseñas y claves. Si el repo se comparte o se filtra, quedan expuestas.',
    fix: 'Sacalo del repo (git rm --cached), agregalo al .gitignore y cambiá las claves que tenía.',
    onlyAdded: true,
  },
  {
    re: /(^|\/)(id_rsa|id_ed25519|id_ecdsa)[^/]*$|\.(pem|key|p12|pfx|jks|keystore)$|(^|\/)\.htpasswd$/i,
    severity: 'critical',
    title: 'Se subió una clave privada o un archivo de credenciales',
    explanation: 'Con este archivo alguien puede entrar a un servidor o hacerse pasar por vos.',
    fix: 'Sacalo del repo, agregalo al .gitignore y generá una clave nueva.',
    onlyAdded: true,
  },
  {
    re: /\.(sql|sql\.gz|dump|bak|backup)$/i,
    severity: 'major',
    title: 'Se subió un dump o backup',
    explanation: 'Los backups de base de datos suelen tener datos de usuarios, mails y contraseñas cifradas.',
    fix: 'Guardalo fuera del repo y agregá la extensión al .gitignore.',
    onlyAdded: true,
  },
  {
    re: /(^|\/)wp-config\.php$/i,
    severity: 'major',
    title: 'Cambió wp-config.php',
    explanation: 'Ahí están las claves de la base de datos de WordPress. Si está en el repo, cualquiera con acceso las ve, y un error acá tira el sitio.',
    fix: 'Confirmá que el cambio es intencional y que el archivo no se publica en un repo compartido.',
    changeOnly: true,
  },
  {
    re: /(^|\/)\.htaccess$/i,
    severity: 'minor',
    title: 'Cambió el .htaccess',
    explanation: 'Un error en este archivo puede dejar el sitio caído (error 500) o abrir carpetas que deberían estar cerradas.',
    fix: 'Probá el sitio en staging antes de deployar y revisá redirecciones y permisos.',
    changeOnly: true,
  },
  {
    re: /\.log$/i,
    severity: 'minor',
    title: 'Se subió un archivo de log',
    explanation: 'Los logs pueden tener datos personales, rutas del servidor o errores con información sensible.',
    fix: 'Sacalo del repo y agregá *.log al .gitignore.',
    onlyAdded: true,
  },
];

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
