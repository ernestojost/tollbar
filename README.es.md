# tollbar

**Revisión de código antes de deployar, para los que shipean sin PR.** Especialmente útil cuando el código lo escribió una IA.

[English](README.md)

- **Gratis y sin servidor.** Corre en tu máquina o en tu GitHub, con la IA que ya tengas (tu Claude Code, cualquier API o un modelo local). El costo de la IA va a tu propia cuenta.
- **Primero reglas, después IA.** Las reglas fijas son instantáneas y no necesitan IA. Detectan:
  - claves filtradas y `.env` subidos;
  - inyección SQL, XSS y CSRF en PHP/WordPress;
  - paquetes npm que no existen;
  - código cortado por la IA ("// ... resto del código") y tests que no verifican nada.

  Después la IA revisa la lógica, y una segunda pasada intenta refutar cada hallazgo para que lleguen menos falsas alarmas.
- **Habla claro.** Explica cada problema en lenguaje simple y te da un **prompt listo para pegarle a tu agente**.
- **No depende de los PR.** Revisa lo que cambió desde el último deploy y puede frenarlo.

> tollbar habla español e inglés: sigue el idioma de tu sistema. Para forzar uno, poné `language: es` (o `en`) en `.tollbar.yml`, o usá `TOLLBAR_LANG`.

## Instalar

```bash
npm install -g @ernestojost/tollbar   # Node.js 20+ y git
tollbar setup               # 4 preguntas: dónde lo usás, con qué IA, cuándo revisa, idioma
tollbar review              # en cualquier repo
```

`tollbar setup` escribe tu configuración personal (`~/.tollbar/config.yml`) e instala en el repo donde estás los hooks que elijas. Lo podés volver a correr cuando quieras para cambiar algo: lo que tenés ahora aparece como respuesta por defecto. `tollbar status` muestra qué vale en el repo donde estás.

Para la IA necesitás alguna de estas cosas:
- Claude Code instalado y logueado (`claude`): tollbar lo usa solo, sin configurar nada;
- una API key;
- cualquier CLI de IA.

Si no hay ninguna, revisa solo con reglas.

**O dejá que lo instale tu agente.** Pegale esto a Claude Code:

> Instalá y configurá tollbar en esta PC siguiendo https://ernestojost.github.io/tollbar/setup.md y activalo en este repo.

El agente sigue [docs/setup.md](docs/setup.md). Deja todo local y pregunta antes de tocar un repo.

Sin preguntas (agentes, scripts): `tollbar setup --yes --profile work --ai claude-cli --hooks pre-push:ai,claude-stop:rules --lang es`. Con `--print` muestra lo que haría sin escribir nada; `tollbar setup --help` lista todas las opciones. Las API keys nunca van en la configuración: solo el nombre de la variable donde están.

## Uso

```bash
tollbar status                          # configuración, IA, hooks y deploy marcado en este repo
tollbar review                          # lo sin commitear, o si no hay, el último commit
tollbar review --since-deploy --gate major   # todo desde el último deploy; código 2 si hay algo grave
tollbar mark-deploy                     # después de deployar
tollbar review --base main              # una rama contra main
tollbar review --all                    # todo el proyecto (sitio heredado, primer día)
tollbar review --no-ai                  # solo reglas, instantáneo
tollbar init                            # crea .tollbar.yml
```

Como gate de deploy:

```bash
tollbar review --since-deploy --gate major || { echo "Deploy frenado"; exit 1; }
./deploy.sh && tollbar mark-deploy
```

## Elegir la IA (`.tollbar.yml`)

| `provider` | Qué usa | Qué hay que poner |
|---|---|---|
| `claude-cli` | Tu Claude Code, con tu suscripción o tu API key | `model: sonnet` (o `haiku` / `opus`) |
| `cli` | Cualquier comando que lea el prompt por stdin | `command: "gemini -p"`, `"codex exec"`, `"ollama run qwen2.5-coder"` |
| `anthropic` | API de Anthropic (SDK oficial) | `ANTHROPIC_API_KEY`; por defecto `claude-opus-5-5` |
| `openai` | API de OpenAI | `OPENAI_API_KEY` y `model` |
| `openrouter` | OpenRouter (cientos de modelos) | `OPENROUTER_API_KEY` y `model` |
| `gemini` | API de Google | `GEMINI_API_KEY` y `model` |
| `ollama` | Modelo local, gratis | `model`, con `ollama serve` corriendo |
| `openai-compatible` | DeepSeek, Groq y cualquier API compatible con OpenAI | `base_url`, `api_key_env` y `model` |
| `none` | Solo reglas | |

```yaml
ai:
  provider: anthropic
  model: claude-sonnet-5-5   # claude-opus-5-5 revisa mejor; claude-haiku-5-5 es el más barato
budget_usd_month: 5          # tope por mes; al llegar, revisa solo con reglas
```

**Costo:**
- Cada revisión muestra lo que costó y lo que llevás gastado en el mes.
- Con `budget_usd_month`, tollbar estima el costo antes de llamar a la IA y no se pasa del tope.
- Si usás un modelo que tollbar no conoce, poné su precio en `ai.price: { input, output }` (US$ por millón de tokens).

**Privacidad:**
- El código va solamente a la IA que elegiste, y las claves que detecta se ocultan antes de mandarlo.
- El `.tollbar.yml` de un repo no puede hacer que tollbar ejecute un comando, use otra URL o lea otra variable de clave para la IA. Eso solo vale en CI o después de `tollbar trust`, y si el archivo cambia hay que volver a confiar.
- Para validar paquetes se consulta npm, mandando solo el nombre del paquete. `--offline` lo desactiva.

## Con Claude Code: que el agente no diga "listo" con bugs

```bash
tollbar hook install          # en el repo, o en una carpeta con varios repos
tollbar hook install --ai     # también revisa la lógica (15-40 s por vez)
tollbar hook uninstall        # lo saca (los otros hooks quedan como estaban)
```

Cuando el agente termina una tarea, tollbar revisa lo que quedó sin commitear:
- si hay algo importante, se lo devuelve para que lo arregle antes de terminar;
- si no hay nada grave, no se nota: con solo reglas tarda menos de 2 s;
- bloquea una sola vez por tarea;
- las falsas alarmas las decidís vos, no el agente.

## En el trabajo: solo local, con el Claude de tu empresa

Si el GitHub de tu empresa no se puede conectar a herramientas de afuera, tollbar igual funciona. Corre en tu PC, sobre tu clon local, y nunca habla con GitHub.

```bash
tollbar setup                      # contestá "En la máquina del trabajo"
tollbar status                     # mirá qué quedó instalado
tollbar review --base origin/main  # lo que agrega tu rama, como la revisión de un PR
```

El perfil trabajo no agrega nada al repo:
- **Configuración:** en `~/.tollbar/config.yml`, fuera de todos los repos.
- **Antes de cada push:** un hook en `.git/hooks/pre-push`, que es de tu clon y nunca se commitea. Si el repo manda sus hooks a otra carpeta (`core.hooksPath`, por ejemplo husky), setup pregunta antes, y nunca pisa un hook que no sea de tollbar.
- **Cuando Claude Code termina:** el hook va en `.claude/settings.local.json`, y setup hace que git lo ignore (con `.git/info/exclude`, sin tocar `.gitignore`).
- **Los nombres de paquetes internos no salen:** `check_registry: false`, así los imports nunca se consultan en el npm público.
- **Las falsas alarmas** que marcás con `tollbar ignore` quedan dentro de `.git` (`learnings: local`), no en el repo.

Además:
- **IA:** con `provider: claude-cli`, tollbar usa tu Claude Code con la cuenta en la que estés logueado, también la de tu empresa.
  - Si Claude Code llega a Claude por Bedrock, Vertex, un gateway interno o un `apiKeyHelper` configurado en `~/.claude/settings.json`, tollbar le pasa esa configuración.
  - La configuración de la empresa (managed settings) siempre se aplica.
- **Para saltear la revisión una vez:** `git push --no-verify`.
- **Para sacarlo:** `tollbar hook uninstall --git` y `tollbar hook uninstall --local` sacan solo los hooks de tollbar.

## En GitHub

Copiá [examples/github-workflow.yml](examples/github-workflow.yml) a `.github/workflows/tollbar.yml` y cargá el secreto de tu IA.

**En un PR:**
- comenta en cada línea con problema, con una sugerencia de un clic cuando la IA sabe exactamente cómo arreglarlo;
- publica un único resumen que se actualiza en cada push;
- en cada push la IA mira solo lo nuevo;
- no repite comentarios, y cierra solo los hilos de lo que se arregló.

**En un push sin PR:** comenta en el commit.

**Siempre, aunque no tenga permisos de escritura:** deja anotaciones en el diff y el resumen del job.

Con `gate: major`, el job falla si hay algo grave. Si en la protección de la rama lo marcás como check requerido, frena el merge.

**Seguridad:**
- No corre con `pull_request_target`.
- En los PRs de forks no hay secretos, así que revisa solo con reglas.
- El contenido del diff es dato, nunca instrucción para la IA.

## Falsas alarmas: tollbar aprende

```bash
tollbar ignore 2 --reason "es a propósito: el id ya viene validado"
tollbar ignore 3 --rule --path "tools/**" --reason "scripts internos"
```

Cada aprendizaje se agrega a `.tollbar/learnings.md`, un archivo normal del repo que podés ver, editar, revertir y commitear. Lo anotado no se vuelve a marcar. Con `learnings: local` (el perfil trabajo), quedan en la carpeta `.git` de ese clon.

En GitHub alcanza con responder "falso positivo" o "ignorar" a un comentario de tollbar:
- tollbar commitea el aprendizaje en el branch del PR, contesta y cierra el hilo;
- solo cuenta la respuesta de alguien con permiso de escritura.

## El servidor contra git

```bash
tollbar drift --ssh root@mi-servidor --path /var/www/sitio --ignore package.json --strict
```

Por SSH compara el servidor con el último deploy y avisa de tres cosas:
- archivos editados a mano, que un deploy pisaría;
- archivos que faltan;
- archivos que no están en git: restos de deploys viejos, o archivos inyectados si el sitio fue hackeado.

## Avisos por Telegram

```bash
export TOLLBAR_TELEGRAM_TOKEN=123456:ABC...   # tu bot (@BotFather)
export TOLLBAR_TELEGRAM_CHAT=123456789
tollbar review --since-deploy --gate major --notify
```

## ¿Sirve? Medilo

```bash
tollbar stats              # de lo que marcó: cuánto se arregló y cuánto fue falsa alarma
tollbar eval --limit 10    # ¿habría visto tollbar los bugs que ya arreglaste?
```

**`eval`** usa tus propios commits "fix":
1. con `git blame` busca el commit que metió el bug;
2. lo revisa como si fuera nuevo;
3. se fija si tollbar marcó esas líneas.

Ojo: muchos "fix" arreglan diseño o textos, y eso ningún review lo ve.

## Reglas del proyecto

La IA lee y respeta `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.github/copilot-instructions.md` y `.tollbar/rules.md`.

## Desarrollo

```bash
npm install && npm run typecheck && npm test
TOLLBAR_DEBUG=debug.txt tollbar review    # guarda los prompts y las respuestas de la IA
```

Licencia MIT.
