// One stdin-driven player for one answer. No socket or daemon; EOF ends the session.
import Foundation
import AVFoundation

struct Request: Decodable { let file: String }
struct PlaybackError: Error, CustomStringConvertible { let description: String }

let engine = AVAudioEngine()
let node = AVAudioPlayerNode()
engine.attach(node)
var connectedFormat: AVAudioFormat?
let parent = getppid()

// A hard-killed parent cannot run its cleanup. Do not leave its audio speaking.
let parentWatch = DispatchSource.makeTimerSource(queue: .global())
parentWatch.schedule(deadline: .now(), repeating: .milliseconds(100))
parentWatch.setEventHandler { if getppid() != parent { _exit(1) } }
parentWatch.resume()

while let line = readLine() {
    do {
        let request = try JSONDecoder().decode(Request.self, from: Data(line.utf8))
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: request.file))
        guard file.length > 0 else { throw PlaybackError(description: "Empty audio file") }
        if connectedFormat != file.processingFormat {
            node.stop()
            engine.stop()
            engine.connect(node, to: engine.mainMixerNode, format: file.processingFormat)
            connectedFormat = file.processingFormat
            try engine.start()
        }
        var completed = false
        // dataConsumed/dataRendered would advance the spoken ledger before the sound
        // reaches the output device. dataPlayedBack includes the device latency.
        node.scheduleFile(file, at: nil, completionCallbackType: .dataPlayedBack) { _ in
            DispatchQueue.main.async { completed = true }
        }
        if !node.isPlaying { node.play() }
        let deadline = Date().addingTimeInterval(Double(file.length) / file.processingFormat.sampleRate + 10)
        while !completed && Date() < deadline {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.002))
        }
        guard completed else { throw PlaybackError(description: "Audio playback timed out") }
        print("played")
        fflush(stdout)
    } catch {
        fputs("Audio playback failed: \(error)\n", stderr)
        exit(1)
    }
}
node.stop()
engine.stop()
