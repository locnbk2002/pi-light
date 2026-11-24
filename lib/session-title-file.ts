// Per-session title file: each session writes the title its subagent children show as their prefix
// ("{Parent title} > {Child title}"). The subagents extension passes a child its parent's file through
// PI_LIGHT_PARENT_TITLE_FILE; the child re-reads it, so a parent retitle reaches children still running.
// Stateless helpers only (Pi loads each extension with its own module instance).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const PARENT_TITLE_ENV = 'PI_LIGHT_PARENT_TITLE_FILE';
/** Longest title read back from a file, in code points (titles themselves are far shorter). */
const READ_MAX = 200;

/** Path of a session's title file under the agent profile directory. */
export function titleFilePath(agentDir: string, sessionId: string): string {
  return join(agentDir, 'pi-light', 'session-titles', `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.txt`);
}

/** Atomic best-effort write (tmp file + rename); a failure is ignored. */
export function writeTextFile(path: string, text: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, path);
  } catch {}
}

/** One clean line, or undefined when the file is missing, empty or unreadable. */
export function readTextFile(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const text = readFileSync(path, 'utf8').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
    return text ? Array.from(text).slice(0, READ_MAX).join('') : undefined;
  } catch { return undefined; }
}
