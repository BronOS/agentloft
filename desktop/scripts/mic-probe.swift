// The macOS half of the microphone probe (scripts/mic-probe.mjs runs it in a tab of a daemon started by launchd).
// Records the default input for N seconds and prints {"peak": …, "frames": …}; on a denial prints {"denied": true}
// and exits 1. No sound is written anywhere. The permission prompt is the system's, attributed to the daemon.

import AVFoundation
import Foundation

let seconds = Double(CommandLine.arguments.dropFirst().first ?? "1") ?? 1

func done(_ json: String, _ code: Int32) -> Never {
  print(json)
  exit(code)
}

let wait = DispatchSemaphore(value: 0)
var granted = false
switch AVCaptureDevice.authorizationStatus(for: .audio) {
case .authorized: granted = true
case .notDetermined:
  AVCaptureDevice.requestAccess(for: .audio) { ok in
    granted = ok
    wait.signal()
  }
  wait.wait()
default: granted = false
}
if !granted { done("{\"denied\": true}", 1) }

let engine = AVAudioEngine()
let input = engine.inputNode
let format = input.outputFormat(forBus: 0)
var peak: Float = 0
var frames = 0
input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
  guard let data = buffer.floatChannelData else { return }
  let n = Int(buffer.frameLength)
  for i in 0..<n { peak = max(peak, abs(data[0][i])) }
  frames += n
}
do { try engine.start() } catch { done("{\"error\": \"\(error.localizedDescription)\"}", 2) }
Thread.sleep(forTimeInterval: seconds)
engine.stop()
done("{\"peak\": \(peak), \"frames\": \(frames)}", 0)
