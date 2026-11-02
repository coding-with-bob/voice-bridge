import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveHomeDir, ConfigError } from "../../src/config/load.ts";
import { DEFAULT_CONFIG } from "../../src/contracts/config.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bob-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (yaml: string) => writeFileSync(join(dir, "defaults.yaml"), yaml, "utf8");

describe("resolveHomeDir", () => {
  test("prefers the explicit argument", () => {
    expect(resolveHomeDir("/tmp/elsewhere", { BOB_HOME: "/tmp/env" })).toBe("/tmp/elsewhere");
  });

  test("falls back to BOB_HOME, then to ~/bob", () => {
    expect(resolveHomeDir(undefined, { BOB_HOME: "/tmp/env" })).toBe("/tmp/env");
    expect(resolveHomeDir(undefined, {})).toBe(join(homedir(), "bob"));
  });

  test("expands a tilde in BOB_HOME", () => {
    expect(resolveHomeDir(undefined, { BOB_HOME: "~/elsewhere" })).toBe(
      join(homedir(), "elsewhere"),
    );
  });
});

describe("loadConfig — happy paths", () => {
  test("a missing config file yields the baked-in defaults", () => {
    const loaded = loadConfig({ homeDir: dir });
    expect(loaded.source).toBe("defaults");
    expect(loaded.config.followup_window_min).toBe(DEFAULT_CONFIG.followup_window_min);
    expect(loaded.config.gc_idle_hours).toBe(DEFAULT_CONFIG.gc_idle_hours);
    expect(loaded.config.candidate_window_days).toBe(DEFAULT_CONFIG.candidate_window_days);
    expect(loaded.config.omnigent_url).toBe(DEFAULT_CONFIG.omnigent_url);
  });

  /** The owner's choice of answerer (2026-10-30); Haiku was faster and not chosen. */
  test("the quick answer runs on Sonnet 5.5 unless configured otherwise", () => {
    expect(loadConfig({ homeDir: dir }).config.quick_answer_model).toBe("claude-sonnet-5-5");
  });

  /**
   * The baked-in defaults are what a machine with no `defaults.yaml` runs on, so they must
   * not carry the first owner's name, language or voice. Anyone's own file overrides all of
   * it; these are the values a stranger hears on the first run.
   */
  test("the shipped defaults name nobody and speak the stock voice", () => {
    const { config } = loadConfig({ homeDir: dir });
    expect(config.owner_name).toBe("the owner");
    expect(config.default_voice).toBe("say:Samantha"); // a macOS voice present out of the box
    const spoken = [
      config.clarify_fallback_text,
      config.correction_undone_text,
      config.correction_blocked_text,
      config.correction_asleep_text,
    ];
    for (const text of spoken) expect(text).not.toMatch(/[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]/);
  });

  test("owner_name is a plain overridable string", () => {
    expect(loadConfig({ homeDir: dir }).config.owner_name).toBe(DEFAULT_CONFIG.owner_name);
    write('owner_name: "Ada"\n');
    expect(loadConfig({ homeDir: dir }).config.owner_name).toBe("Ada");
  });

  test("a partial file overrides only what it names", () => {
    write("followup_window_min: 45\n");
    const { config, source } = loadConfig({ homeDir: dir });
    expect(source).toBe("file");
    expect(config.followup_window_min).toBe(45);
    expect(config.gc_idle_hours).toBe(DEFAULT_CONFIG.gc_idle_hours);
  });

  test("the speech speed defaults to the voice's own rate and accepts an in-range override", () => {
    expect(loadConfig({ homeDir: dir }).config.elevenlabs_speed).toBe(1.0);
    write("elevenlabs_speed: 1.1\n");
    expect(loadConfig({ homeDir: dir }).config.elevenlabs_speed).toBe(1.1);
  });

  test("an empty file is treated as all-defaults", () => {
    write("");
    expect(loadConfig({ homeDir: dir }).config.followup_window_min).toBe(
      DEFAULT_CONFIG.followup_window_min,
    );
  });

  test("home_dir defaults to the directory the config was found in", () => {
    write("followup_window_min: 45\n");
    expect(loadConfig({ homeDir: dir }).config.home_dir).toBe(dir);
  });

  test("a declared home_dir that matches the resolution root is accepted", () => {
    write(`home_dir: "${dir}"\n`);
    expect(loadConfig({ homeDir: dir }).config.home_dir).toBe(dir);
  });

  test("derived paths hang off the resolved home", () => {
    const { paths } = loadConfig({ homeDir: dir });
    expect(paths.spokenDir).toBe(join(dir, "spoken"));
    expect(paths.stateDir).toBe(join(dir, "state"));
    expect(paths.decisionLog).toBe(join(dir, "logs", "route-decisions.jsonl"));
    expect(paths.gcLog).toBe(join(dir, "logs", "gc.jsonl"));
    expect(paths.conventionFile).toBe(join(dir, "CLAUDE.md"));
  });
});

describe("loadConfig — malformed config is a hard, explained error", () => {
  const expectConfigError = (fn: () => unknown, ...fragments: string[]) => {
    let caught: unknown;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as ConfigError).message;
    for (const fragment of fragments) expect(message).toContain(fragment);
  };

  test("unparseable YAML", () => {
    write("followup_window_min: [1,\n  broken");
    expectConfigError(() => loadConfig({ homeDir: dir }), "defaults.yaml");
  });

  test("a non-mapping document", () => {
    write("- just\n- a list\n");
    expectConfigError(() => loadConfig({ homeDir: dir }), "mapping");
  });

  test("a wrong value type", () => {
    write('followup_window_min: "half an hour"\n');
    expectConfigError(() => loadConfig({ homeDir: dir }), "followup_window_min");
  });

  /**
   * A bad effort level has to fail here rather than at spawn. `claude --effort nonsense`
   * fails inside a terminal nobody is watching, which looks exactly like the pool being
   * healthy and every session dying — the failure mode this whole area already cost a day to.
   */
  test("an effort level Claude Code does not have", () => {
    write("session_effort: enthusiastic\n");
    expectConfigError(() => loadConfig({ homeDir: dir }), "session_effort");
  });

  test("a speech speed outside what the ElevenLabs API supports", () => {
    write("elevenlabs_speed: 1.5\n");
    expectConfigError(() => loadConfig({ homeDir: dir }), "elevenlabs_speed");
    write("elevenlabs_speed: 0.5\n");
    expectConfigError(() => loadConfig({ homeDir: dir }), "elevenlabs_speed");
  });

  test("an out-of-range value", () => {
    write("gc_idle_hours: -3\n");
    expectConfigError(() => loadConfig({ homeDir: dir }), "gc_idle_hours");
  });

  /**
   * An empty owner_name would put a blank where a name belongs in every metadata block —
   * "  may not be watching any terminal". Better to refuse the file than to ship the gap.
   */
  test("an owner_name that is empty", () => {
    write('owner_name: ""\n');
    expectConfigError(() => loadConfig({ homeDir: dir }), "owner_name");
  });

  test("an unknown key — typos must not be silently ignored", () => {
    write("folowup_window_min: 45\n");
    expectConfigError(() => loadConfig({ homeDir: dir }), "folowup_window_min");
  });

  /**
   * A key that once existed and was removed is still an error — ignoring it would leave the
   * owner believing a setting works — but the message says it was retired and to delete it,
   * rather than calling a key the template once documented "unrecognized".
   */
  test("a retired key names itself and says to delete it", () => {
    write('quick_answer_prefix_hu: "Gyors válasz:"\nquick_answer_prefix_en: "Quick answer:"\n');
    expectConfigError(
      () => loadConfig({ homeDir: dir }),
      "quick_answer_prefix_hu: retired",
      "quick_answer_prefix_en: retired",
      "delete",
    );
  });

  test("a home_dir that contradicts where the config actually lives", () => {
    write('home_dir: "/tmp/somewhere-else"\n');
    expectConfigError(() => loadConfig({ homeDir: dir }), "home_dir", dir);
  });

  test("a malformed omnigent_url", () => {
    write('omnigent_url: "not a url"\n');
    expectConfigError(() => loadConfig({ homeDir: dir }), "omnigent_url");
  });

  test("the error names the file so the fix is obvious", () => {
    mkdirSync(join(dir, "nested"));
    write("gc_idle_hours: 0\n");
    expectConfigError(() => loadConfig({ homeDir: dir }), join(dir, "defaults.yaml"));
  });
});
