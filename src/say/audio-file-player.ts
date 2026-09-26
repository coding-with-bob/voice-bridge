/** One owned audio process per answer; acknowledgements mean playback, not scheduling. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { registerCleanup } from "./cleanup.ts";
import { runPlayer } from "./player.ts";

const binary = join(import.meta.dir, "native-player", "bob-audio-player");

export interface FilePlayback {
  play(file: string): Promise<void>;
  close(): void;
}

export function createFilePlayback(): FilePlayback {
  if (existsSync(binary)) return new AudioFilePlayer([binary]);
  console.error("bobsay: native player is not built; using afplay with longer sentence gaps. Run bun run build:player.");
  return { play: (file) => runPlayer(["afplay", file]), close() {} };
}

export class AudioFilePlayer implements FilePlayback {
  private child: ReturnType<typeof this.spawn> | undefined;
  private unregister: (() => void) | undefined;
  private closed = false;
  private pending: { resolve(): void; reject(error: Error): void } | undefined;

  constructor(private readonly command: string[] = [binary]) {}

  private spawn() {
    return Bun.spawn(this.command, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  }

  private start(): void {
    const child = this.spawn();
    this.child = child;
    this.unregister = registerCleanup(() => this.close());
    const stderr = new Response(child.stderr).text();
    void this.read(child.stdout).catch((error) => this.fail(error));
    void child.exited.then(async (code) => {
      const complaint = (await stderr).trim();
      this.fail(new Error(`Audio player exited ${code} before playback completed${complaint ? `: ${complaint}` : ""}`));
    });
  }

  private async read(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        buffered += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          if (line !== "played" || !this.pending) throw new Error("Invalid audio playback acknowledgement");
          const pending = this.pending;
          this.pending = undefined;
          pending.resolve();
        }
        if (buffered.length > 1024) throw new Error("Invalid audio playback acknowledgement");
      }
    } finally { reader.releaseLock(); }
  }

  private fail(error: Error): void {
    this.pending?.reject(error);
    this.pending = undefined;
    this.close();
  }

  async play(file: string): Promise<void> {
    if (this.closed) throw new Error("Audio player is closed");
    if (this.pending) throw new Error("Audio player already has a sentence in progress");
    if (!this.child) this.start();
    await new Promise<void>((resolve, reject) => {
      this.pending = { resolve, reject };
      try {
        this.child!.stdin.write(JSON.stringify({ file }) + "\n");
        void Promise.resolve(this.child!.stdin.flush()).catch((error) => this.fail(error));
      } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending?.reject(new Error("Audio player closed before playback completed"));
    this.pending = undefined;
    try { this.child?.kill("SIGKILL"); } catch { /* Already exited. */ }
    this.unregister?.();
  }
}
