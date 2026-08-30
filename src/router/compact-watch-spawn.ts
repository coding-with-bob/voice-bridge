/**
 * Starting the compaction watch, and outliving the router that started it.
 *
 * Kept apart from the watch itself so the watch stays a plain function a test can drive. All
 * this does is put it in another process — `detached`, stdio discarded, `unref`'d — because
 * `bob route` exits within a second or two of dispatching, and the answer this watch is
 * waiting for takes about two minutes. A child that dies with its parent would never look.
 *
 * Failing to start the watch is not allowed to fail the dispatch. The request has already
 * been delivered by then; losing the check is a lesser harm than turning a delivered request
 * into a spoken error.
 */
import { spawn } from "node:child_process";
import type { CompactWatchInput } from "./compact-watch.ts";

/** Where the child re-enters the CLI. Hidden: it is machinery, not a command to type. */
export const COMPACT_WATCH_COMMAND = "compact-watch";

export function spawnCompactWatch(
  input: CompactWatchInput,
  options: { entrypoint: string; warn?: (message: string) => void } = {
    entrypoint: process.argv[1] ?? "bob",
  },
): boolean {
  try {
    const child = spawn(
      process.execPath,
      [options.entrypoint, COMPACT_WATCH_COMMAND, JSON.stringify(input)],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    return true;
  } catch (error) {
    (options.warn ?? console.error)(
      `bob route: could not start the compaction watch: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}
