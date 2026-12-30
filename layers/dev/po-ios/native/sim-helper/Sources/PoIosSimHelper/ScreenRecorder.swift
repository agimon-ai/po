import AVFoundation
import CoreMediaIO
import Darwin
import Foundation

// `po-ios-sim-helper record-screen <device name> <file> <max seconds>` records the screen of an iPhone connected by
// USB the way QuickTime does, as a QuickTime movie, until SIGINT or SIGTERM or the time limit. macOS treats the
// phone as a camera, so the process that started Po needs Camera consent. A failure prints `ERROR: <reason>` on
// stderr and exits 1.

func failRecording(_ reason: String) -> Never {
  FileHandle.standardError.write(Data("ERROR: \(reason)\n".utf8))
  exit(1)
}

final class RecordingDelegate: NSObject, AVCaptureFileOutputRecordingDelegate {
  func fileOutput(
    _ output: AVCaptureFileOutput, didFinishRecordingTo url: URL, from connections: [AVCaptureConnection], error: Error?
  ) {
    // Reaching the time limit reports an error that still carries a finished file.
    guard let error else { exit(0) }
    let finished = (error as NSError).userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool ?? false
    if finished { exit(0) }
    failRecording("The recording failed: \(error.localizedDescription)")
  }
}

/// Set on the main thread once the movie file output starts; read by the stop signal handler.
nonisolated(unsafe) var recordingStarted = false

func recordScreen(_ args: [String]) -> Never {
  guard args.count == 3, let maxSeconds = Double(args[2]), maxSeconds > 0 else {
    failRecording("Usage: po-ios-sim-helper record-screen <device name> <file> <max seconds>")
  }
  let name = args[0]
  let output = AVCaptureMovieFileOutput()
  // Handlers come first: setup can take seconds, and a stop sent meanwhile must not be lost.
  nonisolated(unsafe) let recording = output
  let stops = [SIGINT, SIGTERM].map { stopSignal in
    signal(stopSignal, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: stopSignal, queue: .global())
    source.setEventHandler {
      if !recordingStarted { failRecording("Stopped before the iPhone screen started recording.") }
      recording.stopRecording()
    }
    source.resume()
    return source
  }
  // Phones appear as capture devices only after this opt-in.
  var allowAddress = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
  var allow: UInt32 = 1
  CMIOObjectSetPropertyData(
    CMIOObjectID(kCMIOObjectSystemObject), &allowAddress, 0, nil, UInt32(MemoryLayout<UInt32>.size), &allow)

  if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
    let answered = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .video) { _ in answered.signal() }
    answered.wait()
  }
  guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
    failRecording(
      "macOS denied Camera access, which USB screen recording needs. Allow Po in System Settings > Privacy & Security > Camera, then restart Po."
    )
  }

  // The phone shows up a moment after the opt-in. CoreMediaIO exposes no UDID, so the device name identifies it.
  var matches: [AVCaptureDevice] = []
  for _ in 0..<40 {
    matches = AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed, position: .unspecified)
      .devices.filter { $0.localizedName == name }
    if !matches.isEmpty { break }
    // Device arrival is delivered on the main run loop, so it must turn while waiting.
    RunLoop.main.run(until: Date().addingTimeInterval(0.25))
  }
  guard matches.count == 1, let device = matches.first else {
    failRecording(
      matches.isEmpty
        ? "No USB screen capture device is named \(name). Connect the iPhone by cable, unlock it and trust this Mac."
        : "\(matches.count) USB devices are named \(name). Rename one in Settings > General > About to record it.")
  }

  let session = AVCaptureSession()
  output.maxRecordedDuration = CMTime(seconds: maxSeconds, preferredTimescale: 600)
  do {
    let input = try AVCaptureDeviceInput(device: device)
    guard session.canAddInput(input), session.canAddOutput(output) else {
      failRecording("The iPhone screen cannot be recorded right now; QuickTime or another app may be using it.")
    }
    session.addInput(input)
    session.addOutput(output)
  } catch {
    failRecording("Could not open the iPhone screen: \(error.localizedDescription)")
  }
  session.startRunning()
  let delegate = RecordingDelegate()
  output.startRecording(to: URL(fileURLWithPath: args[1]), recordingDelegate: delegate)
  recordingStarted = true
  withExtendedLifetime((session, delegate, stops)) { dispatchMain() }
}
