import type { Category, FileDiff, Finding, Severity } from '../types.ts';
import { clip, ext, isTestFile, JS_EXT, PHP_EXT, ruleFinding, type Rule, type RuleContext } from './common.ts';

interface LineRule {
  id: string;
  exts?: Set<string>;
  skipTests?: boolean;
  re: RegExp;
  /** Extra condition on the line. */
  unless?: RegExp;
  /** Extra condition on the whole new file. */
  fileUnless?: RegExp;
  fileIf?: RegExp;
  severity: Severity;
  category: Category;
  title: string;
  explanation: string;
  fix: string;
}

const PY_EXT = new Set(['py']);

const LINE_RULES: LineRule[] = [
  // ---- código cortado o a medio hacer (típico de IA) ----
  {
    id: 'ai-truncated',
    re: /(\/\/|#|\/\*|<!--|\{\/\*)\s*(\.{3}|…)\s*(rest|existing|remaining|resto|el resto|c[oó]digo (existente|anterior)|same as|unchanged|sin cambios|igual que|other|más|mas)\b/i,
    severity: 'major',
    category: 'ai-slop',
    title: 'Parece código cortado por la IA',
    explanation:
      'Este comentario ("... resto del código") es típico de cuando una IA resume en vez de escribir el archivo completo. Lo que había ahí probablemente se borró.',
    fix: 'Compará con la versión anterior del archivo y recuperá lo que falta, o pedile al agente que escriba el archivo completo.',
  },
  {
    id: 'ai-not-implemented',
    re: /throw new Error\(\s*['"`](not implemented|todo|implement)|raise NotImplementedError|\bthrow new \\?Exception\(\s*['"](not implemented|todo)/i,
    skipTests: true,
    severity: 'major',
    category: 'ai-slop',
    title: 'Quedó una función sin implementar',
    explanation: 'Cuando el programa llegue a esta línea va a fallar a propósito: la función nunca se terminó.',
    fix: 'Implementala o sacá el camino que la llama.',
  },
  {
    id: 'ai-placeholder',
    re: /(\/\/|#|\/\*|<!--)\s*(todo|fixme|xxx)?:?\s*(implement(ar)?( this| esto| later| después| despues)?|completar|replace with (real|actual)|reemplazar (con|por) (el |la )?(real|verdader)|placeholder|mock data|datos (de prueba|falsos|inventados)|hardcoded for now|por ahora hardcode)/i,
    skipTests: true,
    severity: 'minor',
    category: 'ai-slop',
    title: 'Quedó un placeholder ("implementar después")',
    explanation: 'Hay una parte marcada como provisoria. Si llega así a producción, puede mostrar datos falsos o no hacer nada.',
    fix: 'Terminá esa parte o dejala anotada como pendiente fuera del código que se deploya.',
  },
  {
    id: 'lorem-ipsum',
    re: /lorem ipsum/i,
    skipTests: true,
    severity: 'minor',
    category: 'ai-slop',
    title: 'Quedó texto de relleno (lorem ipsum)',
    explanation: 'El texto de ejemplo va a verse en el sitio si se deploya así.',
    fix: 'Reemplazalo por el texto real.',
  },
  {
    id: 'empty-catch',
    re: /catch\s*(\([^)]*\))?\s*\{\s*\}/,
    severity: 'minor',
    category: 'bug',
    title: 'Se tragan los errores sin avisar',
    explanation: 'Si algo falla acá, nadie se va a enterar: el error se ignora en silencio y el problema aparece después, más difícil de encontrar.',
    fix: 'Registrá el error (console.error / error_log) o mostrá un mensaje; si de verdad se puede ignorar, dejá un comentario explicando por qué.',
  },
  {
    id: 'empty-except',
    exts: PY_EXT,
    re: /^\s*except(\s+[\w.,() ]+)?\s*:\s*pass\s*$/,
    severity: 'minor',
    category: 'bug',
    title: 'Se tragan los errores sin avisar',
    explanation: 'Si algo falla acá, nadie se va a enterar: el error se ignora en silencio.',
    fix: 'Registrá el error con logging o manejalo; no uses un except vacío.',
  },

  // ---- debug que no debería llegar a producción ----
  {
    id: 'debug-wp',
    re: /define\(\s*['"]WP_DEBUG(_DISPLAY)?['"]\s*,\s*true/i,
    severity: 'major',
    category: 'deploy',
    title: 'WP_DEBUG quedó activado',
    explanation: 'Con el modo debug prendido, WordPress muestra errores con rutas del servidor a cualquier visitante.',
    fix: "Ponelo en false en producción (o usá WP_DEBUG_LOG sin WP_DEBUG_DISPLAY).",
  },
  {
    id: 'debug-php',
    re: /ini_set\(\s*['"]display_errors['"]\s*,\s*['"]?(1|on|true)['"]?\s*\)|APP_DEBUG\s*=\s*true/i,
    severity: 'major',
    category: 'deploy',
    title: 'Se muestran los errores en pantalla',
    explanation: 'Los visitantes van a ver mensajes de error con información interna del servidor.',
    fix: 'Desactivá display_errors / APP_DEBUG en producción y mandá los errores a un log.',
  },
  {
    id: 'debug-js',
    exts: JS_EXT,
    re: /(^|[\s;{(])debugger\s*(;|$)/,
    unless: /\/\/.*debugger|['"`][^'"`]*debugger[^'"`]*['"`]/,
    severity: 'major',
    category: 'deploy',
    title: 'Quedó un "debugger" en el código',
    explanation: 'Frena la ejecución en el navegador de quien tenga las herramientas de desarrollo abiertas.',
    fix: 'Borrá la línea.',
  },
  {
    id: 'debug-print',
    exts: PHP_EXT,
    skipTests: true,
    re: /^\s*(var_dump|print_r|var_export|dd|dump)\s*\(/,
    severity: 'minor',
    category: 'deploy',
    title: 'Quedó un var_dump / print_r de prueba',
    explanation: 'Imprime datos internos en la página, a la vista de los visitantes.',
    fix: 'Borralo o usá error_log() si necesitás registrarlo.',
  },

  // ---- PHP / WordPress ----
  {
    id: 'wp-sql-injection',
    exts: PHP_EXT,
    re: /\$wpdb->(query|get_results|get_row|get_var|get_col)\s*\(\s*(["'][^"']*\$\w|[^)]*["']\s*\.\s*\$\w)/,
    unless: /->prepare\s*\(/,
    severity: 'critical',
    category: 'security',
    title: 'Consulta SQL armada con variables (inyección SQL)',
    explanation:
      'La consulta mete una variable directo en el SQL. Si esa variable viene del usuario, alguien puede leer o borrar la base de datos entera.',
    fix: 'Usá $wpdb->prepare() con %s / %d en lugar de concatenar la variable.',
  },
  {
    id: 'php-sql-injection',
    exts: PHP_EXT,
    re: /(mysqli_query|->query|mysql_query|pg_query)\s*\([^;]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: 'Consulta SQL con datos del usuario (inyección SQL)',
    explanation: 'Lo que manda el visitante va directo a la base de datos. Con eso pueden leer, cambiar o borrar todo.',
    fix: 'Usá consultas preparadas (prepare + bind) y nunca metas $_GET/$_POST en el SQL.',
  },
  {
    id: 'php-xss',
    exts: PHP_EXT,
    re: /(echo|print|<\?=)\s*[^;]*(\$_(GET|POST|REQUEST|COOKIE)\b|\$_SERVER\s*\[\s*['"](PHP_SELF|REQUEST_URI|QUERY_STRING|HTTP_REFERER|HTTP_USER_AGENT)['"])/,
    unless: /(esc_html|esc_attr|esc_url|htmlspecialchars|htmlentities|intval|absint|sanitize_\w+|wp_kses)\s*\(/,
    severity: 'critical',
    category: 'security',
    title: 'Se muestra en la página algo que mandó el usuario, sin limpiar (XSS)',
    explanation: 'Alguien puede armar un link que ejecute código en el navegador de otro visitante y robarle la sesión.',
    fix: 'Escapalo antes de mostrarlo: esc_html() / esc_attr() en WordPress, htmlspecialchars() en PHP plano.',
  },
  {
    id: 'php-code-exec',
    exts: PHP_EXT,
    re: /\b(eval|assert|create_function)\s*\(\s*\$|\b(shell_exec|system|passthru|exec|popen|proc_open)\s*\([^)]*\$|`[^`]*\$_(GET|POST|REQUEST)|eval\s*\(\s*(base64_decode|gzinflate|str_rot13)/,
    severity: 'critical',
    category: 'security',
    title: 'Se ejecuta código o comandos armados con variables',
    explanation:
      'Si esa variable la controla alguien de afuera, puede ejecutar cualquier comando en tu servidor. Este patrón también es típico de sitios hackeados.',
    fix: 'Evitá eval/exec con datos variables; si hace falta un comando, usá escapeshellarg() y una lista cerrada de valores permitidos.',
  },
  {
    id: 'php-file-include',
    exts: PHP_EXT,
    re: /\b(include|require)(_once)?\s*\(?\s*[^;]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: 'Se incluye un archivo que elige el usuario',
    explanation: 'Alguien puede hacer que el servidor cargue archivos que no debería, incluso con código malicioso.',
    fix: 'Usá una lista cerrada de archivos permitidos en lugar del valor que llega por la URL.',
  },
  {
    id: 'php-unserialize',
    exts: PHP_EXT,
    re: /\bunserialize\s*\(\s*[^)]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: 'unserialize() con datos del usuario',
    explanation: 'Con datos armados a propósito, alguien puede ejecutar código en el servidor.',
    fix: 'Usá json_decode() en lugar de unserialize() para datos que vienen de afuera.',
  },
  {
    id: 'wp-missing-nonce',
    exts: PHP_EXT,
    re: /\$_POST\s*\[/,
    fileIf: /(add_action|add_filter|\$wpdb|wp_|get_option|update_option)/,
    fileUnless: /(wp_verify_nonce|check_admin_referer|check_ajax_referer|wp_nonce_field)/,
    severity: 'major',
    category: 'security',
    title: 'Formulario de WordPress sin nonce (CSRF)',
    explanation:
      'El código procesa datos de un formulario sin comprobar que vienen de tu propio sitio. Otra página podría hacer que un admin logueado ejecute la acción sin darse cuenta.',
    fix: 'Agregá wp_nonce_field() en el formulario y wp_verify_nonce() / check_admin_referer() antes de procesar.',
  },

  {
    id: 'wp-prepare-interpolated',
    exts: PHP_EXT,
    re: /\$wpdb->prepare\s*\(\s*"[^"]*\$\w/,
    severity: 'critical',
    category: 'security',
    title: 'prepare() con la variable metida en el texto (inyección SQL)',
    explanation:
      'La variable está escrita dentro del SQL en lugar de pasarse aparte. Así prepare() no la protege y la consulta queda igual de expuesta que sin prepare.',
    fix: 'Poné %s / %d en el SQL y pasá la variable como argumento: $wpdb->prepare("... WHERE id = %d", $id).',
  },
  {
    id: 'wp-ajax-nopriv-no-nonce',
    exts: PHP_EXT,
    re: /add_action\s*\(\s*['"]wp_ajax_nopriv_/,
    fileUnless: /(check_ajax_referer|wp_verify_nonce)\s*\(/,
    severity: 'major',
    category: 'security',
    title: 'Acción AJAX pública sin nonce',
    explanation: 'Cualquier visitante, incluso sin cuenta, puede llamar a esta acción, y el archivo no comprueba ningún nonce.',
    fix: 'Validá check_ajax_referer() al principio del handler y sanitizá todo lo que llega.',
  },
  {
    id: 'wp-admin-no-capability',
    exts: PHP_EXT,
    re: /add_action\s*\(\s*['"](wp_ajax_(?!nopriv_)|admin_post_)/,
    fileUnless: /current_user_can\s*\(/,
    severity: 'major',
    category: 'security',
    title: 'Acción de administración sin chequear permisos',
    explanation:
      'Cualquier usuario logueado (también un suscriptor) puede ejecutar esta acción, porque el archivo nunca llama a current_user_can().',
    fix: "Al principio del handler: if (!current_user_can('manage_options')) wp_die('Sin permiso', 403); (o la capacidad que corresponda).",
  },
  {
    id: 'wp-rest-open',
    exts: PHP_EXT,
    re: /['"]permission_callback['"]\s*=>\s*['"]__return_true['"]/,
    severity: 'major',
    category: 'security',
    title: 'Endpoint REST abierto a cualquiera',
    explanation: 'Cualquiera en internet puede llamar a este endpoint. Está bien solo si es de lectura y no devuelve datos privados.',
    fix: "Si modifica datos o devuelve algo privado, usá un permission_callback que chequee current_user_can().",
  },
  {
    id: 'php-option-raw',
    exts: PHP_EXT,
    re: /\b(update_option|add_option|update_post_meta|update_user_meta)\s*\([^;]*\$_(POST|GET|REQUEST)/,
    unless: /(sanitize_\w+|absint|intval|esc_\w+|wp_kses\w*)\s*\(/,
    severity: 'major',
    category: 'security',
    title: 'Se guarda en la base lo que manda el usuario, sin limpiar',
    explanation: 'El dato llega tal cual a la base de datos y después se va a mostrar en alguna pantalla: es la receta del XSS guardado.',
    fix: 'Sanitizalo antes de guardar: sanitize_text_field(), absint(), esc_url_raw(), wp_kses_post() según el tipo.',
  },
  {
    id: 'php-upload-unchecked',
    exts: PHP_EXT,
    re: /\bmove_uploaded_file\s*\(/,
    fileUnless: /(wp_check_filetype|wp_handle_upload|mime_content_type|finfo_|getimagesize|pathinfo\s*\([^)]*PATHINFO_EXTENSION)/,
    severity: 'major',
    category: 'security',
    title: 'Subida de archivos sin validar el tipo',
    explanation: 'Si alguien sube un .php en lugar de una imagen, puede ejecutarlo en tu servidor y tomar el control del sitio.',
    fix: 'Validá extensión y tipo real (wp_check_filetype / finfo) contra una lista cerrada, y guardá los archivos fuera de carpetas ejecutables.',
  },
  {
    id: 'php-extract-input',
    exts: PHP_EXT,
    re: /\bextract\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: 'extract() con datos del usuario',
    explanation: 'Convierte cada parámetro de la URL en una variable: un atacante puede pisar cualquier variable del código, incluidas las de permisos.',
    fix: 'Leé solo los campos que necesitás: $id = absint($_POST["id"] ?? 0);',
  },
  {
    id: 'php-ssrf-lfi',
    exts: PHP_EXT,
    re: /\b(file_get_contents|fopen|readfile|file|curl_init|wp_remote_get|wp_remote_post|simplexml_load_file|unlink)\s*\(\s*[^;)]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: 'Se abre o se pide una ruta/URL que elige el usuario',
    explanation:
      'Con eso alguien puede leer archivos del servidor (wp-config.php, claves) o hacer que tu servidor pida URLs internas.',
    fix: 'Nunca uses la ruta o URL tal como llega: compará contra una lista cerrada o armala vos con un id validado.',
  },
  {
    id: 'php-open-redirect',
    exts: PHP_EXT,
    re: /header\s*\(\s*['"]Location:[^;]*\$_(GET|POST|REQUEST)|\bwp_redirect\s*\([^;]*\$_(GET|POST|REQUEST)/,
    unless: /(wp_safe_redirect|wp_validate_redirect)\s*\(/,
    severity: 'major',
    category: 'security',
    title: 'Redirección a una URL que elige el usuario',
    explanation: 'Sirve para phishing: un link a tu sitio que termina mandando a la gente a una página falsa.',
    fix: 'Usá wp_safe_redirect() o validá que la URL sea de tu propio dominio.',
  },
  {
    id: 'tls-verify-off',
    re: /['"]sslverify['"]\s*=>\s*false|CURLOPT_SSL_VERIFY(PEER|HOST)\s*,\s*(false|0)\b|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False/,
    severity: 'major',
    category: 'security',
    title: 'Se apagó la verificación del certificado SSL',
    explanation: 'La conexión sigue cifrada pero ya no se comprueba con quién: alguien en el medio puede leer o cambiar los datos (claves, pagos).',
    fix: 'Volvé a activar la verificación; si el certificado es propio, configurá su CA en lugar de apagar el chequeo.',
  },
  {
    id: 'php-weak-password-hash',
    exts: PHP_EXT,
    re: /\b(md5|sha1|crc32)\s*\(\s*\$\w*(pass|pwd|clave|contrase)/i,
    severity: 'major',
    category: 'security',
    title: 'Contraseña guardada con un hash débil',
    explanation: 'md5/sha1 se rompen en segundos con tablas que ya existen: si se filtra la base, se filtran las contraseñas.',
    fix: 'Usá password_hash() y password_verify() (o wp_hash_password en WordPress).',
  },
  {
    id: 'php-loose-secret-compare',
    exts: PHP_EXT,
    re: /\$\w*(token|secret|hash|pass(word)?|clave|nonce|signature|firma)\w*\s*(==|!=)(?!=)\s*\$|[^=!](==|!=)\s*\$\w*(token|secret|hash|pass(word)?|clave|nonce|signature|firma)\w*/i,
    severity: 'minor',
    category: 'security',
    title: 'Comparación de un secreto con ==',
    explanation: 'En PHP, == convierte tipos ("0e123" == "0e456" da true) y además deja medir por tiempo cuánto acertaste.',
    fix: 'Usá hash_equals($esperado, $recibido) para tokens y firmas, y password_verify() para contraseñas.',
  },

  // ---- JavaScript ----
  {
    id: 'js-inner-html',
    exts: JS_EXT,
    re: /\.(innerHTML|outerHTML)\s*\+?=(?!=)\s*(?!\s*(['"])[^'"]*\2\s*;?\s*$)(?!\s*['"]\s*;?\s*$)/,
    severity: 'major',
    category: 'security',
    title: 'Se inserta HTML armado con variables (posible XSS)',
    explanation: 'Si alguna de esas variables trae texto de un usuario o de una API, puede ejecutar código en el navegador de tus visitantes.',
    fix: 'Usá textContent para texto, o creá los elementos con document.createElement; si necesitás HTML, sanitizalo (DOMPurify).',
  },
  {
    id: 'js-eval',
    exts: JS_EXT,
    re: /(^|[^.\w])(eval|new Function)\s*\(/,
    severity: 'major',
    category: 'security',
    title: 'Se usa eval / new Function',
    explanation: 'Ejecuta texto como código. Si ese texto puede venir de afuera, alguien puede ejecutar lo que quiera.',
    fix: 'Reemplazalo por JSON.parse o por lógica explícita.',
  },
];

function lineRules(file: FileDiff, ctx: RuleContext, disabled: Set<string>): Finding[] {
  const out: Finding[] = [];
  const e = ext(file.path);
  const test = isTestFile(file.path);
  let content: string | null | undefined;
  const getContent = () => (content === undefined ? (content = ctx.readFile(file.path)) : content);

  for (const r of LINE_RULES) {
    if (disabled.has(r.id)) continue;
    if (r.exts && !r.exts.has(e)) continue;
    if (r.skipTests && test) continue;
    // test files are full of sample attack strings; security patterns there are noise (secrets are checked elsewhere)
    if (test && r.category === 'security') continue;
    if (r.fileIf || r.fileUnless) {
      const c = getContent() ?? '';
      if (r.fileIf && !r.fileIf.test(c)) continue;
      if (r.fileUnless && r.fileUnless.test(c)) continue;
    }
    let count = 0;
    for (const l of file.added) {
      if (!r.re.test(l.text)) continue;
      if (r.unless && r.unless.test(l.text)) continue;
      out.push(
        ruleFinding({
          rule: r.id,
          file: file.path,
          line: l.n,
          severity: r.severity,
          category: r.category,
          title: r.title,
          explanation: r.explanation,
          fix: r.fix,
          evidence: clip(l.text),
        }),
      );
      if (++count >= 3) break;
    }
  }
  return out;
}

const TEST_DEF = /\b(it|test)\s*\(\s*['"`]|\bdef test_\w+|\bfunction test\w*\s*\(|\bDescribe\(|#\[test\]/;
const ASSERTION =
  /\bexpect\s*\(|\bassert\w*\s*[.(]|\.should\b|\bt\.(is|equal|deepEqual|true|false|truthy|falsy|throws|ok|snapshot)\s*\(|\$this->assert|\bassert\s+|\bExpect\(|\bshould\(/;

function testsWithoutAssertions(file: FileDiff, ctx: RuleContext): Finding[] {
  if (!isTestFile(file.path) || file.status === 'deleted') return [];
  if (!file.added.some((l) => TEST_DEF.test(l.text))) return [];
  const content = ctx.readFile(file.path);
  if (!content || ASSERTION.test(content)) return [];
  const first = file.added.find((l) => TEST_DEF.test(l.text));
  return [
    ruleFinding({
      rule: 'test-no-assert',
      file: file.path,
      line: first?.n ?? 1,
      severity: 'major',
      category: 'ai-slop',
      title: 'Tests que no comprueban nada',
      explanation:
        'Los tests de este archivo no tienen ninguna verificación (expect / assert). Siempre van a pasar, aunque el código esté roto: dan una falsa sensación de seguridad.',
      fix: 'Agregá verificaciones reales del resultado, o pedile al agente que los rehaga comprobando el comportamiento.',
      evidence: clip(first?.text ?? ''),
    }),
  ];
}

/** New plugin/theme PHP files should refuse direct access: defined('ABSPATH') || exit; */
function wpDirectAccess(file: FileDiff, ctx: RuleContext): Finding[] {
  if (file.status !== 'added' || !PHP_EXT.has(ext(file.path))) return [];
  const content = ctx.readFile(file.path) ?? '';
  const isWp = /(^|\/)wp-content\/(plugins|themes)\//.test(file.path) || /^\s*\*?\s*(Plugin|Theme) Name:/m.test(content);
  if (!isWp || /\bABSPATH\b/.test(content)) return [];
  if (!/\b(add_action|add_filter|function|class|\$_(GET|POST|REQUEST))\b/.test(content)) return [];
  return [
    ruleFinding({
      rule: 'wp-direct-access',
      file: file.path,
      line: 1,
      severity: 'minor',
      category: 'security',
      title: 'El archivo PHP se puede abrir directo desde el navegador',
      explanation:
        'Cualquiera puede entrar a la URL de este archivo sin pasar por WordPress. A veces eso muestra errores con rutas del servidor o ejecuta código a medias.',
      fix: "Agregá al principio, después de <?php: defined('ABSPATH') || exit;",
      evidence: file.path,
    }),
  ];
}

export function makeCodeRule(disabledRules: string[]): Rule {
  const disabled = new Set(disabledRules);
  return {
    id: 'code',
    check(file, ctx) {
      if (file.status === 'deleted' || file.binary) return [];
      const out = lineRules(file, ctx, disabled);
      if (!disabled.has('test-no-assert')) out.push(...testsWithoutAssertions(file, ctx));
      if (!disabled.has('wp-direct-access')) out.push(...wpDirectAccess(file, ctx));
      return out;
    },
  };
}
