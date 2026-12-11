import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILES, configTemplate, trustRepo, userConfigPath, userConfigTemplate } from './config.ts';
import { gitDir, markDeploy, repoRoot } from './git.ts';
import { appendHistory } from './history.ts';
import { renderJson, renderMarkdown, renderText } from './report.ts';
import { review, type ReviewResult } from './review.ts';
import { SEVERITIES, type Finding, type Severity } from './types.ts';
import { t } from './i18n.ts';
import { VERSION } from './version.ts';

const HELP = `tollbar ${VERSION}: revisión de código con tu propia IA, antes de deployar.

Uso:
  tollbar setup               Pregunta cómo lo vas a usar y lo deja andando (re-ejecutable)
  tollbar setup --yes --profile work --ai claude-cli --hooks pre-push:ai,claude-stop:rules
                              Lo mismo sin preguntas, para agentes y scripts (--print: solo muestra
                              lo que haría; tollbar setup --help: todas las opciones)
  tollbar status [--check]    Qué config, qué IA y qué hooks valen en este repo (--check prueba la IA)
  tollbar demo [--no-ai] [--keep]
                              Revisa un proyecto de ejemplo con 13 bugs plantados, en una carpeta
                              temporal (no toca tus repos): para ver qué encuentra
  tollbar review [opciones]   Revisa cambios (por defecto: lo sin commitear, o el último commit)
  tollbar mark-deploy         Marca el commit actual como deployado
  tollbar init                Crea .tollbar.yml con la configuración por defecto
  tollbar init --global       Crea tu configuración personal (~/.tollbar/config.yml) para todos los repos
  tollbar trust [--revoke]    Confiar en el .tollbar.yml de este repo (puede elegir otra IA, un comando o una URL)
  tollbar ignore <n> [--reason "por qué"] [--rule [--path glob]]
                              Falsa alarma: la anota en .tollbar/learnings.md y no se vuelve a marcar
                              (n = número en la última revisión; --rule = la regla entera en ese archivo o glob)
  tollbar github [--sarif <archivo>]
                              Dentro de GitHub Actions: revisa el PR o el push y publica los comentarios
                              (--sarif: además escribe los hallazgos para GitHub code scanning)
  tollbar hook install [--ai] [--local]
                              Engancha tollbar a Claude Code: revisa al terminar cada tarea y le
                              devuelve al agente lo que haya que arreglar (con --ai también compara
                              lo que le pediste con lo que cambió). En todos tus repos a la vez: el
                              plugin de Claude Code (claude plugin install tollbar@tollbar)
  tollbar hook install --codex | --cursor [--ai] [--global]
                              Lo mismo para Codex (.codex/hooks.json) o Cursor (.cursor/hooks.json);
                              --global: en ~/.codex o ~/.cursor, para todos tus proyectos
  tollbar hook install --git [--ai]
                              Revisa antes de cada git push y lo frena si hay algo grave
                              (sirve con cualquier remoto, sin conectarle nada)
  tollbar hook install --pre-commit
                              Revisa cada git commit con las reglas (menos de 1 s) y lo frena si hay
                              algo crítico, como una clave o un .env, antes de que quede en el historial
  tollbar hook install --agents [--ai] [--local] [--file CLAUDE.md] [--print]
                              Agrega a AGENTS.md un bloque que le pide al agente (Codex, Cursor, Copilot...)
                              correr tollbar antes de decir que terminó (--print: solo lo muestra)
  tollbar hook uninstall [--git | --pre-commit | --agents | --codex | --cursor] [--local | --global]
                              Saca el hook de tollbar (de Claude Code, el pre-push con --git, el pre-commit, el bloque de AGENTS.md, Codex o Cursor);
                              los hooks que no son de tollbar quedan como estaban
  tollbar stats              Cuántos hallazgos se arreglaron, cuántos fueron falsas alarmas
  tollbar eval [--limit 10] [--no-ai]
                              ¿Habría visto tollbar los bugs que arreglaste? (usa tus commits "fix")
  tollbar drift --ssh u@host --path /dir [--ref c] [--ignore glob] [--strict]
                              Compara el servidor contra el último deploy: archivos editados a mano,
                              faltantes o que no están en git (--strict sale con código 3 si hay
                              archivos editados a mano, que un deploy pisaría)

Qué revisar:
  --since-deploy              Todo lo que cambió desde el último "tollbar mark-deploy"
  --base <rama>               Cambios de esta rama contra <rama> (ej. main)
  --commit <sha>              Un commit puntual
  --uncommitted               Solo lo que todavía no commiteaste
  --staged                    Solo lo que está en el stage para el próximo commit (git add)
  --since <commit>            Todo lo posterior a <commit>, commiteado o no (ej. desde donde empezó una tarea)
  --all                       Todo el proyecto, como si fuera nuevo (auditoría de un proyecto heredado)

Opciones:
  --gate <nivel>              Sale con código 2 si hay algo de ese nivel o peor (critical|major|minor)
  --no-ai                     Solo reglas, sin IA
  --model <modelo>            Modelo para la IA (ej. haiku, sonnet, opus)
  --format <text|markdown|json|sarif>
                              sarif: para GitHub code scanning y otras herramientas
  --max-findings <n>          Cuántos hallazgos mostrar (por defecto 7)
  --min-severity <nivel>      Ocultar lo que esté debajo de este nivel
  --offline                   No consultar npm para validar paquetes
  --require-ai                Código 4 si la IA no revisó todo (falló, tope mensual, cambio muy grande)
  --task "<texto>"            Lo que se pidió: la IA marca además lo pedido que no se hizo y lo que se
                              cambió sin que nadie lo pida (revisá la tarea entera: --since <commit>)
  --task-file <ruta>          Lo mismo, leído de un archivo (- lo lee de la entrada de la terminal)
  --dry-run [--dump archivo]  Muestra qué se mandaría a la IA y a dónde, sin mandar nada
  --no-cache                  Volver a preguntarle a la IA aunque ya haya revisado ese mismo cambio
  --notify                    Mandar el resultado por Telegram (TOLLBAR_TELEGRAM_TOKEN y TOLLBAR_TELEGRAM_CHAT)
  --quiet                     Sin mensajes de progreso
  -h, --help / -v, --version

Códigos de salida: 0 ok · 1 error (status: algo no anda) · 2 bloqueado por --gate (setup: sin terminal
y sin --yes, no hizo nada) · 3 drift con --strict · 4 la IA no revisó todo (--require-ai)`;

const HELP_EN = `tollbar ${VERSION}: code review with your own AI, before you deploy.

Usage:
  tollbar setup               Asks how you'll use it and gets it working (run it again any time)
  tollbar setup --yes --profile work --ai claude-cli --hooks pre-push:ai,claude-stop:rules
                              The same with no questions, for agents and scripts (--print: only show
                              what it would do; tollbar setup --help: every option)
  tollbar status [--check]    Which settings, AI and hooks apply in this repo (--check tests the AI)
  tollbar demo [--no-ai] [--keep]
                              Review a sample project with 13 planted bugs, in a temporary folder
                              (your repos aren't touched): see what it catches
  tollbar review [options]    Review changes (default: uncommitted work, or the last commit)
  tollbar mark-deploy         Mark the current commit as deployed
  tollbar init                Write .tollbar.yml with the default settings
  tollbar init --global       Write your personal settings (~/.tollbar/config.yml) for every repo
  tollbar trust [--revoke]    Trust this repo's .tollbar.yml (it may pick another AI, a command or a URL)
  tollbar ignore <n> [--reason "why"] [--rule [--path glob]]
                              False alarm: record it in .tollbar/learnings.md so it isn't flagged again
                              (n = number in the last review; --rule = the whole rule in that file or glob)
  tollbar github [--sarif <file>]
                              Inside GitHub Actions: review the PR or push and post the comments
                              (--sarif: also write the findings for GitHub code scanning)
  tollbar hook install [--ai] [--local]
                              Hook tollbar into Claude Code: review when each task ends and hand
                              back to the agent whatever needs fixing (with --ai it also compares
                              what you asked with what changed). Every repo at once: the Claude
                              Code plugin (claude plugin install tollbar@tollbar)
  tollbar hook install --codex | --cursor [--ai] [--global]
                              The same for Codex (.codex/hooks.json) or Cursor (.cursor/hooks.json);
                              --global: in ~/.codex or ~/.cursor, for all your projects
  tollbar hook install --git [--ai]
                              Review before every git push and stop it if something is serious
                              (works with any remote, nothing to connect)
  tollbar hook install --pre-commit
                              Check every git commit with the rules (under 1 s) and stop it if something is
                              critical, like a key or a .env file, before it reaches the history
  tollbar hook install --agents [--ai] [--local] [--file CLAUDE.md] [--print]
                              Add a block to AGENTS.md that asks coding agents (Codex, Cursor, Copilot...)
                              to run tollbar before they say a task is done (--print: only show it)
  tollbar hook uninstall [--git | --pre-commit | --agents | --codex | --cursor] [--local | --global]
                              Remove tollbar's hook (Claude Code's, the pre-push one with --git, the pre-commit one, the AGENTS.md block, Codex's or Cursor's);
                              hooks that aren't tollbar's stay as they were
  tollbar stats              How many findings got fixed, how many were false alarms
  tollbar eval [--limit 10] [--no-ai]
                              Would tollbar have caught the bugs you fixed? (uses your "fix" commits)
  tollbar drift --ssh u@host --path /dir [--ref c] [--ignore glob] [--strict]
                              Compare the server with the last deploy: hand-edited, missing or
                              untracked files (--strict exits 3 on hand-edited files a deploy would overwrite)

What to review:
  --since-deploy              Everything since the last "tollbar mark-deploy"
  --base <branch>             This branch's changes against <branch> (e.g. main)
  --commit <sha>              One commit
  --uncommitted               Only what you haven't committed yet
  --staged                    Only what's staged for the next commit (git add)
  --since <commit>            Everything after <commit>, committed or not (e.g. where a task started)
  --all                       The whole project, as if it were new (audit of an inherited project)

Options:
  --gate <level>              Exit with code 2 if something of that level or worse shows up (critical|major|minor)
  --no-ai                     Rules only, no AI
  --model <model>             Model for the AI (e.g. haiku, sonnet, opus)
  --format <text|markdown|json|sarif>
                              sarif: for GitHub code scanning and other tools
  --max-findings <n>          How many findings to show (default 7)
  --min-severity <level>      Hide what is below this level
  --offline                   Don't query npm to validate packages
  --require-ai                Exit 4 if the AI didn't review everything (it failed, monthly cap, change too large)
  --task "<text>"             What was asked for: the AI also flags what was asked and not done, and what
                              was changed without anyone asking (review the whole task: --since <commit>)
  --task-file <path>          The same, read from a file (- reads it from the terminal input)
  --dry-run [--dump file]     Show what would be sent to the AI and where, and send nothing
  --no-cache                  Ask the AI again even if it already reviewed this exact change
  --notify                    Send the result to Telegram (TOLLBAR_TELEGRAM_TOKEN and TOLLBAR_TELEGRAM_CHAT)
  --quiet                     No progress messages
  -h, --help / -v, --version

Exit codes: 0 ok · 1 error (status: something is broken) · 2 blocked by --gate (setup: no terminal
and no --yes, nothing done) · 3 drift with --strict · 4 the AI didn't review everything (--require-ai)`;

const help = () => t(HELP, HELP_EN);

interface LastReview {
  findings: Finding[];
  hidden: Finding[];
}

function lastReviewPath(root: string): string {
  return join(gitDir(root), 'tollbar', 'last-review.json');
}

/** Keeps the last review so "tollbar ignore 3" can refer to a finding by its number. */
function saveLastReview(r: ReviewResult): void {
  try {
    const p = lastReviewPath(r.root);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ findings: r.findings, hidden: r.hidden } satisfies LastReview), 'utf8');
  } catch {}
}

function readLastReview(root: string): LastReview {
  try {
    return JSON.parse(readFileSync(lastReviewPath(root), 'utf8')) as LastReview;
  } catch {
    throw new Error(t('No hay una revisión anterior en este repo: corré "tollbar review" primero.', 'No previous review in this repo: run "tollbar review" first.'));
  }
}

function sev(v: string | undefined, flag: string): Severity | undefined {
  if (v === undefined) return undefined;
  if ((SEVERITIES as string[]).includes(v)) return v as Severity;
  throw new Error(t(`${flag} tiene que ser uno de: ${SEVERITIES.join(', ')}`, `${flag} must be one of: ${SEVERITIES.join(', ')}`));
}

/** `tollbar setup` has its own flags (--ai takes a provider there, while elsewhere it is a switch). */
async function setupCommand(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      yes: { type: 'boolean', short: 'y' },
      print: { type: 'boolean' },
      ask: { type: 'boolean' },
      check: { type: 'boolean' },
      profile: { type: 'string' },
      ai: { type: 'string' },
      model: { type: 'string' },
      'api-key-env': { type: 'string' },
      'base-url': { type: 'string' },
      command: { type: 'string' },
      hooks: { type: 'string' },
      local: { type: 'boolean' },
      lang: { type: 'string' },
      'allow-hooks-path': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const { runSetup, setupHelp } = await import('./setup.ts');
  if (values.help) {
    console.log(setupHelp());
    return 0;
  }
  return runSetup({
    cwd: process.cwd(),
    flags: values,
    interactive: Boolean(process.stdin.isTTY) || Boolean(values.ask),
    out: (line) => console.log(line),
  });
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'setup') return setupCommand(argv.slice(1));
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'since-deploy': { type: 'boolean' },
      base: { type: 'string' },
      commit: { type: 'string' },
      uncommitted: { type: 'boolean' },
      staged: { type: 'boolean' },
      since: { type: 'string' },
      'pre-commit': { type: 'boolean' },
      agents: { type: 'boolean' },
      codex: { type: 'boolean' },
      cursor: { type: 'boolean' },
      file: { type: 'string' },
      print: { type: 'boolean' },
      gate: { type: 'string' },
      'no-ai': { type: 'boolean' },
      model: { type: 'string' },
      format: { type: 'string', default: 'text' },
      sarif: { type: 'string' },
      'max-findings': { type: 'string' },
      'min-severity': { type: 'string' },
      offline: { type: 'boolean' },
      'require-ai': { type: 'boolean' },
      task: { type: 'string' },
      'task-file': { type: 'string' },
      transcript: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'no-cache': { type: 'boolean' },
      dump: { type: 'string' },
      notify: { type: 'boolean' },
      ssh: { type: 'string' },
      path: { type: 'string' },
      ref: { type: 'string' },
      strict: { type: 'boolean' },
      ignore: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      reason: { type: 'string' },
      rule: { type: 'boolean' },
      ai: { type: 'boolean' },
      local: { type: 'boolean' },
      git: { type: 'boolean' },
      global: { type: 'boolean' },
      revoke: { type: 'boolean' },
      limit: { type: 'string' },
      keep: { type: 'boolean' },
      check: { type: 'boolean' },
      json: { type: 'boolean' },
      quiet: { type: 'boolean', short: 'q' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });

  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  const cmd = positionals[0] ?? (values.help ? 'help' : 'review');
  if (values.help || cmd === 'help') {
    console.log(help());
    return 0;
  }

  const cwd = process.cwd();
  const format = values.format ?? 'text';
  if (!['text', 'markdown', 'json', 'sarif'].includes(format)) throw new Error(t('--format tiene que ser text, markdown, json o sarif', '--format must be text, markdown, json or sarif'));
  if (format === 'sarif' && cmd !== 'review') throw new Error(t('--format sarif es solo para tollbar review (en tollbar github: --sarif <archivo>)', '--format sarif only works with tollbar review (in tollbar github: --sarif <file>)'));

  if (cmd === 'status') {
    const { collectStatus, renderStatus } = await import('./status.ts');
    const s = await collectStatus(cwd, { version: VERSION, check: Boolean(values.check) });
    console.log(values.json || format === 'json' ? JSON.stringify(s, null, 2) : renderStatus(s));
    return s.problems.length ? 1 : 0;
  }

  if (cmd === 'demo') {
    const { demoIntro, demoJson, renderDemo, rulesLine, runDemo } = await import('./demo.ts');
    const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
    const text = format !== 'json';
    if (text) console.log(demoIntro().join('\n') + '\n');
    const d = await runDemo({
      ai: !values['no-ai'],
      model: values.model,
      checkRegistry: values.offline ? false : undefined,
      keep: values.keep,
      onRules: text ? (rules, planted, aiNext) => console.log(rulesLine(rules, planted, aiNext)) : undefined,
      onProgress:
        text && !values.quiet
          ? (m) => process.stderr.write(process.stderr.isTTY && !process.env.NO_COLOR ? `\x1b[2m${m}\x1b[0m\n` : `${m}\n`)
          : undefined,
    });
    console.log(text ? renderDemo(d, color) : demoJson(d));
    return 0;
  }

  if (cmd === 'mark-deploy') {
    const sha = markDeploy(repoRoot(cwd));
    console.log(t(`Deploy marcado en ${sha}. La próxima vez: tollbar review --since-deploy`, `Deploy marked at ${sha}. Next time: tollbar review --since-deploy`));
    return 0;
  }

  if (cmd === 'trust') {
    const root = repoRoot(cwd);
    const r = trustRepo(root, Boolean(values.revoke));
    if (values.revoke) {
      console.log(r.changed ? t('Listo: este repo ya no es de confianza.', 'Done: this repo is no longer trusted.') : t('Este repo no estaba marcado como confiable.', 'This repo was not marked as trusted.'));
      return 0;
    }
    if (!r.file) {
      console.error(t('Este repo no tiene .tollbar.yml: no hay nada que confiar.', 'This repo has no .tollbar.yml: nothing to trust.'));
      return 1;
    }
    console.log(
      t(
        `Confío en el ${r.file} de este repo tal como está ahora. Si cambia, te lo vuelvo a preguntar.`,
        `Trusting this repo's ${r.file} as it is now. If it changes, you'll be asked again.`,
      ),
    );
    return 0;
  }

  if (cmd === 'init' && values.global) {
    const path = userConfigPath();
    if (existsSync(path)) {
      console.error(t(`Ya existe ${path}; no lo toco.`, `${path} already exists; leaving it alone.`));
      return 1;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, userConfigTemplate(), 'utf8');
    console.log(t(`Creado ${path}: vale para todos tus repos (lo que diga el .tollbar.yml de un repo tiene prioridad).`, `Created ${path}: it applies to all your repos (a repo's own .tollbar.yml wins).`));
    return 0;
  }

  if (cmd === 'init') {
    const root = repoRoot(cwd);
    const existing = CONFIG_FILES.find((f) => existsSync(join(root, f)));
    if (existing) {
      console.error(t(`Ya existe ${existing}; no lo toco.`, `${existing} already exists; leaving it alone.`));
      return 1;
    }
    writeFileSync(join(root, '.tollbar.yml'), configTemplate(), 'utf8');
    console.log(t('Creado .tollbar.yml', 'Created .tollbar.yml'));
    return 0;
  }

  if (cmd === 'hook') {
    const sub = positionals[1];
    const { agentHookIn, agentHooksPath, agentsBlock, claudeHookIn, claudeSettingsPath, claudeStop, installAgentHook, installAgents, installGitHook, installHook, preCommit, prePush, uninstallAgentHook, uninstallAgents, uninstallGitHook, uninstallHook } = await import('./hook.ts');
    const agentsFile = values.file ? resolve(cwd, values.file) : undefined;
    const target = values.codex ? 'codex' : values.cursor ? 'cursor' : undefined;
    if (target && (sub === 'install' || sub === 'uninstall')) {
      const name = target === 'codex' ? 'Codex' : 'Cursor';
      const global = Boolean(values.global);
      if (sub === 'uninstall') {
        const r = uninstallAgentHook(target, cwd, { global });
        if (r.deleted) console.log(t(`Saqué los hooks de tollbar y ${r.path} quedó vacío, así que lo borré.`, `Removed tollbar's hooks; ${r.path} was left empty, so it was deleted.`));
        else if (r.removed) console.log(t(`Saqué los hooks de tollbar de ${r.path}. Los otros hooks quedan como estaban.`, `Removed tollbar's hooks from ${r.path}. Other hooks stay as they were.`));
        else {
          console.log(t(`No hay hook de tollbar en ${r.path}.`, `There is no tollbar hook in ${r.path}.`));
          const other = agentHooksPath(target, cwd, !global);
          if (agentHookIn(target, other)) console.log(t(`Está en ${other}: tollbar hook uninstall --${target}${global ? '' : ' --global'}`, `It is in ${other}: tollbar hook uninstall --${target}${global ? '' : ' --global'}`));
        }
        return 0;
      }
      const r = installAgentHook(target, cwd, { ai: Boolean(values.ai), global });
      const where = global ? t('en todos tus proyectos', 'in every project') : t('en este proyecto', 'in this project');
      const trust =
        target === 'codex'
          ? t(
              '\nCodex pide revisar y aprobar cada hook nuevo antes de correrlo: abrí /hooks en Codex (o Settings > Hooks en la app) y aprobá los de tollbar.' +
                (global ? '' : ' Los hooks de un proyecto solo corren si el proyecto es de confianza para Codex.'),
              '\nCodex asks you to review and trust each new hook before it runs: open /hooks in Codex (or Settings > Hooks in the app) and trust tollbar\'s.' +
                (global ? '' : " A project's hooks only run when Codex trusts the project."),
            )
          : t(
              '\nCursor lo toma solo (si no, reiniciá Cursor). Lo devuelve al agente como mensaje nuevo, a lo sumo una vez por tarea.',
              '\nCursor picks it up by itself (restart Cursor if it does not). Findings go back to the agent as a new message, at most once per task.',
            );
      console.log(
        t(
          `${r.replaced ? 'Actualizado' : 'Agregado'} el hook de ${name} en ${r.path}:\n  ${r.command}\n\n` +
            `Desde ahora, cuando ${name} termine una tarea ${where}, tollbar revisa los cambios y, si hay algo importante, se los devuelve al agente para que los arregle antes de decir "listo".` +
            trust +
            (values.ai ? '' : '\nCon --ai también revisa la lógica con tu IA (tarda más: 15-40 s por vez).'),
          `${r.replaced ? 'Updated' : 'Added'} the ${name} hook in ${r.path}:\n  ${r.command}\n\n` +
            `From now on, when ${name} finishes a task ${where}, tollbar reviews the changes and, if something is serious, hands it back to the agent to fix before saying "done".` +
            trust +
            (values.ai ? '' : '\nWith --ai it also reviews the logic with your AI (slower: 15-40 s each time).'),
        ),
      );
      return 0;
    }
    if (sub === 'uninstall' && values.agents) {
      const r = uninstallAgents(cwd, agentsFile);
      if (r.deleted) console.log(t(`Saqué el bloque de tollbar y ${r.path} quedó vacío, así que lo borré.`, `Removed tollbar's block; ${r.path} was left empty, so it was deleted.`));
      else if (r.removed) console.log(t(`Saqué el bloque de tollbar de ${r.path}. El resto del archivo queda como estaba.`, `Removed tollbar's block from ${r.path}. The rest of the file stays as it was.`));
      else console.log(t(`No hay bloque de tollbar en ${r.path}.`, `There is no tollbar block in ${r.path}.`));
      return 0;
    }
    if (sub === 'install' && values.agents) {
      if (values.print) {
        console.log(agentsBlock(Boolean(values.ai)));
        return 0;
      }
      const r = installAgents(cwd, { ai: Boolean(values.ai), file: agentsFile, local: Boolean(values.local) });
      const ignored = r.excluded ? t(' (git lo ignora: .git/info/exclude)', ' (git ignores it: .git/info/exclude)') : '';
      const what = r.replaced
        ? t(`Actualizado el bloque de tollbar en ${r.path}`, `Updated tollbar's block in ${r.path}`)
        : r.created
          ? t(`Creado ${r.path} con el bloque de tollbar`, `Created ${r.path} with tollbar's block`)
          : t(`Agregado el bloque de tollbar en ${r.path}`, `Added tollbar's block to ${r.path}`);
      console.log(
        t(
          `${what}${ignored}.\n\n` +
            `Los agentes que leen ese archivo (Codex, Cursor, Copilot, Gemini CLI y otros) van a correr tollbar antes de decir que terminaron, y a arreglar lo grave.` +
            ` Es una instrucción que el agente sigue, no algo que tollbar pueda forzar: para Claude Code está tollbar hook install, y para todos, los hooks de git.` +
            (values.ai ? '' : '\nCon --ai también les pide revisar la lógica con tu IA (tarda más: 15-40 s por vez).'),
          `${what}${ignored}.\n\n` +
            `Agents that read that file (Codex, Cursor, Copilot, Gemini CLI and others) will run tollbar before saying they are done, and fix what is serious.` +
            ` It is an instruction the agent follows, not something tollbar can enforce: for Claude Code there is tollbar hook install, and for everyone, the git hooks.` +
            (values.ai ? '' : '\nWith --ai it also asks them to review the logic with your AI (slower: 15-40 s each time).'),
        ),
      );
      return 0;
    }
    if (sub === 'uninstall' && values['pre-commit']) {
      const r = uninstallGitHook(cwd, 'pre-commit');
      if (r.removed) console.log(t(`Saqué el hook pre-commit de tollbar (${r.path}). Los commits ya no pasan por tollbar.`, `Removed tollbar's pre-commit hook (${r.path}). Commits no longer go through tollbar.`));
      else if (r.foreign) {
        console.log(t(`El hook pre-commit de ${r.path} no es de tollbar: no lo toco.`, `The pre-commit hook in ${r.path} isn't tollbar's: leaving it alone.`));
        if (r.manual) console.log(t('Tiene una línea que llama a tollbar: si no la querés, sacala a mano.', "It has a line that calls tollbar: remove it by hand if you don't want it."));
      } else console.log(t('No hay hook pre-commit de tollbar en este repo.', 'There is no tollbar pre-commit hook in this repo.'));
      return 0;
    }
    if (sub === 'uninstall' && values.git) {
      const r = uninstallGitHook(cwd);
      if (r.removed) console.log(t(`Saqué el hook pre-push de tollbar (${r.path}). Los push ya no pasan por tollbar.`, `Removed tollbar's pre-push hook (${r.path}). Pushes no longer go through tollbar.`));
      else if (r.foreign) {
        console.log(t(`El hook pre-push de ${r.path} no es de tollbar: no lo toco.`, `The pre-push hook in ${r.path} isn't tollbar's: leaving it alone.`));
        if (r.manual) console.log(t('Tiene una línea que llama a tollbar: si no la querés, sacala a mano.', 'It has a line that calls tollbar: remove it by hand if you don\'t want it.'));
      } else console.log(t('No hay hook pre-push de tollbar en este repo.', 'There is no tollbar pre-push hook in this repo.'));
      return 0;
    }
    if (sub === 'uninstall') {
      const local = Boolean(values.local);
      const r = uninstallHook(cwd, { local });
      if (r.removed) {
        console.log(
          r.deleted
            ? t(`Saqué el hook Stop de tollbar y ${r.path} quedó vacío, así que lo borré.`, `Removed tollbar's Stop hook; ${r.path} was left empty, so it was deleted.`)
            : t(`Saqué el hook Stop de tollbar de ${r.path}. Los otros hooks y opciones quedan como estaban.`, `Removed tollbar's Stop hook from ${r.path}. Other hooks and settings stay as they were.`),
        );
        return 0;
      }
      console.log(t(`No hay hook de tollbar en ${r.path}.`, `There is no tollbar hook in ${r.path}.`));
      const other = claudeSettingsPath(cwd, !local);
      if (claudeHookIn(other)) console.log(t(`Está en ${other}: tollbar hook uninstall${local ? '' : ' --local'}`, `It is in ${other}: tollbar hook uninstall${local ? '' : ' --local'}`));
      return 0;
    }
    if (sub === 'install' && values['pre-commit']) {
      const r = installGitHook(cwd, { ai: Boolean(values.ai), hook: 'pre-commit' });
      console.log(
        t(
          `${r.replaced ? 'Actualizado' : 'Agregado'} el hook pre-commit en ${r.path}.

` +
            `Desde ahora, cada git commit de este repo pasa por tollbar (solo reglas, menos de un segundo): si lo que vas a commitear tiene algo crítico,` +
            ` como una clave o un .env, el commit se frena antes de que quede en el historial. Lo demás lo avisa sin frenar.` +
            ` Para saltearlo una vez: git commit --no-verify.`,
          `${r.replaced ? 'Updated' : 'Added'} the pre-commit hook in ${r.path}.

` +
            `From now on, every git commit in this repo goes through tollbar (rules only, under a second): if what you are committing has something critical,` +
            ` like a key or a .env file, the commit stops before it reaches the history. Anything else is shown without stopping it.` +
            ` To skip it once: git commit --no-verify.`,
        ),
      );
      return 0;
    }
    if (sub === 'install' && values.git) {
      const r = installGitHook(cwd, { ai: Boolean(values.ai) });
      console.log(
        t(
          `${r.replaced ? 'Actualizado' : 'Agregado'} el hook pre-push en ${r.path}.\n\n` +
            `Desde ahora, cada git push de este repo pasa por tollbar: si encuentra algo grave en lo que vas a subir, frena el push.` +
            ` Para saltearlo una vez: git push --no-verify.` +
            (values.ai ? '' : '\nCon --ai también revisa la lógica con tu IA (tarda más: 15-40 s por push).'),
          `${r.replaced ? 'Updated' : 'Added'} the pre-push hook in ${r.path}.\n\n` +
            `From now on, every git push from this repo goes through tollbar: if what you are about to push has something serious, the push stops.` +
            ` To skip it once: git push --no-verify.` +
            (values.ai ? '' : '\nWith --ai it also reviews the logic with your AI (slower: 15-40 s per push).'),
        ),
      );
      return 0;
    }
    if (sub === 'pre-commit') {
      if (process.env.TOLLBAR_INNER) return 0;
      const r = await preCommit({ cwd, ai: Boolean(values.ai), gate: sev(values.gate, '--gate') ?? 'critical' });
      if (r.result) saveLastReview(r.result);
      return r.blocked ? 1 : 0;
    }
    if (sub === 'pre-push') {
      let raw = '';
      for await (const chunk of process.stdin) raw += chunk;
      const { blocked, results } = await prePush(raw, { cwd, ai: Boolean(values.ai), gate: sev(values.gate, '--gate') ?? 'major', remote: positionals[2] });
      if (results.length) saveLastReview(results[results.length - 1]);
      return blocked ? 1 : 0;
    }
    if (sub === 'install') {
      const r = installHook(cwd, { ai: Boolean(values.ai), local: Boolean(values.local) });
      console.log(
        t(
          `${r.replaced ? 'Actualizado' : 'Agregado'} el hook Stop en ${r.path}:\n  ${r.command}\n\n` +
            `Desde ahora, cuando Claude Code termine una tarea en este repo, tollbar revisa el trabajo de la sesión (lo que commiteó y lo que quedó sin commitear)` +
            ` y, si hay algo importante, se lo devuelve para que lo arregle antes de decir "listo".` +
            (values.ai
              ? '\nTambién compara lo que le pediste al agente con lo que cambió: lo pedido y no hecho vuelve al agente; lo que cambió sin que nadie lo pida te llega a vos.'
              : '\nCon --ai también revisa la lógica y compara lo que le pediste al agente con lo que cambió (tarda más: 15-40 s por vez).'),
          `${r.replaced ? 'Updated' : 'Added'} the Stop hook in ${r.path}:\n  ${r.command}\n\n` +
            `From now on, when Claude Code finishes a task here, tollbar reviews the session's work (what the agent committed and what's left uncommitted)` +
            ` and, if something is serious, hands it back so the agent fixes it before saying "done".` +
            (values.ai
              ? '\nIt also compares what you asked the agent with what it changed: what was asked and not done goes back to the agent; what changed without anyone asking is shown to you.'
              : '\nWith --ai it also reviews the logic and compares what you asked the agent with what it changed (slower: 15-40 s each time).'),
        ),
      );
      const { pluginEnabled, readPluginBeat } = await import('./plugin.ts');
      if (pluginEnabled(cwd)?.enabled) {
        const mode = readPluginBeat()?.ai ? t('con IA', 'with AI') : t('solo reglas', 'rules only');
        console.log(
          t(
            `\nEl plugin de tollbar ya revisa todos tus repos (${mode}). En esta carpeta manda este hook; el plugin se hace a un lado acá.`,
            `\nThe tollbar plugin already reviews every repo (${mode}). This hook takes over in this folder; the plugin steps aside here.`,
          ),
        );
      }
      return 0;
    }
    if (sub === 'session-start') {
      // Claude Code adds anything printed here to the agent's context: this must stay silent.
      if (process.env.TOLLBAR_INNER) return 0;
      let raw = '';
      for await (const chunk of process.stdin) raw += chunk;
      try {
        const { pluginCall, writePluginBeat } = await import('./plugin.ts');
        const call = pluginCall();
        if (call) writePluginBeat(call); // lets the plugin see this CLI knows about it
      } catch {
        // never get in the way of starting a session
      }
      try {
        const { sessionStart } = await import('./session.ts');
        sessionStart(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        // never get in the way of starting a session
      }
      return 0;
    }
    if (sub === 'claude-stop') {
      if (process.env.TOLLBAR_INNER) return 0; // tollbar's own call to claude: never review it
      let raw = '';
      for await (const chunk of process.stdin) raw += chunk;
      let input = {};
      try {
        input = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        // malformed input from the caller: behave as if nothing was sent
      }
      if (process.env.TOLLBAR_HOOK_LOG) {
        try {
          writeFileSync(process.env.TOLLBAR_HOOK_LOG, `${new Date().toISOString()} ${raw.trim()}\n`, { flag: 'a' });
        } catch {}
      }
      const { pluginCall, settingsHookFor } = await import('./plugin.ts');
      const call = pluginCall();
      // Started by the plugin: a hook in this folder's settings is the explicit choice here, and it runs too.
      if (call && settingsHookFor(process.env.CLAUDE_PROJECT_DIR || (input as { cwd?: string }).cwd || cwd)) return 0;
      const d = await claudeStop(input, {
        ai: Boolean(values.ai),
        gate: sev(values.gate, '--gate') ?? 'major',
        // The plugin runs in every repo, even before setup: without personal settings, no npm lookups.
        checkRegistry: call && !existsSync(userConfigPath()) ? false : undefined,
      });
      for (const r of d.saved ?? (d.result ? [d.result] : [])) saveLastReview(r);
      // reason goes to the agent; systemMessage is shown to the person (changes nobody asked for).
      // Cursor's own hooks read followup_message (it also maps decision/reason for hooks written for Claude Code).
      const { agentOf } = await import('./stopinput.ts');
      const cursor = agentOf(input) === 'cursor';
      const out = {
        ...(d.block ? { decision: 'block', reason: d.reason, ...(cursor ? { followup_message: d.reason } : {}) } : {}),
        ...(d.notice ? { systemMessage: d.notice } : {}),
      };
      if (Object.keys(out).length) process.stdout.write(JSON.stringify(out) + '\n');
      return 0;
    }
    throw new Error(
      t(
        'Uso: tollbar hook install [--ai] [--local]  ·  tollbar hook install --git | --pre-commit | --agents | --codex | --cursor [--ai]  ·  tollbar hook uninstall [--git | --pre-commit | --agents | --codex | --cursor] [--local | --global]',
        'Usage: tollbar hook install [--ai] [--local]  ·  tollbar hook install --git | --pre-commit | --agents | --codex | --cursor [--ai]  ·  tollbar hook uninstall [--git | --pre-commit | --agents | --codex | --cursor] [--local | --global]',
      ),
    );
  }

  if (cmd === 'stats') {
    const { computeStats, renderStats } = await import('./stats.ts');
    const s = computeStats(cwd);
    console.log(format === 'json' ? JSON.stringify(s, null, 2) : renderStats(s));
    return 0;
  }

  if (cmd === 'eval') {
    const { runEval, renderEval } = await import('./eval.ts');
    const limit = values.limit ? Number(values.limit) : 10;
    const ai = !values['no-ai'];
    const r = await runEval({ cwd, limit, ai, model: values.model, onProgress: values.quiet ? undefined : (m) => console.error(m) });
    console.log(format === 'json' ? JSON.stringify(r, null, 2) : renderEval(r, ai));
    return 0;
  }

  if (cmd === 'ignore') {
    const target = positionals[1];
    if (!target) throw new Error(t('Uso: tollbar ignore <número o id> [--reason "por qué"] [--rule [--path glob]]', 'Usage: tollbar ignore <number or id> [--reason "why"] [--rule [--path glob]]'));
    const root = repoRoot(cwd);
    const last = readLastReview(root);
    const pool = [...last.findings, ...last.hidden];
    const f = /^\d+$/.test(target) ? last.findings[Number(target) - 1] : pool.find((x) => x.id.startsWith(target));
    if (!f) throw new Error(t(`No encuentro el hallazgo "${target}" en la última revisión (${last.findings.length} hallazgos).`, `Finding "${target}" not found in the last review (${last.findings.length} findings).`));
    const { addLearning, findingEntry, ruleEntry } = await import('./learnings.ts');
    const { loadConfig } = await import('./config.ts');
    const cfg = loadConfig(root);
    const file = cfg.learningsFile;
    let entry: string;
    if (values.rule) {
      if (!f.rule) throw new Error(t('Ese hallazgo es de la IA, no de una regla: sacá --rule para ignorar solo ese caso.', 'That finding comes from the AI, not a rule: drop --rule to ignore just that case.'));
      entry = ruleEntry(f.rule, values.path ?? f.file, values.reason ?? '');
    } else entry = findingEntry(f, values.reason ?? '');
    addLearning(root, file, entry);
    if (cfg.learningsLocal) console.log(t(`Anotado en ${file} (solo en este clon, dentro de .git: no se commitea):\n${entry}`, `Recorded in ${file} (this clone only, inside .git: never committed):\n${entry}`));
    else console.log(t(`Anotado en ${file}:\n${entry}\n\nCommitealo para que valga también en GitHub y para el resto del equipo.`, `Recorded in ${file}:\n${entry}\n\nCommit it so it also applies on GitHub and for the rest of the team.`));
    return 0;
  }

  if (cmd === 'drift') {
    if (!values.ssh || !values.path) throw new Error(t('Uso: tollbar drift --ssh usuario@servidor --path /ruta/en/el/servidor [--ref commit] [--strict]', 'Usage: tollbar drift --ssh user@server --path /path/on/the/server [--ref commit] [--strict]'));
    const { drift, renderDrift, unmangleRemotePath } = await import('./drift.ts');
    const remotePath = unmangleRemotePath(values.path);
    const r = drift({ cwd, ssh: values.ssh, path: remotePath, ref: values.ref, ignore: values.ignore });
    if (format === 'json') console.log(JSON.stringify(r, null, 2));
    else console.log(renderDrift(r, values.ssh, remotePath));
    // Only hand-edited files block: a deploy would overwrite them. Missing and extra files are informational.
    return values.strict && r.modified.length ? 3 : 0;
  }

  if (cmd === 'github') {
    const { runGithub } = await import('./github.ts');
    const outcome = await runGithub({
      cwd,
      ai: !values['no-ai'],
      gate: values.gate === 'none' ? 'none' : sev(values.gate, '--gate'),
      model: values.model,
      maxFindings: values['max-findings'] ? Number(values['max-findings']) : undefined,
      minSeverity: sev(values['min-severity'], '--min-severity'),
      checkRegistry: values.offline ? false : undefined,
      onProgress: values.quiet ? undefined : (m) => console.error(m),
      fullPr: Boolean(values.sarif),
    });
    if (values.sarif && outcome.result) {
      const { renderSarif } = await import('./sarif.ts');
      mkdirSync(dirname(resolve(values.sarif)), { recursive: true });
      writeFileSync(values.sarif, renderSarif(outcome.result, VERSION) + '\n', 'utf8');
    }
    if (outcome.learned) console.error(t(`Aprendizaje anotado en ${outcome.learned.file}: ${outcome.learned.entry}`, `Learning recorded in ${outcome.learned.file}: ${outcome.learned.entry}`));
    const r = outcome.result;
    if (r) {
      console.error(renderText(r, false));
      const p = outcome.posted;
      console.error(
        t(
          `GitHub: ${p.reviewComments} comentarios nuevos · ${p.resolved} hilos resueltos · resumen ${p.summary === 'none' ? 'no publicado' : p.summary === 'created' ? 'creado' : 'actualizado'}${p.commitComment ? ' · comentario en el commit' : ''}`,
          `GitHub: ${p.reviewComments} new comments · ${p.resolved} threads resolved · summary ${p.summary === 'none' ? 'not posted' : p.summary}${p.commitComment ? ' · commit comment' : ''}`,
        ),
      );
    }
    return r?.blocked ? 2 : 0;
  }

  if (cmd !== 'review') {
    console.error(t(`Comando desconocido: ${cmd}\n\n${help()}`, `Unknown command: ${cmd}\n\n${help()}`));
    return 1;
  }

  const gateRaw = values.gate;
  const showProgress = !values.quiet && format === 'text';

  // What was asked, to compare with the change: --task, --task-file, or a Claude Code transcript
  // (--transcript: to audit what the hook would send, or to measure it on real sessions).
  let request: import('./request.ts').RequestInput | undefined;
  const sources = [values.task, values['task-file'], values.transcript].filter((x) => x !== undefined);
  if (sources.length > 1) throw new Error(t('Usá una sola: --task, --task-file o --transcript.', 'Use only one of --task, --task-file or --transcript.'));
  if (sources.length) {
    if (values.all) throw new Error(t('--task no va con --all: una auditoría no tiene un pedido con qué comparar.', '--task does not go with --all: an audit has no request to compare with.'));
    const { requestFromTask, requestFromTranscript } = await import('./request.ts');
    if (values.transcript !== undefined) {
      if (!existsSync(values.transcript)) throw new Error(t(`No existe ${values.transcript}.`, `${values.transcript} does not exist.`));
      // Every message read counts as current: the range given (--since) is the whole task.
      request = requestFromTranscript({ transcript_path: resolve(values.transcript) }, { startedAt: 0, repos: {}, handedBack: [] }, { repos: 1, root: repoRoot(cwd) });
      if (!request) throw new Error(t('No encontré mensajes escritos por una persona en ese archivo.', 'No messages typed by a person found in that file.'));
    } else {
      let text = values.task;
      if (text === undefined) {
        const file = values['task-file']!;
        if (file === '-') {
          text = '';
          for await (const chunk of process.stdin) text += chunk;
        } else text = readFileSync(file, 'utf8');
      }
      request = requestFromTask(text, values.task !== undefined ? 'task' : 'task-file');
      if (!request) throw new Error(t('El pedido está vacío.', 'The request is empty.'));
    }
  }

  const result = await review({
    cwd,
    sinceDeploy: values['since-deploy'],
    base: values.base,
    commit: values.commit,
    uncommitted: values.uncommitted,
    staged: values.staged,
    since: values.since,
    all: values.all,
    ai: !values['no-ai'],
    gate: gateRaw === 'none' ? 'none' : sev(gateRaw, '--gate'),
    model: values.model,
    maxFindings: values['max-findings'] ? Number(values['max-findings']) : undefined,
    minSeverity: sev(values['min-severity'], '--min-severity'),
    checkRegistry: values.offline ? false : undefined,
    requireAi: values['require-ai'] ? true : undefined,
    dryRun: values['dry-run'] || undefined,
    cache: values['no-cache'] ? false : undefined,
    dumpFile: values['dry-run'] ? values.dump : undefined,
    request,
    onProgress: showProgress
      ? (m) => process.stderr.write(process.stderr.isTTY && !process.env.NO_COLOR ? `\x1b[2m${m}\x1b[0m\n` : `${m}\n`)
      : undefined,
  });

  saveLastReview(result);
  appendHistory(result, 'cli');
  if (format === 'json') console.log(renderJson(result));
  else if (format === 'sarif') console.log((await import('./sarif.ts')).renderSarif(result, VERSION));
  else if (format === 'markdown') console.log(renderMarkdown(result));
  else {
    const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
    console.log(renderText(result, color));
    // No personal or repo settings yet (likely the first run): point at the guided setup, in a terminal only.
    if (process.stdout.isTTY && !result.config.source) {
      console.log(color ? `\x1b[2m${t('¿Primera vez? tollbar setup lo deja andando.', 'First time? tollbar setup gets it working.')}\x1b[0m` : t('¿Primera vez? tollbar setup lo deja andando.', 'First time? tollbar setup gets it working.'));
    }
  }

  if (values.notify) {
    const { sendTelegram, telegramText } = await import('./notify.ts');
    const project = result.root.split(/[\\/]/).pop() ?? 'repo';
    const err = await sendTelegram(telegramText(result, project));
    if (err) console.error(t(`Aviso: no se mandó el mensaje de Telegram (${err}).`, `Warning: the Telegram message was not sent (${err}).`));
  }

  return result.blocked ? 2 : result.aiMissing ? 4 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: Error) => {
    console.error(`tollbar: ${err.message}`);
    process.exitCode = 1;
  },
);
