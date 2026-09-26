import { AudioFilePlayer } from "../../src/say/audio-file-player.ts";
const pidFile = process.argv[2]!;
const player = new AudioFilePlayer([process.execPath, "-e", `
  await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
  await Bun.sleep(60000);
`]);
await player.play("sentence.wav");
