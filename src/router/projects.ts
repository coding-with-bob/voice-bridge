/**
 * The placement vocabulary: directory names under `~/dev`.
 *
 * The `~/dev/<name>` convention is a design decision, not a setting — the whole point is
 * that no registry is maintained. Should it ever need to be configurable, that is a
 * deliberate change to C3, not a quiet constant edit here.
 *
 * Listing the real names is what keeps placement honest: the model chooses from directories
 * that exist rather than inventing a plausible path, and executability still checks the
 * choice before a session is born anywhere.
 */
import { readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PROJECTS_ROOT = join(homedir(), "dev");

export interface ProjectDir {
  name: string;
  /**
   * Epoch ms of the newest visible sign of life: the directory's own mtime, or its `.git`'s
   * when that is fresher — a commit touches `.git` even when no top-level file moves. Null
   * when nothing could be read. Deliberately shallow: a recursive scan would price every
   * routing decision at a walk of ~70 trees, and dust is a coarse signal by nature.
   */
  last_activity_ms: number | null;
}

export function listProjects(root: string = PROJECTS_ROOT): ProjectDir[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && isProjectDir(root, entry))
      .map((entry) => ({ name: entry.name, last_activity_ms: lastActivity(root, entry.name) }))
      .sort((left, right) => left.name.localeCompare(right.name));
  } catch {
    return []; // no ~/dev is a valid state: everything then lands in the home directory
  }
}

function lastActivity(root: string, name: string): number | null {
  const readings = [mtime(join(root, name)), mtime(join(root, name, ".git"))].filter(
    (ms): ms is number => ms !== null,
  );
  return readings.length === 0 ? null : Math.max(...readings);
}

function mtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** Symlinks count: a linked checkout is as good a workspace as a real directory. */
function isProjectDir(root: string, entry: Dirent): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(root, entry.name)).isDirectory();
  } catch {
    return false; // a broken link points at no workspace
  }
}
