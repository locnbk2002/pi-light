import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';

/**
 * Finds the git repositories under a folder and adds them to herdr-git's Projects, so its Workspaces
 * panel can switch between them. herdr-git keeps Projects in `projects.json` (`{"projects": [root…]}`)
 * in its herdr plugin state directory and stores each one as its main worktree root; this module reads
 * and writes the same shape and keeps every entry already there. A running herdr-git holds Projects in
 * memory and rewrites the whole file when the user edits them, so callers write only while no herdr-git
 * process runs (see git-graph.ts).
 */
export const GIT_GRAPH_SCAN_DEPTH = 3;
/** Most git processes the scan runs at once. */
export const GIT_GRAPH_GIT_CONCURRENCY = 4;
const SKIPPED_FOLDERS = new Set(['node_modules', 'vendor', 'target', 'dist', 'build']);
/** git's exit code for "not a git repository" and other fatal repository errors. */
const GIT_FATAL = 128;

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

export const execGit: GitRunner = (cwd, args) => new Promise((resolvePromise, reject) => {
  execFile('git', args, { cwd, timeout: 10_000 }, (error, stdout) => error ? reject(error) : resolvePromise(stdout));
});

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0];

/** herdr's plugin state directory: `$XDG_STATE_HOME` (default `~/.local/state`)/herdr/plugins/<id>. */
export function pluginStateDir(pluginId: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const stateHome = env.XDG_STATE_HOME?.trim() || join(home, '.local', 'state');
  return join(stateHome, 'herdr', 'plugins', pluginId);
}

/** A home folder or filesystem root is too broad to scan; only real project folders are. */
export function isScannable(folder: string, home = homedir()): boolean {
  const path = resolve(folder);
  return path !== resolve(home) && path !== parse(path).root;
}

/**
 * Folders holding a `.git` entry below `root` (not `root` itself), down to `depth` levels. Hidden and
 * dependency/build folders are skipped, unreadable folders are passed over, symlinks are never followed,
 * and repositories are searched inside too, so repositories nested in a repository are found.
 */
export async function findRepositories(root: string, depth = GIT_GRAPH_SCAN_DEPTH): Promise<string[]> {
  const found: string[] = [];
  async function walk(folder: string, level: number): Promise<void> {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    if (level > 0 && entries.some(entry => entry.name === '.git')) found.push(folder);
    if (level === depth) return;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIPPED_FOLDERS.has(entry.name)) continue;
      await walk(join(folder, entry.name), level + 1);
    }
  }
  await walk(resolve(root), 0);
  return found.sort();
}

/**
 * The main worktree root, as herdr-git stores a Project: the first `git worktree list` entry.
 * Undefined when git says the folder is not a usable repository; throws when git itself could not run
 * (missing binary, timeout, out of processes), so the caller can report it instead of hiding it.
 */
export async function projectRoot(git: GitRunner, folder: string): Promise<string | undefined> {
  let output: string;
  try {
    output = await git(folder, ['worktree', 'list', '--porcelain', '-z']);
  } catch (error) {
    if ((error as { code?: unknown }).code === GIT_FATAL) return undefined;
    throw error;
  }
  return output.split('\0').find(field => field.startsWith('worktree '))?.slice('worktree '.length) || undefined;
}

export interface RepositoryScan {
  /** Project roots found, without duplicates, in scan order. */
  roots: string[];
  /** `folder: error` for each folder where git could not run. */
  failures: string[];
}

/** Scans `folder` and resolves each repository to its project root, at most `concurrency` git runs at once. */
export async function scanRepositories(folder: string, git: GitRunner = execGit, concurrency = GIT_GRAPH_GIT_CONCURRENCY): Promise<RepositoryScan> {
  if (!isScannable(folder)) return { roots: [], failures: [] };
  const folders = await findRepositories(folder);
  const resolved: Array<string | undefined> = new Array(folders.length);
  const failures: string[] = [];
  let next = 0;
  const worker = async () => {
    while (next < folders.length) {
      const index = next++;
      try {
        resolved[index] = await projectRoot(git, folders[index]);
      } catch (error) {
        failures.push(`${folders[index]}: ${message(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, folders.length) }, worker));
  return { roots: [...new Set(resolved.filter((root): root is string => !!root))], failures: failures.sort() };
}

/** The Projects list; empty when the file does not exist. Throws on a file that is not a Projects list. */
export async function readProjects(file: string): Promise<string[]> {
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (!raw.trim()) return [];
  const parsed = JSON.parse(raw) as { projects?: unknown };
  if (!Array.isArray(parsed.projects) || !parsed.projects.every(project => typeof project === 'string')) {
    throw new Error(`${file} does not hold a projects list`);
  }
  return parsed.projects;
}

/**
 * Adds `roots` to the Projects file and returns the ones that were new. The file is read again right
 * before writing, so entries saved since an earlier read are kept. Writes only when something is added,
 * through a uniquely named temporary file that is removed if the write fails, so herdr-git never reads
 * half a file. A file that is not a Projects list is left alone and the error is thrown.
 */
export async function addProjects(file: string, roots: readonly string[], move: typeof rename = rename): Promise<string[]> {
  const projects = await readProjects(file);
  const added = [...new Set(roots)].filter(root => !projects.includes(root));
  if (!added.length) return [];
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ projects: [...projects, ...added] }, null, 2));
    await move(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return added;
}

export type ProcessLister = () => Promise<string>;

export const execPs: ProcessLister = () => new Promise((resolvePromise, reject) => {
  // -ww: never cut lines to the terminal width, which COLUMNS or a narrow tty would otherwise impose.
  execFile('ps', ['-ww', '-Ao', 'pid=,comm='], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
    error ? reject(error) : resolvePromise(stdout));
});

/**
 * Process ids of running herdr-git programs, matched by the executable itself (`comm`: the program
 * name on Linux, its full path on macOS, possibly with spaces), never by arguments, so an editor that
 * opens a file named herdr-git does not count. herdr-git's short-lived `open-pane` helper counts too,
 * which at worst asks the user to run /git-graph again.
 */
export async function runningGitGraphs(list: ProcessLister = execPs): Promise<number[]> {
  return (await list()).split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    return match && basename(match[2]) === 'herdr-git' ? [Number(match[1])] : [];
  });
}
