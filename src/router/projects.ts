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
import { closeSync, openSync, readSync, readdirSync, statSync, type Dirent } from "node:fs";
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
  /**
   * What the project says it is: the first markdown heading of its CLAUDE.md, or of its
   * README.md when there is none. Null when neither file offers a heading — prose is not
   * taken, because a CLAUDE.md's opening prose is instructions to a session, not an
   * identity — and null when the heading only repeats the directory or file name, which
   * says nothing a bare name did not already say.
   */
  description: string | null;
}

export function listProjects(root: string = PROJECTS_ROOT): ProjectDir[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && isProjectDir(root, entry))
      .map((entry) => ({
        name: entry.name,
        last_activity_ms: lastActivity(root, entry.name),
        description: describeSelf(root, entry.name),
      }))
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

const DESCRIPTION_MAX_CHARS = 80;
/** Enough to find a heading near the top; a heading buried deeper is not an identity. */
const HEAD_BYTES = 2048;

function describeSelf(root: string, name: string): string | null {
  for (const file of ["CLAUDE.md", "README.md"]) {
    const text = headOfFile(join(root, name, file));
    if (text === null) continue;
    const match = text.match(/^#{1,6}\s+(.+)$/m);
    if (match === null) continue;
    const heading = match[1]!.trim().slice(0, DESCRIPTION_MAX_CHARS);
    if (saysNothing(heading, name)) continue;
    return heading;
  }
  return null;
}

/** A heading that merely repeats the directory or the file's own name adds no information. */
function saysNothing(heading: string, name: string): boolean {
  const bare = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  return [name, "claude.md", "readme", "readme.md"].some((known) => bare(heading) === bare(known));
}

function headOfFile(path: string): string | null {
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
      return buffer.toString("utf8", 0, read);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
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
