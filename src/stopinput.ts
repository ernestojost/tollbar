import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

/**
 * One shape for the "agent is about to finish" hook, whoever sends it. Claude Code and Codex send
 * the same fields (session_id, cwd, stop_hook_active, transcript_path); Cursor sends its own
 * (conversation_id, workspace_roots, loop_count, status) and also runs hooks written for Claude Code.
 * Docs: https://code.claude.com/docs/en/hooks · https://developers.openai.com/codex/hooks · https://cursor.com/docs/hooks
 */
export interface StopInput {
  cwd?: string;
  session_id?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
  /** The session's conversation (JSONL): what the person asked, and what the agent changed. */
  transcript_path?: string | null;
  /** The agent's final message: the transcript may not have it yet when Stop fires. */
  last_assistant_message?: string | null;
  background_tasks?: unknown[];
  permission_mode?: string;
  /** Codex: the turn that is ending. */
  turn_id?: string;
  /** Cursor: the conversation (its session id), the folders open, and how the loop ended. */
  conversation_id?: string;
  generation_id?: string;
  workspace_roots?: string[];
  cursor_version?: string;
  status?: string;
  /** Cursor: how many times a stop hook already sent the agent back in this conversation. */
  loop_count?: number;
}

export type Agent = 'claude' | 'codex' | 'cursor' | 'unknown';

export interface StopContext {
  agent: Agent;
  /** Where tollbar keeps this session's memory and lock. undefined: nothing identifies the session. */
  sessionId?: string;
  /** true: the agent sent no id; it was made from the transcript path. */
  derivedId: boolean;
  cwd: string;
  /** The agent already went back to work once because of a Stop hook: let it stop now. */
  loop: boolean;
  status: 'completed' | 'aborted' | 'error';
  transcriptPath?: string;
  /** Same text for two runs of the same stop (two hooks), different for the next turn. undefined: can't tell. */
  turnKey?: string;
}

const STATUSES = new Set(['completed', 'aborted', 'error']);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function agentOf(input: StopInput, env: NodeJS.ProcessEnv = process.env): Agent {
  if (input.conversation_id || input.cursor_version || Array.isArray(input.workspace_roots) || env.CURSOR_VERSION) return 'cursor';
  if (input.turn_id) return 'codex';
  if (input.session_id) return 'claude';
  return 'unknown';
}

/** The id tollbar files a session under: the agent's own, or one made from the transcript path. */
export function sessionIdOf(input: StopInput, agent: Agent): { id?: string; derived: boolean } {
  const own = str(input.session_id) ?? str(input.conversation_id);
  if (own) return { id: own, derived: false };
  const transcript = str(input.transcript_path);
  if (!transcript) return { derived: false };
  return { id: `x-${createHash('sha1').update(`${agent}\0${transcript}`).digest('hex').slice(0, 30)}`, derived: true };
}

export function normalizeStop(raw: unknown, env: NodeJS.ProcessEnv = process.env): StopContext {
  const input: StopInput = raw && typeof raw === 'object' ? (raw as StopInput) : {};
  const agent = agentOf(input, env);
  const { id, derived } = sessionIdOf(input, agent);
  const roots = Array.isArray(input.workspace_roots) ? input.workspace_roots.map(str).filter(Boolean) : [];
  const cwd = str(input.cwd) ?? roots[0] ?? str(env.CURSOR_PROJECT_DIR) ?? str(env.CLAUDE_PROJECT_DIR) ?? process.cwd();
  const loop = input.stop_hook_active === true || (typeof input.loop_count === 'number' && input.loop_count > 0);
  const status = STATUSES.has(String(input.status)) ? (input.status as StopContext['status']) : 'completed';
  const transcriptPath = str(input.transcript_path);
  return { agent, sessionId: id, derivedId: derived, cwd: cwd!, loop, status, transcriptPath, turnKey: turnKeyOf(input, transcriptPath) };
}

function turnKeyOf(input: StopInput, transcript: string | undefined): string | undefined {
  let size = '';
  if (transcript) {
    try {
      size = String(statSync(transcript).size);
    } catch {
      // no transcript to measure: the other parts still tell turns apart
    }
  }
  const parts = [str(input.last_assistant_message) ?? '', str(input.turn_id) ?? '', str(input.generation_id) ?? '', size];
  if (parts.every((p) => !p)) return undefined;
  return createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 20);
}
