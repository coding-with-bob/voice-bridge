// heybob-rec — the PTT capture, replacing `ffmpeg -f avfoundation`.
//
// Records the system default input device until SIGINT (or SIGTERM), then finalises a
// 16 kHz mono 16-bit PCM wav at the path given as the single argument. Silent on success;
// every failure is one line on stderr and a non-zero exit, and no failure blocks.
//
// Why this exists: ffmpeg's avfoundation input negotiated its sample format internally,
// with no way to pin it from the command line (the demuxer exposes pixel_format for video
// and nothing for audio). On roughly one take in ten it settled on 24-bit, decoded the
// device's 32-bit float stream as garbage, and died at a fixed byte count mid-take — then
// ignored SIGINT and had to be SIGKILLed, while the fragment it left behind was
// transcribed into a hallucinated sentence and routed as if the speaker had said it.
// Here the conversion is explicit: whatever the device's native format is, AVAudioConverter
// takes it to exactly the one format downstream expects.
//
// Build: hammerspoon/recorder/build.sh

import AVFoundation
import Foundation

let SAMPLE_RATE = 16000.0
let CHANNELS: UInt32 = 1
let BITS_PER_SAMPLE: UInt16 = 16
let TAP_FRAMES: AVAudioFrameCount = 4096

func die(_ message: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data("heybob-rec: \(message)\n".utf8))
    exit(code)
}

// MARK: - wav output
//
// The header is written by hand rather than through AVAudioFile for two reasons: the
// canonical 44-byte layout keeps the take log's byte arithmetic honest (ffmpeg inserted a
// LIST/INFO chunk, making its header 78 bytes), and every buffer is written straight to
// the descriptor, so the file size grows in real time — which is exactly what the
// Hammerspoon dead-capture watchdog reads to decide a capture has stopped delivering.
final class WavWriter {
    private let handle: FileHandle
    private let lock = NSLock()
    private var payloadBytes: UInt32 = 0
    private var closed = false

    init(path: String) throws {
        guard FileManager.default.createFile(atPath: path, contents: nil),
              let h = FileHandle(forWritingAtPath: path) else {
            throw NSError(domain: "heybob-rec", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "cannot create output file at \(path)",
            ])
        }
        handle = h
        handle.write(WavWriter.header(payloadBytes: 0))
    }

    private static func header(payloadBytes: UInt32) -> Data {
        let byteRate = UInt32(SAMPLE_RATE) * CHANNELS * UInt32(BITS_PER_SAMPLE / 8)
        let blockAlign = UInt16(CHANNELS * UInt32(BITS_PER_SAMPLE / 8))
        var d = Data()
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        d.append(Data("RIFF".utf8)); u32(36 &+ payloadBytes)
        d.append(Data("WAVE".utf8))
        d.append(Data("fmt ".utf8)); u32(16)
        u16(1)                        // PCM
        u16(UInt16(CHANNELS))
        u32(UInt32(SAMPLE_RATE))
        u32(byteRate)
        u16(blockAlign)
        u16(BITS_PER_SAMPLE)
        d.append(Data("data".utf8)); u32(payloadBytes)
        return d
    }

    func append(_ data: Data) {
        lock.lock(); defer { lock.unlock() }
        guard !closed, !data.isEmpty else { return }
        handle.write(data)
        payloadBytes &+= UInt32(data.count)
    }

    /// Patches the two size fields and closes. Safe to call once; a take that captured
    /// nothing still leaves a valid, empty, 44-byte wav rather than a truncated file.
    func close() {
        lock.lock(); defer { lock.unlock() }
        guard !closed else { return }
        closed = true
        handle.seek(toFileOffset: 0)
        handle.write(WavWriter.header(payloadBytes: payloadBytes))
        handle.closeFile()
    }
}

// MARK: - arguments

let args = CommandLine.arguments
guard args.count == 2, !args[1].hasPrefix("-") else {
    die("usage: heybob-rec <output.wav>", 2)
}
let outputPath = args[1]

let writer: WavWriter
do {
    writer = try WavWriter(path: outputPath)
} catch {
    die(error.localizedDescription)
}

// MARK: - capture

let engine = AVAudioEngine()
let input = engine.inputNode
let inputFormat = input.inputFormat(forBus: 0)

// A device that is gone, or that this process may not use, reports a zero format here.
// ffmpeg could block indefinitely at this point; the contract for this tool is to say so
// and exit immediately, because a silent hang is what made the old failure so expensive.
guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
    writer.close()
    die("input device unavailable (no usable format) — check the microphone grant of the process that spawned this")
}

guard let outputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16,
                                       sampleRate: SAMPLE_RATE,
                                       channels: AVAudioChannelCount(CHANNELS),
                                       interleaved: true) else {
    writer.close()
    die("cannot describe the 16 kHz mono target format")
}

guard let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else {
    writer.close()
    die("no conversion from \(inputFormat) to 16 kHz mono 16-bit")
}

let ratio = outputFormat.sampleRate / inputFormat.sampleRate

input.installTap(onBus: 0, bufferSize: TAP_FRAMES, format: inputFormat) { buffer, _ in
    guard buffer.frameLength > 0 else { return }
    // Resampling is not frame-for-frame, so the destination is sized from the rate ratio
    // with a margin for the converter's own latency.
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
    guard let converted = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return }

    var supplied = false
    var conversionError: NSError?
    let status = converter.convert(to: converted, error: &conversionError) { _, outStatus in
        if supplied {
            outStatus.pointee = .noDataNow
            return nil
        }
        supplied = true
        outStatus.pointee = .haveData
        return buffer
    }
    // A single bad buffer is dropped rather than ending the take: the watchdog upstream
    // already treats a file that stops growing as a dead capture, and losing one buffer
    // must not cost the whole utterance.
    guard status != .error, converted.frameLength > 0,
          let samples = converted.int16ChannelData else { return }
    writer.append(Data(bytes: samples[0], count: Int(converted.frameLength) * 2))
}

do {
    try engine.start()
} catch {
    writer.close()
    die("cannot start capture: \(error.localizedDescription)")
}

// MARK: - stop

// The take ends on a signal, so finishing must be orderly: drop the tap, stop the engine,
// then patch the header. Dispatch sources run the handler on a queue rather than in signal
// context, which is what makes the file work here legal.
func finish() -> Never {
    input.removeTap(onBus: 0)
    engine.stop()
    writer.close()
    exit(0)
}

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let onInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
let onTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
onInt.setEventHandler { finish() }
onTerm.setEventHandler { finish() }
onInt.resume()
onTerm.resume()

dispatchMain()
