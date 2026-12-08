import type { Category, FileDiff, Finding, Severity } from '../types.ts';
import { clip, ext, isTestFile, JS_EXT, PHP_EXT, ruleFinding, type Rule, type RuleContext } from './common.ts';
import { L, type Msg } from '../i18n.ts';

interface LineRule {
  id: string;
  exts?: Set<string>;
  skipTests?: boolean;
  re: RegExp;
  /** Extra condition on the line. */
  unless?: RegExp;
  /** Extra condition on the whole new file. */
  fileUnless?: RegExp;
  /** Only files whose path matches (for files without a useful extension, like .env or firestore.rules). */
  pathIf?: RegExp;
  fileIf?: RegExp;
  severity: Severity;
  category: Category;
  title: Msg;
  explanation: Msg;
  fix: Msg;
}

const PY_EXT = new Set(['py']);

const LINE_RULES: LineRule[] = [
  // ---- código cortado o a medio hacer (típico de IA) ----
  {
    id: 'ai-truncated',
    re: /(\/\/|#|\/\*|<!--|\{\/\*)\s*(\.{3}|…)\s*(rest|existing|remaining|resto|el resto|c[oó]digo (existente|anterior)|same as|unchanged|sin cambios|igual que|other|más|mas)\b/i,
    severity: 'major',
    category: 'ai-slop',
    title: L('Parece código cortado por la IA', 'Looks like code the AI cut short'),
    explanation: L('Este comentario ("... resto del código") es típico de cuando una IA resume en vez de escribir el archivo completo. Lo que había ahí probablemente se borró.', 'This comment ("... rest of the code") is typical of an AI summarizing instead of writing the whole file. Whatever was there was probably deleted.'),
    fix: L('Compará con la versión anterior del archivo y recuperá lo que falta, o pedile al agente que escriba el archivo completo.', 'Compare with the previous version of the file and restore what\'s missing, or ask the agent to write the complete file.'),
  },
  {
    id: 'ai-not-implemented',
    re: /throw new Error\(\s*['"`](not implemented|todo|implement)|raise NotImplementedError|\bthrow new \\?Exception\(\s*['"](not implemented|todo)/i,
    skipTests: true,
    severity: 'major',
    category: 'ai-slop',
    title: L('Quedó una función sin implementar', 'A function was left unimplemented'),
    explanation: L('Cuando el programa llegue a esta línea va a fallar a propósito: la función nunca se terminó.', 'When the program reaches this line it will fail on purpose: the function was never finished.'),
    fix: L('Implementala o sacá el camino que la llama.', 'Implement it or remove the path that calls it.'),
  },
  {
    id: 'ai-placeholder',
    re: /(\/\/|#|\/\*|<!--)\s*(todo|fixme|xxx)?:?\s*(implement(ar)?( this| esto| later| después| despues)?|completar|replace with (real|actual)|reemplazar (con|por) (el |la )?(real|verdader)|placeholder|mock data|datos (de prueba|falsos|inventados)|hardcoded for now|por ahora hardcode)/i,
    skipTests: true,
    severity: 'minor',
    category: 'ai-slop',
    title: L('Quedó un placeholder ("implementar después")', 'A placeholder was left ("implement later")'),
    explanation: L('Hay una parte marcada como provisoria. Si llega así a producción, puede mostrar datos falsos o no hacer nada.', 'Part of this is marked as temporary. If it reaches production like this, it may show fake data or do nothing.'),
    fix: L('Terminá esa parte o dejala anotada como pendiente fuera del código que se deploya.', 'Finish that part, or track it as pending outside the code you deploy.'),
  },
  {
    id: 'lorem-ipsum',
    re: /lorem ipsum/i,
    skipTests: true,
    severity: 'minor',
    category: 'ai-slop',
    title: L('Quedó texto de relleno (lorem ipsum)', 'Filler text was left (lorem ipsum)'),
    explanation: L('El texto de ejemplo va a verse en el sitio si se deploya así.', 'The sample text will show up on the site if you deploy like this.'),
    fix: L('Reemplazalo por el texto real.', 'Replace it with the real text.'),
  },
  {
    id: 'empty-catch',
    re: /catch\s*(\([^)]*\))?\s*\{\s*\}/,
    severity: 'minor',
    category: 'bug',
    title: L('Se tragan los errores sin avisar', 'Errors are swallowed silently'),
    explanation: L('Si algo falla acá, nadie se va a enterar: el error se ignora en silencio y el problema aparece después, más difícil de encontrar.', 'If something fails here, nobody will know: the error is ignored and the problem shows up later, when it\'s harder to find.'),
    fix: L('Registrá el error (console.error / error_log) o mostrá un mensaje; si de verdad se puede ignorar, dejá un comentario explicando por qué.', 'Log the error (console.error / error_log) or show a message; if it really can be ignored, leave a comment explaining why.'),
  },
  {
    id: 'empty-except',
    exts: PY_EXT,
    re: /^\s*except(\s+[\w.,() ]+)?\s*:\s*pass\s*$/,
    severity: 'minor',
    category: 'bug',
    title: L('Se tragan los errores sin avisar', 'Errors are swallowed silently'),
    explanation: L('Si algo falla acá, nadie se va a enterar: el error se ignora en silencio.', 'If something fails here, nobody will know: the error is ignored silently.'),
    fix: L('Registrá el error con logging o manejalo; no uses un except vacío.', 'Log the error or handle it; don\'t use an empty except.'),
  },

  // ---- debug que no debería llegar a producción ----
  {
    id: 'debug-wp',
    re: /define\(\s*['"]WP_DEBUG(_DISPLAY)?['"]\s*,\s*true/i,
    severity: 'major',
    category: 'deploy',
    title: L('WP_DEBUG quedó activado', 'WP_DEBUG was left on'),
    explanation: L('Con el modo debug prendido, WordPress muestra errores con rutas del servidor a cualquier visitante.', 'With debug mode on, WordPress shows errors with server paths to every visitor.'),
    fix: L("Ponelo en false en producción (o usá WP_DEBUG_LOG sin WP_DEBUG_DISPLAY).", "Set it to false in production (or use WP_DEBUG_LOG without WP_DEBUG_DISPLAY)."),
  },
  {
    id: 'debug-php',
    re: /ini_set\(\s*['"]display_errors['"]\s*,\s*['"]?(1|on|true)['"]?\s*\)|APP_DEBUG\s*=\s*true/i,
    severity: 'major',
    category: 'deploy',
    title: L('Se muestran los errores en pantalla', 'Errors are shown on screen'),
    explanation: L('Los visitantes van a ver mensajes de error con información interna del servidor.', 'Visitors will see error messages with internal server information.'),
    fix: L('Desactivá display_errors / APP_DEBUG en producción y mandá los errores a un log.', 'Turn off display_errors / APP_DEBUG in production and send errors to a log.'),
  },
  {
    id: 'debug-js',
    exts: JS_EXT,
    re: /(^|[\s;{(])debugger\s*(;|$)/,
    unless: /\/\/.*debugger|['"`][^'"`]*debugger[^'"`]*['"`]/,
    severity: 'major',
    category: 'deploy',
    title: L('Quedó un "debugger" en el código', 'A "debugger" statement was left in the code'),
    explanation: L('Frena la ejecución en el navegador de quien tenga las herramientas de desarrollo abiertas.', 'It pauses execution in the browser of anyone with developer tools open.'),
    fix: L('Borrá la línea.', 'Delete the line.'),
  },
  {
    id: 'debug-print',
    exts: PHP_EXT,
    skipTests: true,
    re: /^\s*(var_dump|print_r|var_export|dd|dump)\s*\(/,
    severity: 'minor',
    category: 'deploy',
    title: L('Quedó un var_dump / print_r de prueba', 'A test var_dump / print_r was left'),
    explanation: L('Imprime datos internos en la página, a la vista de los visitantes.', 'It prints internal data on the page, in front of visitors.'),
    fix: L('Borralo o usá error_log() si necesitás registrarlo.', 'Delete it, or use error_log() if you need to record it.'),
  },

  // ---- PHP / WordPress ----
  {
    id: 'wp-sql-injection',
    exts: PHP_EXT,
    re: /\$wpdb->(query|get_results|get_row|get_var|get_col)\s*\(\s*(["'][^"']*\$\w|[^)]*["']\s*\.\s*\$\w)/,
    unless: /->prepare\s*\(/,
    severity: 'critical',
    category: 'security',
    title: L('Consulta SQL armada con variables (inyección SQL)', 'SQL query built with variables (SQL injection)'),
    explanation: L('La consulta mete una variable directo en el SQL. Si esa variable viene del usuario, alguien puede leer o borrar la base de datos entera.', 'The query puts a variable straight into the SQL. If that variable comes from the user, someone can read or delete the whole database.'),
    fix: L('Usá $wpdb->prepare() con %s / %d en lugar de concatenar la variable.', 'Use $wpdb->prepare() with %s / %d instead of concatenating the variable.'),
  },
  {
    id: 'php-sql-injection',
    exts: PHP_EXT,
    re: /(mysqli_query|->query|mysql_query|pg_query)\s*\([^;]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: L('Consulta SQL con datos del usuario (inyección SQL)', 'SQL query with user input (SQL injection)'),
    explanation: L('Lo que manda el visitante va directo a la base de datos. Con eso pueden leer, cambiar o borrar todo.', 'What the visitor sends goes straight to the database. With that they can read, change or delete everything.'),
    fix: L('Usá consultas preparadas (prepare + bind) y nunca metas $_GET/$_POST en el SQL.', 'Use prepared statements (prepare + bind) and never put $_GET/$_POST into SQL.'),
  },
  {
    id: 'php-xss',
    exts: PHP_EXT,
    re: /(echo|print|<\?=)\s*[^;]*(\$_(GET|POST|REQUEST|COOKIE)\b|\$_SERVER\s*\[\s*['"](PHP_SELF|REQUEST_URI|QUERY_STRING|HTTP_REFERER|HTTP_USER_AGENT)['"])/,
    unless: /(esc_html|esc_attr|esc_url|htmlspecialchars|htmlentities|intval|absint|sanitize_\w+|wp_kses)\s*\(/,
    severity: 'critical',
    category: 'security',
    title: L('Se muestra en la página algo que mandó el usuario, sin limpiar (XSS)', 'User input is printed on the page without escaping (XSS)'),
    explanation: L('Alguien puede armar un link que ejecute código en el navegador de otro visitante y robarle la sesión.', 'Someone can craft a link that runs code in another visitor\'s browser and steal their session.'),
    fix: L('Escapalo antes de mostrarlo: esc_html() / esc_attr() en WordPress, htmlspecialchars() en PHP plano.', 'Escape it before printing: esc_html() / esc_attr() in WordPress, htmlspecialchars() in plain PHP.'),
  },
  {
    id: 'php-code-exec',
    exts: PHP_EXT,
    re: /\b(eval|assert|create_function)\s*\(\s*\$|\b(shell_exec|system|passthru|exec|popen|proc_open)\s*\([^)]*\$|`[^`]*\$_(GET|POST|REQUEST)|eval\s*\(\s*(base64_decode|gzinflate|str_rot13)/,
    severity: 'critical',
    category: 'security',
    title: L('Se ejecuta código o comandos armados con variables', 'Code or shell commands are built from variables'),
    explanation: L('Si esa variable la controla alguien de afuera, puede ejecutar cualquier comando en tu servidor. Este patrón también es típico de sitios hackeados.', 'If an outsider controls that variable, they can run any command on your server. This pattern is also typical of hacked sites.'),
    fix: L('Evitá eval/exec con datos variables; si hace falta un comando, usá escapeshellarg() y una lista cerrada de valores permitidos.', 'Avoid eval/exec with variable data; if you need a command, use escapeshellarg() and an allowlist of values.'),
  },
  {
    id: 'php-file-include',
    exts: PHP_EXT,
    re: /\b(include|require)(_once)?\s*\(?\s*[^;]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: L('Se incluye un archivo que elige el usuario', 'A file chosen by the user is included'),
    explanation: L('Alguien puede hacer que el servidor cargue archivos que no debería, incluso con código malicioso.', 'Someone can make the server load files it shouldn\'t, even malicious code.'),
    fix: L('Usá una lista cerrada de archivos permitidos en lugar del valor que llega por la URL.', 'Use an allowlist of files instead of the value that comes in the URL.'),
  },
  {
    id: 'php-unserialize',
    exts: PHP_EXT,
    re: /\bunserialize\s*\(\s*[^)]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: L('unserialize() con datos del usuario', 'unserialize() with user input'),
    explanation: L('Con datos armados a propósito, alguien puede ejecutar código en el servidor.', 'With crafted data, someone can run code on the server.'),
    fix: L('Usá json_decode() en lugar de unserialize() para datos que vienen de afuera.', 'Use json_decode() instead of unserialize() for data that comes from outside.'),
  },
  {
    id: 'wp-missing-nonce',
    exts: PHP_EXT,
    re: /\$_POST\s*\[/,
    fileIf: /(add_action|add_filter|\$wpdb|wp_|get_option|update_option)/,
    fileUnless: /(wp_verify_nonce|check_admin_referer|check_ajax_referer|wp_nonce_field)/,
    severity: 'major',
    category: 'security',
    title: L('Formulario de WordPress sin nonce (CSRF)', 'WordPress form without a nonce (CSRF)'),
    explanation: L('El código procesa datos de un formulario sin comprobar que vienen de tu propio sitio. Otra página podría hacer que un admin logueado ejecute la acción sin darse cuenta.', 'The code processes form data without checking it came from your own site. Another page could make a logged-in admin run the action without noticing.'),
    fix: L('Agregá wp_nonce_field() en el formulario y wp_verify_nonce() / check_admin_referer() antes de procesar.', 'Add wp_nonce_field() to the form and wp_verify_nonce() / check_admin_referer() before processing.'),
  },

  {
    id: 'wp-prepare-interpolated',
    exts: PHP_EXT,
    re: /\$wpdb->prepare\s*\(\s*"[^"]*\$\w/,
    severity: 'critical',
    category: 'security',
    title: L('prepare() con la variable metida en el texto (inyección SQL)', 'prepare() with the variable inside the SQL text (SQL injection)'),
    explanation: L('La variable está escrita dentro del SQL en lugar de pasarse aparte. Así prepare() no la protege y la consulta queda igual de expuesta que sin prepare.', 'The variable is written inside the SQL instead of being passed separately. That way prepare() doesn\'t protect it and the query is as exposed as without prepare.'),
    fix: L('Poné %s / %d en el SQL y pasá la variable como argumento: $wpdb->prepare("... WHERE id = %d", $id).', 'Put %s / %d in the SQL and pass the variable as an argument: $wpdb->prepare("... WHERE id = %d", $id).'),
  },
  {
    id: 'wp-ajax-nopriv-no-nonce',
    exts: PHP_EXT,
    re: /add_action\s*\(\s*['"]wp_ajax_nopriv_/,
    fileUnless: /(check_ajax_referer|wp_verify_nonce)\s*\(/,
    severity: 'major',
    category: 'security',
    title: L('Acción AJAX pública sin nonce', 'Public AJAX action without a nonce'),
    explanation: L('Cualquier visitante, incluso sin cuenta, puede llamar a esta acción, y el archivo no comprueba ningún nonce.', 'Any visitor, even without an account, can call this action, and the file never checks a nonce.'),
    fix: L('Validá check_ajax_referer() al principio del handler y sanitizá todo lo que llega.', 'Check check_ajax_referer() at the start of the handler and sanitize everything that comes in.'),
  },
  {
    id: 'wp-admin-no-capability',
    exts: PHP_EXT,
    re: /add_action\s*\(\s*['"](wp_ajax_(?!nopriv_)|admin_post_)/,
    fileUnless: /current_user_can\s*\(/,
    severity: 'major',
    category: 'security',
    title: L('Acción de administración sin chequear permisos', 'Admin action without a permission check'),
    explanation: L('Cualquier usuario logueado (también un suscriptor) puede ejecutar esta acción, porque el archivo nunca llama a current_user_can().', 'Any logged-in user (a subscriber too) can run this action, because the file never calls current_user_can().'),
    fix: L("Al principio del handler: if (!current_user_can('manage_options')) wp_die('Sin permiso', 403); (o la capacidad que corresponda).", "At the start of the handler: if (!current_user_can('manage_options')) wp_die('Forbidden', 403); (or the right capability)."),
  },
  {
    id: 'wp-rest-open',
    exts: PHP_EXT,
    re: /['"]permission_callback['"]\s*=>\s*['"]__return_true['"]/,
    severity: 'major',
    category: 'security',
    title: L('Endpoint REST abierto a cualquiera', 'REST endpoint open to anyone'),
    explanation: L('Cualquiera en internet puede llamar a este endpoint. Está bien solo si es de lectura y no devuelve datos privados.', 'Anyone on the internet can call this endpoint. That\'s fine only if it\'s read-only and returns nothing private.'),
    fix: L("Si modifica datos o devuelve algo privado, usá un permission_callback que chequee current_user_can().", "If it changes data or returns anything private, use a permission_callback that checks current_user_can()."),
  },
  {
    id: 'php-option-raw',
    exts: PHP_EXT,
    re: /\b(update_option|add_option|update_post_meta|update_user_meta)\s*\([^;]*\$_(POST|GET|REQUEST)/,
    unless: /(sanitize_\w+|absint|intval|esc_\w+|wp_kses\w*)\s*\(/,
    severity: 'major',
    category: 'security',
    title: L('Se guarda en la base lo que manda el usuario, sin limpiar', 'User input is saved to the database without sanitizing'),
    explanation: L('El dato llega tal cual a la base de datos y después se va a mostrar en alguna pantalla: es la receta del XSS guardado.', 'The data reaches the database as-is and will be shown on some screen later: the recipe for stored XSS.'),
    fix: L('Sanitizalo antes de guardar: sanitize_text_field(), absint(), esc_url_raw(), wp_kses_post() según el tipo.', 'Sanitize it before saving: sanitize_text_field(), absint(), esc_url_raw(), wp_kses_post() depending on the type.'),
  },
  {
    id: 'php-upload-unchecked',
    exts: PHP_EXT,
    re: /\bmove_uploaded_file\s*\(/,
    fileUnless: /(wp_check_filetype|wp_handle_upload|mime_content_type|finfo_|getimagesize|pathinfo\s*\([^)]*PATHINFO_EXTENSION)/,
    severity: 'major',
    category: 'security',
    title: L('Subida de archivos sin validar el tipo', 'File upload without checking the type'),
    explanation: L('Si alguien sube un .php en lugar de una imagen, puede ejecutarlo en tu servidor y tomar el control del sitio.', 'If someone uploads a .php instead of an image, they can run it on your server and take over the site.'),
    fix: L('Validá extensión y tipo real (wp_check_filetype / finfo) contra una lista cerrada, y guardá los archivos fuera de carpetas ejecutables.', 'Check the extension and real type (wp_check_filetype / finfo) against an allowlist, and store files outside executable folders.'),
  },
  {
    id: 'php-extract-input',
    exts: PHP_EXT,
    re: /\bextract\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: L('extract() con datos del usuario', 'extract() with user input'),
    explanation: L('Convierte cada parámetro de la URL en una variable: un atacante puede pisar cualquier variable del código, incluidas las de permisos.', 'It turns every URL parameter into a variable: an attacker can overwrite any variable in the code, including permission ones.'),
    fix: L('Leé solo los campos que necesitás: $id = absint($_POST["id"] ?? 0);', 'Read only the fields you need: $id = absint($_POST["id"] ?? 0);'),
  },
  {
    id: 'php-ssrf-lfi',
    exts: PHP_EXT,
    re: /\b(file_get_contents|fopen|readfile|file|curl_init|wp_remote_get|wp_remote_post|simplexml_load_file|unlink)\s*\(\s*[^;)]*\$_(GET|POST|REQUEST|COOKIE)/,
    severity: 'critical',
    category: 'security',
    title: L('Se abre o se pide una ruta/URL que elige el usuario', 'A path or URL chosen by the user is opened or fetched'),
    explanation: L('Con eso alguien puede leer archivos del servidor (wp-config.php, claves) o hacer que tu servidor pida URLs internas.', 'With that someone can read server files (wp-config.php, keys) or make your server request internal URLs.'),
    fix: L('Nunca uses la ruta o URL tal como llega: compará contra una lista cerrada o armala vos con un id validado.', 'Never use the path or URL as it comes in: compare it against an allowlist, or build it yourself from a validated id.'),
  },
  {
    id: 'php-open-redirect',
    exts: PHP_EXT,
    re: /header\s*\(\s*['"]Location:[^;]*\$_(GET|POST|REQUEST)|\bwp_redirect\s*\([^;]*\$_(GET|POST|REQUEST)/,
    unless: /(wp_safe_redirect|wp_validate_redirect)\s*\(/,
    severity: 'major',
    category: 'security',
    title: L('Redirección a una URL que elige el usuario', 'Redirect to a URL chosen by the user'),
    explanation: L('Sirve para phishing: un link a tu sitio que termina mandando a la gente a una página falsa.', 'Useful for phishing: a link to your site that ends up sending people to a fake page.'),
    fix: L('Usá wp_safe_redirect() o validá que la URL sea de tu propio dominio.', 'Use wp_safe_redirect() or check that the URL is on your own domain.'),
  },
  {
    id: 'tls-verify-off',
    re: /['"]sslverify['"]\s*=>\s*false|CURLOPT_SSL_VERIFY(PEER|HOST)\s*,\s*(false|0)\b|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False/,
    severity: 'major',
    category: 'security',
    title: L('Se apagó la verificación del certificado SSL', 'SSL certificate verification was turned off'),
    explanation: L('La conexión sigue cifrada pero ya no se comprueba con quién: alguien en el medio puede leer o cambiar los datos (claves, pagos).', 'The connection is still encrypted but nobody checks who\'s on the other end: someone in the middle can read or change the data (keys, payments).'),
    fix: L('Volvé a activar la verificación; si el certificado es propio, configurá su CA en lugar de apagar el chequeo.', 'Turn verification back on; if the certificate is your own, configure its CA instead of disabling the check.'),
  },
  {
    id: 'php-weak-password-hash',
    exts: PHP_EXT,
    re: /\b(md5|sha1|crc32)\s*\(\s*\$\w*(pass|pwd|clave|contrase)/i,
    severity: 'major',
    category: 'security',
    title: L('Contraseña guardada con un hash débil', 'Password stored with a weak hash'),
    explanation: L('md5/sha1 se rompen en segundos con tablas que ya existen: si se filtra la base, se filtran las contraseñas.', 'md5/sha1 break in seconds with tables that already exist: if the database leaks, the passwords leak.'),
    fix: L('Usá password_hash() y password_verify() (o wp_hash_password en WordPress).', 'Use password_hash() and password_verify() (or wp_hash_password in WordPress).'),
  },
  {
    id: 'php-loose-secret-compare',
    exts: PHP_EXT,
    re: /\$\w*(token|secret|hash|pass(word)?|clave|nonce|signature|firma)\w*\s*(==|!=)(?!=)\s*\$|[^=!](==|!=)\s*\$\w*(token|secret|hash|pass(word)?|clave|nonce|signature|firma)\w*/i,
    severity: 'minor',
    category: 'security',
    title: L('Comparación de un secreto con ==', 'A secret is compared with =='),
    explanation: L('En PHP, == convierte tipos ("0e123" == "0e456" da true) y además deja medir por tiempo cuánto acertaste.', 'In PHP, == converts types ("0e123" == "0e456" is true) and also lets an attacker measure by timing how much they got right.'),
    fix: L('Usá hash_equals($esperado, $recibido) para tokens y firmas, y password_verify() para contraseñas.', 'Use hash_equals($expected, $received) for tokens and signatures, and password_verify() for passwords.'),
  },

  // ---- JavaScript ----
  {
    id: 'js-inner-html',
    exts: JS_EXT,
    re: /\.(innerHTML|outerHTML)\s*\+?=(?!=)\s*(?!\s*(['"])[^'"]*\2\s*;?\s*$)(?!\s*['"]\s*;?\s*$)/,
    // Every ${...} goes through an escaping or sanitizing call, or the whole value does.
    unless: /^(?=.*\$\{)(?!.*\$\{(?!\s*(?:[\w$]+\.)*(?:escape\w*|esc\w*Html|esc|htmlEscape|sanitize\w*|encode\w*|xss)\s*\())|\.(?:inner|outer)HTML\s*\+?=\s*(?:[\w$]+\.)*(?:escape\w*|esc\w*Html|esc|htmlEscape|sanitize\w*|encode\w*|xss)\s*\(/,
    severity: 'major',
    category: 'security',
    title: L('Se inserta HTML armado con variables (posible XSS)', 'HTML is built with variables (possible XSS)'),
    explanation: L('Si alguna de esas variables trae texto de un usuario o de una API, puede ejecutar código en el navegador de tus visitantes.', 'If any of those variables carries text from a user or an API, it can run code in your visitors\' browsers.'),
    fix: L('Usá textContent para texto, o creá los elementos con document.createElement; si necesitás HTML, sanitizalo (DOMPurify).', 'Use textContent for text, or create elements with document.createElement; if you need HTML, sanitize it (DOMPurify).'),
  },
  {
    id: 'js-eval',
    exts: JS_EXT,
    re: /(^|[^.\w])(eval|new Function)\s*\(/,
    severity: 'major',
    category: 'security',
    title: L('Se usa eval / new Function', 'eval / new Function is used'),
    explanation: L('Ejecuta texto como código. Si ese texto puede venir de afuera, alguien puede ejecutar lo que quiera.', 'It runs text as code. If that text can come from outside, someone can run whatever they want.'),
    fix: L('Reemplazalo por JSON.parse o por lógica explícita.', 'Replace it with JSON.parse or explicit logic.'),
  },
  // ---- the stack people ship with AI: Next.js, Vite, Supabase, Firebase, Node, Python ----
  {
    id: 'public-env-secret',
    pathIf: /\.(m?[jt]sx?|cjs|cts|mts|vue|svelte|astro)$|(^|\/)\.env[^/]*$/i,
    re: /\b(NEXT_PUBLIC|VITE|EXPO_PUBLIC|REACT_APP|PUBLIC|NUXT_PUBLIC)_[A-Z0-9_]*(SECRET|PRIVATE_KEY|SERVICE_ROLE|SERVICE_KEY|PASSWORD|PASSWD)[A-Z0-9_]*\b/,
    severity: 'critical',
    category: 'security',
    title: L('Un secreto en una variable pública del navegador', 'A secret in a browser-public variable'),
    explanation: L('Las variables con NEXT_PUBLIC_, VITE_, EXPO_PUBLIC_ o REACT_APP_ se copian dentro del JavaScript que descarga cada visitante. Cualquiera puede leerla con las herramientas del navegador.', 'Variables named NEXT_PUBLIC_, VITE_, EXPO_PUBLIC_ or REACT_APP_ are copied into the JavaScript every visitor downloads. Anyone can read them with the browser tools.'),
    fix: L('Sacale el prefijo público y usala solo en el servidor (una API route, una server action o una función). Si ya se publicó, generá una clave nueva.', 'Drop the public prefix and use it only on the server (an API route, a server action or a function). If it was already deployed, create a new key.'),
  },
  {
    id: 'supabase-service-role-client',
    exts: JS_EXT,
    re: /service_?role/i,
    fileIf: /^\s*['"]use client['"]/m,
    severity: 'critical',
    category: 'security',
    title: L('La clave service_role de Supabase en código del navegador', 'The Supabase service_role key in browser code'),
    explanation: L('service_role se salta todas las reglas de seguridad (RLS): con ella cualquiera puede leer y borrar toda la base. En un archivo "use client" termina en el navegador de cada visitante.', 'service_role bypasses every security rule (RLS): with it anyone can read and delete the whole database. In a "use client" file it ends up in every visitor\'s browser.'),
    fix: L('En el navegador usá la clave anon con RLS activado; lo que necesite service_role hacelo en el servidor.', 'In the browser use the anon key with RLS turned on; do what needs service_role on the server.'),
  },
  {
    id: 'supabase-table-without-rls',
    exts: new Set(['sql']),
    pathIf: /(^|\/)supabase\//i,
    re: /^\s*create\s+table\s+(if\s+not\s+exists\s+)?("?public"?\.)?"?\w+"?/i,
    fileUnless: /enable\s+row\s+level\s+security/i,
    severity: 'major',
    category: 'security',
    title: L('Tabla nueva de Supabase sin seguridad por fila (RLS)', 'New Supabase table without row level security (RLS)'),
    explanation: L('Sin RLS, cualquiera con la clave anon (que está en el navegador) puede leer, cambiar o borrar todas las filas de esta tabla.', 'Without RLS, anyone with the anon key (which is in the browser) can read, change or delete every row of this table.'),
    fix: L('Agregá "alter table <tabla> enable row level security;" y políticas (create policy) para lo que cada usuario puede ver y cambiar.', 'Add "alter table <table> enable row level security;" and policies (create policy) for what each user can see and change.'),
  },
  {
    id: 'firebase-rules-open',
    pathIf: /(^|\/)(firestore|storage|database)\.rules(\.json)?$|\.rules$/i,
    re: /allow\s+(read|write|create|update|delete|list|get)(\s*,\s*(read|write|create|update|delete|list|get))*\s*(:\s*if\s+true\s*)?;|"\.(read|write)"\s*:\s*(true|"true")/,
    severity: 'critical',
    category: 'security',
    title: L('Reglas de Firebase abiertas a cualquiera', 'Firebase rules open to anyone'),
    explanation: L('"if true" (o una regla sin condición) deja que cualquier persona en internet lea o escriba esos datos, sin iniciar sesión.', '"if true" (or a rule with no condition) lets anyone on the internet read or write that data, without signing in.'),
    fix: L('Pedí sesión y dueño: por ejemplo "allow read, write: if request.auth != null && request.auth.uid == userId;".', 'Require a signed-in owner, for example "allow read, write: if request.auth != null && request.auth.uid == userId;".'),
  },
  {
    id: 'react-dangerous-html',
    exts: JS_EXT,
    re: /dangerouslySetInnerHTML\s*=\s*\{\{\s*__html\s*:(?!\s*['"`][^'"`$]*['"`]\s*\}\})/,
    // sanitized, JSON-LD (JSON.stringify) and the site's own translation strings (t('key')) are fine
    unless: /sanitize|DOMPurify|purify|xss\(|__html\s*:\s*JSON\.stringify\(|__html\s*:\s*(\w+\()?t\(\s*['"`]/i,
    severity: 'major',
    category: 'security',
    title: L('dangerouslySetInnerHTML con contenido variable (posible XSS)', 'dangerouslySetInnerHTML with variable content (possible XSS)'),
    explanation: L('Si ese contenido viene de un usuario, de la base o de una API, puede ejecutar código en el navegador de tus visitantes.', 'If that content comes from a user, the database or an API, it can run code in your visitors\' browsers.'),
    fix: L('Mostralo como texto normal en JSX, o pasalo antes por DOMPurify.sanitize().', 'Render it as plain text in JSX, or pass it through DOMPurify.sanitize() first.'),
  },
  {
    id: 'js-sql-injection',
    exts: JS_EXT,
    re: /\b(query|execute|exec|raw|unsafe|\$queryRawUnsafe|\$executeRawUnsafe|queryRawUnsafe|executeRawUnsafe)\s*\(\s*(`[^`]*\b(SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{|['"][^'"]*\b(SELECT|INSERT|UPDATE|DELETE)\b[^'"]*['"]\s*\+)/i,
    severity: 'critical',
    category: 'security',
    title: L('Consulta SQL armada con variables (inyección SQL)', 'SQL query built with variables (SQL injection)'),
    explanation: L('Si alguna de esas variables viene del usuario, puede cambiar la consulta y leer o borrar datos que no le corresponden.', 'If any of those variables comes from the user, they can change the query and read or delete data that isn\'t theirs.'),
    fix: L('Usá parámetros: query("... WHERE id = $1", [id]), o el template con etiqueta de tu ORM (sql`...`, $queryRaw`...`), que escapa los valores.', 'Use parameters: query("... WHERE id = $1", [id]), or your ORM\'s tagged template (sql`...`, $queryRaw`...`), which escapes the values.'),
  },
  {
    id: 'cors-any-origin-with-credentials',
    exts: JS_EXT,
    re: /origin\s*:\s*(['"]\*['"]|true\b)|Access-Control-Allow-Origin['"]?\s*[:,]\s*['"]\*['"]/i,
    fileIf: /credentials\s*:\s*true|Access-Control-Allow-Credentials['"]?\s*[:,]\s*['"]?true/i,
    severity: 'major',
    category: 'security',
    title: L('CORS abierto a cualquier sitio, con credenciales', 'CORS open to any site, with credentials'),
    explanation: L('Cualquier página de internet puede hacer pedidos a tu API usando la sesión de la persona que la visita.', 'Any page on the internet can call your API using the session of the person visiting it.'),
    fix: L('Poné la lista de dominios permitidos en origin, en lugar de "*" o true.', 'List the allowed domains in origin instead of "*" or true.'),
  },
  {
    id: 'insecure-random-secret',
    exts: JS_EXT,
    re: /\b\w*(token|secret|password|passwd|otp|nonce|session_?id|api_?key|salt|reset_?code|verification_?code|invite_?code)\w*\s*[:=][^;]*Math\.random\s*\(/i,
    severity: 'major',
    category: 'security',
    title: L('Math.random() para generar un token o clave', 'Math.random() used to make a token or key'),
    explanation: L('Math.random() es predecible: alguien puede adivinar los próximos valores y robar sesiones o resetear contraseñas.', 'Math.random() is predictable: someone can guess the next values and steal sessions or reset passwords.'),
    fix: L('Usá crypto.randomUUID() o crypto.getRandomValues() (en Node, crypto.randomBytes()).', 'Use crypto.randomUUID() or crypto.getRandomValues() (in Node, crypto.randomBytes()).'),
  },
  {
    id: 'jwt-secret-in-code',
    exts: JS_EXT,
    re: /\bjwt\.(sign|verify)\s*\([^)]*,\s*['"`][^'"`$]{4,}['"`]/,
    severity: 'major',
    category: 'security',
    title: L('El secreto de los JWT está escrito en el código', 'The JWT secret is written in the code'),
    explanation: L('Con ese texto cualquiera que vea el repo puede fabricar tokens válidos y entrar como cualquier usuario.', 'With that text anyone who sees the repo can forge valid tokens and log in as any user.'),
    fix: L('Leelo de una variable de entorno (process.env.JWT_SECRET) y cambialo, porque este ya quedó expuesto.', 'Read it from an environment variable (process.env.JWT_SECRET) and change it, because this one is already exposed.'),
  },
  {
    id: 'py-sql-injection',
    exts: PY_EXT,
    re: /\.(execute|executemany|raw)\s*\(\s*(f['"][^'"]*\b(SELECT|INSERT|UPDATE|DELETE)\b[^'"]*\{|['"][^'"]*\b(SELECT|INSERT|UPDATE|DELETE)\b[^'"]*['"]\s*(%|\+|\.format\())/i,
    severity: 'critical',
    category: 'security',
    title: L('Consulta SQL armada con variables (inyección SQL)', 'SQL query built with variables (SQL injection)'),
    explanation: L('Si alguna de esas variables viene del usuario, puede cambiar la consulta y leer o borrar datos que no le corresponden.', 'If any of those variables comes from the user, they can change the query and read or delete data that isn\'t theirs.'),
    fix: L('Pasá los valores como parámetros: cursor.execute("... WHERE id = %s", (id,)).', 'Pass the values as parameters: cursor.execute("... WHERE id = %s", (id,)).'),
  },
  {
    id: 'py-shell-injection',
    exts: PY_EXT,
    re: /\b(subprocess\.\w+|os\.system|os\.popen)\s*\(.*(f['"]|\+\s*\w|\.format\(|%\s*\w)|shell\s*=\s*True.*(f['"]|\+\s*\w|\.format\()/,
    severity: 'major',
    category: 'security',
    title: L('Un comando del sistema armado con variables', 'A system command built with variables'),
    explanation: L('Si alguna variable viene de afuera, alguien puede agregar sus propios comandos (por ejemplo "; rm -rf").', 'If a variable comes from outside, someone can append their own commands (for example "; rm -rf").'),
    fix: L('Pasá una lista de argumentos sin shell: subprocess.run(["programa", arg], check=True).', 'Pass a list of arguments without a shell: subprocess.run(["program", arg], check=True).'),
  },
  {
    id: 'py-unsafe-deserialize',
    exts: PY_EXT,
    re: /\b(pickle|cPickle|dill)\.loads?\s*\(|\byaml\.load\s*\((?![^)]*Loader\s*=\s*yaml\.(Safe|CSafe)Loader)(?![^)]*SafeLoader)/,
    severity: 'major',
    category: 'security',
    title: L('Se cargan datos con pickle o yaml.load', 'Data is loaded with pickle or yaml.load'),
    explanation: L('pickle y yaml.load pueden ejecutar código mientras leen. Si el archivo o el texto viene de afuera, alguien puede ejecutar lo que quiera.', 'pickle and yaml.load can run code while reading. If the file or text comes from outside, someone can run whatever they want.'),
    fix: L('Usá json, o yaml.safe_load() para YAML.', 'Use json, or yaml.safe_load() for YAML.'),
  },
  {
    id: 'py-debug-on',
    exts: PY_EXT,
    re: /\.run\s*\([^)]*debug\s*=\s*True/,
    severity: 'major',
    category: 'security',
    title: L('El servidor arranca con debug=True', 'The server starts with debug=True'),
    explanation: L('Con debug activado, un error muestra el código y deja ejecutar comandos desde el navegador (la consola de depuración).', 'With debug on, an error shows the code and lets anyone run commands from the browser (the debugger console).'),
    fix: L('Leelo de una variable de entorno y dejalo apagado en producción.', 'Read it from an environment variable and keep it off in production.'),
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
    if (r.pathIf && !r.pathIf.test(file.path)) continue;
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
      title: L('Tests que no comprueban nada', 'Tests that check nothing'),
      explanation: L('Los tests de este archivo no tienen ninguna verificación (expect / assert). Siempre van a pasar, aunque el código esté roto: dan una falsa sensación de seguridad.', 'The tests in this file have no checks at all (expect / assert). They always pass, even when the code is broken: a false sense of safety.'),
      fix: L('Agregá verificaciones reales del resultado, o pedile al agente que los rehaga comprobando el comportamiento.', 'Add real checks of the result, or ask the agent to redo them so they test the behavior.'),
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
      title: L('El archivo PHP se puede abrir directo desde el navegador', 'The PHP file can be opened directly from the browser'),
      explanation: L('Cualquiera puede entrar a la URL de este archivo sin pasar por WordPress. A veces eso muestra errores con rutas del servidor o ejecuta código a medias.', 'Anyone can open this file\'s URL without going through WordPress. Sometimes that shows errors with server paths or runs half the code.'),
      fix: L("Agregá al principio, después de <?php: defined('ABSPATH') || exit;", "Add at the top, after <?php: defined('ABSPATH') || exit;"),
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
