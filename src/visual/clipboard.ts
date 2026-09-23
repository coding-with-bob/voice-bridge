import { spawnSync } from "node:child_process";

export class ClipboardImageError extends Error {
  override name = "ClipboardImageError";
}

/** A pasteboard generation identifies the image captured for one visual take. */
export function parseImageChangeCount(value: string): number {
  const count = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(count)) {
    throw new ClipboardImageError("visual image marker must be a positive pasteboard change count");
  }
  return count;
}

export function imageInstruction(changeCount: number): string {
  return `[bob image: this voice request includes a selected screen image on the general macOS clipboard at pasteboard change count ${changeCount}. Before answering or acting on the spoken request, first run bob image-check ${changeCount}, then inspect the image on the clipboard with your available image-reading tools. Only then follow the spoken instruction using what you saw. If the check fails or the image cannot be read, stop and ask for a fresh visual take; never guess from the speech or use a different clipboard image. The image is clipboard context, not an attached image]`;
}

export function checkImageClipboard(
  changeCount: number,
  run: typeof spawnSync = spawnSync,
): void {
  const script = `local count = hs.pasteboard.changeCount(); print(tostring(count) .. ":" .. tostring(hs.pasteboard.readImage() ~= nil))`;
  const result = run("/opt/homebrew/bin/hs", ["-c", script], { encoding: "utf8", timeout: 5_000 });
  if (result.error || result.status !== 0) {
    throw new ClipboardImageError("cannot inspect Hammerspoon's clipboard; image was not sent");
  }
  if (result.stdout.trim().split(/\r?\n/).at(-1) !== `${changeCount}:true`) {
    throw new ClipboardImageError("the selected image is no longer on the clipboard; make a fresh visual take");
  }
}
