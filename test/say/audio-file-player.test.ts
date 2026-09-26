import { describe, expect, test } from "bun:test";
import { AudioFilePlayer } from "../../src/say/audio-file-player.ts";

const fake = (body: string) => [process.execPath, "-e", body];

describe("answer-scoped audio player", () => {
  test("reuses one child and waits for each playback acknowledgement", async () => {
    const player = new AudioFilePlayer(fake(`
      let count = 0;
      for await (const line of console) {
        const { file } = JSON.parse(line);
        if (file !== String(++count)) process.exit(3);
        await Bun.sleep(60);
        console.log("played");
      }
    `));
    try {
      const start = Date.now();
      await player.play("1");
      expect(Date.now() - start).toBeGreaterThanOrEqual(50);
      await player.play("2");
    } finally { player.close(); }
  });

  test("an exit without an acknowledgement fails; it is never logged as heard", async () => {
    const player = new AudioFilePlayer(fake('process.exit(0)'));
    try { await expect(player.play("missing")).rejects.toThrow(/before playback completed/); }
    finally { player.close(); }
  });

  test("malformed acknowledgements fail instead of advancing the ledger", async () => {
    const player = new AudioFilePlayer(fake('console.log("scheduled"); await Bun.sleep(10000)'));
    try { await expect(player.play("file")).rejects.toThrow(/acknowledgement/); }
    finally { player.close(); }
  });

  test("close rejects an in-flight sentence and refuses later playback", async () => {
    const player = new AudioFilePlayer(fake('await Bun.sleep(10000)'));
    const pending = player.play("file");
    pending.catch(() => {});
    player.close();
    await expect(pending).rejects.toThrow();
    await expect(player.play("again")).rejects.toThrow(/closed/);
    player.close();
  });
});

// No synthesis/network and no audible tone: exercise the real macOS callback using silence.
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const native = join(import.meta.dir, "../../src/say/native-player/bob-audio-player");
test.skipIf(process.platform !== "darwin" || !existsSync(native))("native player acknowledges complete audio, reuses output, and rejects a missing file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bob-native-test-"));
  // 0.2 seconds, 44100 Hz, mono PCM16 WAV.
  const frames = 8820;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(frames * 2, 40);
  const file = join(dir, "silence.wav"); writeFileSync(file, wav);
  const player = new AudioFilePlayer([native]);
  try {
    await player.play(file);
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      await player.play(file);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(190); // Never acknowledge merely scheduled data.
      expect(elapsed).toBeLessThan(800); // afplay's measured 1.5s overhead regresses this.
    }
    await expect(player.play(join(dir, "missing.wav"))).rejects.toThrow();
  } finally { player.close(); rmSync(dir, { recursive: true, force: true }); }
}, 15000);
