/**
 * C3 — `~/bob/defaults.yaml`.
 *
 * One schema, one loader (`src/config/load.ts`), shared by both CLIs.
 * Every field has a baked-in default, so a missing file is usable; a malformed
 * file is a hard, explained error rather than a silent half-configuration.
 */
import { z } from "zod";

/** `<engine>:<voice>` — the same shape `bobsay --voice` accepts (C1). */
export const VoiceRefSchema = z
  .string()
  .regex(/^(elevenlabs|say):.+$/, 'must be "elevenlabs:<voice-id>" or "say:<voice-name>"');

export const BobConfigSchema = z.strictObject({
  /** Within this many minutes, an utterance is presumed a follow-up to the most recent interaction. */
  followup_window_min: z.number().int().positive(),
  /** `bob gc` stops sessions idle longer than this. Stop only — never delete. */
  gc_idle_hours: z.number().positive(),
  /** Routing candidate window: a query filter over pool recency, not a session flag. */
  candidate_window_days: z.number().int().positive(),
  /** Voice used when neither the caller nor the session asks for a specific one. */
  default_voice: VoiceRefSchema,
  /**
   * ElevenLabs speech rate: 1.0 is the voice's own pace; the API supports 0.7–1.2 and
   * warns that the extremes cost quality. At exactly 1.0 no override is sent at all,
   * so the voice's stored settings stay authoritative. The `say` engine ignores this.
   */
  elevenlabs_speed: z.number().min(0.7).max(1.2),
  /** The state home. Defaults to wherever this config was found; declaring it is optional. */
  home_dir: z.string().min(1),
  /**
   * What to call the person at the microphone. It travels in the C6 metadata block ("<name>
   * may not be watching any terminal") and in what a barged `bobsay` prints, so a session
   * talking about the owner has a name rather than a guess. The default names nobody on
   * purpose: an install that never set it still reads as a sentence.
   */
  owner_name: z.string().min(1),
  omnigent_url: z.url(),
  /** Router decision model. Starts at a capable tier; downscaling is a later, evidence-based call. */
  router_model: z.string().min(1),
  /**
   * The quick answer's model (C8): it answers an orphan question in a few spoken sentences,
   * with no session, context or tools. Sonnet 5.5 by the owner's choice; Haiku 5.5 measured
   * 0.6 s faster and was not chosen. Goes through the router's own launcher, so no new auth.
   */
  quick_answer_model: z.string().min(1),
  /**
   * The model every spawned session runs on, stated on the launch rather than inherited.
   * Without `--model` Claude Code falls back to `~/.claude/settings.json`, so the owner
   * changing their own terminal default silently changes the voice bridge too — observed
   * 2026-08-16, when spawned sessions had drifted onto Fable 5 with nothing to show it.
   */
  session_model: z.string().min(1),
  /**
   * Effort for spawned sessions. A closed set, so a typo is a config error here rather than
   * a session that starts, fails inside a terminal nobody is watching, and leaves the pool
   * looking healthy.
   */
  session_effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
  /**
   * The closed vocabulary a spoken request may pick from ("do it with Fable"). Offered to
   * the router as a list it may not add to, and membership is re-checked before the session
   * is created — the same shape as placement, for the same reason: a prompt is guidance and
   * a contract is not.
   */
  session_models: z.array(z.string().min(1)).nonempty(),
  /** The canned sentence spoken by the C5 deterministic fallback. Runtime language is the owner's. */
  clarify_fallback_text: z.string().min(1),
  /**
   * How recently the mistake must have happened for its session to be deletable. Part of the
   * fence around `DELETE`, not a convenience: outside it, a correction can still re-route,
   * it just cannot destroy.
   */
  correction_window_min: z.number().positive(),
  /**
   * Spoken after a correction that could not be withdrawn — the message was queued behind
   * work that has nothing to do with it, or ownership of the running turn could not be
   * proven. Saying so beats interrupting the wrong thing. Owner's language, like the
   * clarify fallback.
   */
  correction_blocked_text: z.string().min(1),
  /** Spoken after a correction that did stop the mistake. The router cannot know this; the repair does. */
  correction_undone_text: z.string().min(1),
  /** Spoken when the corrected session was asleep: nothing ran, nothing was woken. */
  correction_asleep_text: z.string().min(1),
  /**
   * Spoken when a request was moved to a fresh session because the one it named was too
   * full to take it. The person hears a new session start; without this they would hear
   * only that, and have no idea why. Owner's language, like the other canned sentences.
   */
  saturation_diverted_text: z.string().min(1),
  /** Spoken when the target was compacted first so the request could land there after all. */
  saturation_compacted_text: z.string().min(1),
  /**
   * Spoken by the monitor when a compaction it was watching did not finish. It carries the
   * offer of the branch the router rejected, so answering it routes through the ordinary
   * correction machinery. `{session}` is replaced with the session id.
   */
  saturation_compact_failed_text: z.string().min(1),
  /**
   * Spoken when the full session a follow-up belongs to is asleep. Measured 2026-08-30: a
   * sleeping session's pane is relaunched empty and Claude Code answers `/compact` with
   * "Not enough messages to compact" — while the API still reports success. So the branch
   * that would have made room cannot run, and the two remaining options are the person's
   * to pick.
   */
  saturation_asleep_text: z.string().min(1),
  /**
   * Spoken when an invocation was moved to a fresh session because the one the router
   * chose was not born in bypass mode and would have stopped at its first permission
   * prompt — a session created in the web UI, not by this bridge. Appended to the ack,
   * like the saturation divert sentence and for the same reason: the person asked for one
   * session and hears a new one start.
   */
  permission_diverted_text: z.string().min(1),
  /**
   * Spoken when a follow-up aimed at such a session was not sent at all. It replaces the
   * ack: nothing was dispatched, and saying so — with what can be done instead — beats an
   * ack over a request that would have parked on a prompt nobody is watching for.
   *
   * It names the words that resolve it ("new session") rather than describing the option in
   * the abstract, because the answer is routed by the next invocation and a phrase spoken
   * back is the one an answer is most likely to reuse. Until the park became a fact the
   * router can see, this sentence was an offer nothing could accept.
   */
  permission_parked_text: z.string().min(1),
})
  /**
   * A default outside the offered list would be a config that contradicts itself: the
   * router could never ask for the model the bridge actually runs on.
   */
  .refine((config) => config.session_models.includes(config.session_model), {
    message: "session_model must be one of session_models",
    path: ["session_model"],
  });
export type BobConfig = z.infer<typeof BobConfigSchema>;

/**
 * Keys the schema once had, each with why it went. Still an error in a config file — a key
 * that is silently ignored lets the owner believe a setting works — but the loader names it
 * as retired with the fix, instead of calling a key the template once documented unknown.
 */
export const RETIRED_CONFIG_KEYS: Readonly<Record<string, string>> = {
  quick_answer_prefix_hu: "retired 2026-11-02: a quick answer is spoken without a prefix",
  quick_answer_prefix_en: "retired 2026-11-02: a quick answer is spoken without a prefix",
};

export const DEFAULT_CONFIG: Omit<BobConfig, "home_dir"> = {
  followup_window_min: 30,
  gc_idle_hours: 3,
  candidate_window_days: 14,
  owner_name: "the owner",
  default_voice: "say:Samantha",
  elevenlabs_speed: 1.0,
  omnigent_url: "http://127.0.0.1:6767",
  router_model: "claude-opus-5",
  quick_answer_model: "claude-sonnet-5-5",
  session_model: "claude-opus-5",
  session_effort: "high",
  session_models: ["claude-opus-5", "claude-fable-5", "claude-sonnet-5"],
  clarify_fallback_text: "I didn't catch where that belongs. Could you say it another way?",
  correction_window_min: 10,
  correction_blocked_text: "I couldn't undo that any more — I just told the session.",
  correction_undone_text: "I've undone the previous one.",
  correction_asleep_text: "That session was already asleep, so I didn't wake it for this.",
  saturation_diverted_text: "That session was full, so I started a new session.",
  saturation_compacted_text: "It was full, so I compacted it first and sent it there.",
  saturation_compact_failed_text:
    "The compaction in session {session} did not finish. Shall I send it to a fresh session instead?",
  saturation_asleep_text:
    "That session is full and asleep, so I cannot compact it first. Shall I start a new session instead?",
  permission_diverted_text:
    "That session would stop to wait for approvals, so I started a new session instead.",
  permission_parked_text:
    "That session would stop to wait for approvals, so I have held your request. " +
    "Say \"new session\" and I will run it fresh, or take it at the computer.",
};
