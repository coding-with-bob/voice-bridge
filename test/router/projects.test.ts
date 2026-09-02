import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listProjects, PROJECTS_ROOT } from "../../src/router/projects.ts";

const names = (root: string) => listProjects(root).map((p) => p.name);

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-projects-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("listProjects", () => {
  test("lists directory names, sorted", () => {
    mkdirSync(join(root, "website"));
    mkdirSync(join(root, "avocado"));
    expect(names(root)).toEqual(["avocado", "website"]);
  });

  test("skips files and hidden entries", () => {
    mkdirSync(join(root, "website"));
    mkdirSync(join(root, ".hidden"));
    writeFileSync(join(root, "notes.md"), "not a project");
    expect(names(root)).toEqual(["website"]);
  });

  test("a missing root is empty, not an error — everything then lands at home", () => {
    expect(listProjects(join(root, "absent"))).toEqual([]);
  });

  test("the real root is ~/dev, per the placement convention", () => {
    expect(PROJECTS_ROOT.endsWith("/dev")).toBe(true);
  });

  test("a symlinked project directory counts", () => {
    const target = join(root, "real");
    mkdirSync(target);
    symlinkSync(target, join(root, "linked"));
    expect(names(root)).toEqual(["linked", "real"]);
  });

  test("last activity is the directory's own mtime", () => {
    const dir = join(root, "website");
    mkdirSync(dir);
    const when = new Date("2026-01-01T00:00:00Z");
    utimesSync(dir, when, when);
    const [project] = listProjects(root);
    expect(project!.last_activity_ms).toBe(when.getTime());
  });

  test("a fresher .git beats a dusty directory — commits are life even when no file at the top moved", () => {
    const dir = join(root, "website");
    mkdirSync(join(dir, ".git"), { recursive: true });
    const old = new Date("2025-01-01T00:00:00Z");
    const fresh = new Date("2026-06-01T00:00:00Z");
    utimesSync(join(dir, ".git"), fresh, fresh);
    utimesSync(dir, old, old);
    const [project] = listProjects(root);
    expect(project!.last_activity_ms).toBe(fresh.getTime());
  });
});
