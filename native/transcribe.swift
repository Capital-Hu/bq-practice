import AVFoundation
import Foundation
import Speech

// Usage: transcribe <audio-file> [--install]
// Prints {"segments":[{"start":0.0,"end":1.2,"text":"..."}]} on stdout.
// Exit code 3 = the on-device English model is not installed.

struct Segment: Codable { let start: Double; let end: Double; let text: String }
struct Output: Codable { let segments: [Segment] }

func fail(_ message: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(code)
}

@main
struct Transcribe {
    static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        let install = args.contains("--install")
        let path = args.first { !$0.hasPrefix("--") }

        guard let locale = await SpeechTranscriber.supportedLocale(
            equivalentTo: Locale(identifier: "en-US")) else { fail("en-US is not supported on this Mac") }
        let transcriber = SpeechTranscriber(
            locale: locale, transcriptionOptions: [], reportingOptions: [],
            attributeOptions: [.audioTimeRange])

        do {
            // The model is shared system-wide; a program must reserve the locale before
            // an already-installed model counts as installed for it.
            let installed = await SpeechTranscriber.installedLocales
            if installed.contains(where: { $0.identifier == locale.identifier }) {
                try await AssetInventory.reserve(locale: locale)
            }
            let status = await AssetInventory.status(forModules: [transcriber])
            if status != .installed {
                guard install else { fail("English speech model not installed (status: \(status))", 3) }
                if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                    try await request.downloadAndInstall()
                }
            }
            guard let path else { print("{\"segments\":[]}"); return }

            let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
            let analyzer = SpeechAnalyzer(modules: [transcriber])
            let collect = Task {
                var out: [Segment] = []
                for try await result in transcriber.results where result.isFinal {
                    let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                    if text.isEmpty { continue }
                    out.append(Segment(start: result.range.start.seconds, end: result.range.end.seconds, text: text))
                }
                return out
            }
            if let last = try await analyzer.analyzeSequence(from: file) {
                try await analyzer.finalizeAndFinish(through: last)
            } else {
                await analyzer.cancelAndFinishNow()
            }
            let data = try JSONEncoder().encode(Output(segments: try await collect.value))
            print(String(data: data, encoding: .utf8)!)
        } catch {
            fail("\(error)")
        }
    }
}
