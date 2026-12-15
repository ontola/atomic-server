import AppKit
import AVFoundation
import ScreenCaptureKit

public typealias MeetingCallback = @convention(c) (UInt32, Int32, UnsafePointer<Float>?, Int32) -> Void

// The Rust caller holds its session lock while enqueueing these commands.
// All state transitions and callbacks happen later, on the main queue.
private enum AudioMode: Int32 {
    case mic = 0, shared = 1, system = 2
}

@_cdecl("atomic_meeting_start")
public func start(_ id: UInt32, _ rawMode: Int32, _ callback: @escaping MeetingCallback) {
    DispatchQueue.main.async {
        guard #available(macOS 15, *), let mode = AudioMode(rawValue: rawMode), MeetingAudio.current == nil else {
            callback(id, 4, nil, 0)
            return
        }
        let session = MeetingAudio(id: id, callback: callback)
        MeetingAudio.current = session
        session.begin(mode: mode)
    }
}

@_cdecl("atomic_meeting_stop")
public func stop(_ id: UInt32) {
    DispatchQueue.main.async {
        if #available(macOS 15, *), let session = MeetingAudio.current, session.id == id {
            session.finish(5)
        }
    }
}

// ScreenCaptureKit delivers the microphone at its native device rate, even
// when the application's output is already at 16 kHz. Keep independent
// resamplers and hand small batches of PCM to Rust without writing files.
@available(macOS 15, *)
private final class AudioChannel {
    private static let mono = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
    private var converter: AVAudioConverter?
    private var samples = [Float]()
    let kind: Int32

    init(_ kind: Int32) { self.kind = kind }

    func append(_ buffer: CMSampleBuffer, to session: MeetingAudio) throws {
        guard buffer.isValid, buffer.dataReadiness == .ready, buffer.numSamples > 0 else { return }
        guard let description = buffer.formatDescription else { throw CaptureError.format }
        let format = AVAudioFormat(cmAudioFormatDescription: description)
        guard format.sampleRate > 0,
              let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(buffer.numSamples))
        else { throw CaptureError.format }
        input.frameLength = input.frameCapacity
        try buffer.copyPCMData(fromRange: 0..<buffer.numSamples, into: input.mutableAudioBufferList)
        if converter?.inputFormat != format {
            converter = AVAudioConverter(from: format, to: Self.mono)
            converter?.downmix = true
            converter?.primeMethod = .none
        }
        let capacity = ceil(Double(input.frameLength) * Self.mono.sampleRate / format.sampleRate) + 32
        guard let converter,
              let output = AVAudioPCMBuffer(pcmFormat: Self.mono, frameCapacity: AVAudioFrameCount(capacity))
        else { throw CaptureError.format }

        var supplied = false
        let status = converter.convert(to: output, error: nil) { _, flag in
            if supplied {
                flag.pointee = .noDataNow
                return nil
            }
            supplied = true
            flag.pointee = .haveData
            return input
        }
        guard status != .error, let channel = output.floatChannelData else { throw CaptureError.format }
        samples.append(contentsOf: UnsafeBufferPointer(start: channel[0], count: Int(output.frameLength)))
        if samples.count >= 2_400 { flush(to: session) }
    }

    func flush(to session: MeetingAudio) {
        guard !samples.isEmpty else { return }
        samples.withUnsafeBufferPointer {
            session.callback(session.id, kind, $0.baseAddress, Int32($0.count))
        }
        samples.removeAll(keepingCapacity: true)
    }
}

private enum CaptureError: Error { case format }

@available(macOS 15, *)
private final class MeetingAudio: NSObject, SCContentSharingPickerObserver, SCStreamOutput,
    SCStreamDelegate, AVCaptureAudioDataOutputSampleBufferDelegate {
    static var current: MeetingAudio?
    let id: UInt32
    let callback: MeetingCallback
    private let mic = AudioChannel(1)
    private let app = AudioChannel(2)
    private var picking = false
    private var usesPicker = false
    private var activity: NSObjectProtocol?
    private var alert: NSAlert?
    private var stream: SCStream?
    private var micSession: AVCaptureSession?
    private var stopItem: NSStatusItem?
    private var started = false
    private var closed = false

    init(id: UInt32, callback: @escaping MeetingCallback) {
        self.id = id
        self.callback = callback
    }

    func begin(mode: AudioMode) {
        if mode == .shared {
            let picker = SCContentSharingPicker.shared
            var config = SCContentSharingPickerConfiguration()
            config.allowedPickerModes = [.singleApplication]
            if let bundle = Bundle.main.bundleIdentifier { config.excludedBundleIDs = [bundle] }
            config.allowsChangingSelectedContent = false
            picker.defaultConfiguration = config
            picker.add(self)
            usesPicker = true
            picking = true
            picker.isActive = true
            picker.present(using: .application)
        } else {
            // Require a native action even after the OS permission is remembered.
            guard let window = NSApp.keyWindow ?? NSApp.mainWindow else { return finish(4) }
            let prompt = NSAlert()
            if mode == .system {
                prompt.messageText = "Listen to your microphone and all apps?"
                prompt.informativeText = "Atomic will send microphone and app audio for transcription, including other calls and alerts. Use Stop in the menu bar to finish."
            } else {
                prompt.messageText = "Use the microphone for meeting transcription?"
                prompt.informativeText = "Atomic will send your microphone audio for transcription."
            }
            prompt.addButton(withTitle: "Start listening")
            prompt.addButton(withTitle: "Cancel")
            alert = prompt
            prompt.beginSheetModal(for: window) { [weak self] response in
                guard let self, !self.closed else { return }
                self.alert = nil
                guard response == .alertFirstButtonReturn else { return self.finish(3) }
                if mode == .system { self.selectSystemAudio() }
                else { self.authorize(nil) }
            }
        }
    }

    // A display filter with no exclusions follows all apps, including new
    // ones. Only attach audio outputs. No frames are requested by Atomic.
    private func selectSystemAudio() {
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, error in
            DispatchQueue.main.async {
                guard let self, !self.closed else { return }
                guard error == nil, let displays = content?.displays,
                      let display = displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? displays.first
                else { return self.finish(4) }
                self.authorize(SCContentFilter(display: display, excludingWindows: []))
            }
        }
    }

    func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        DispatchQueue.main.async { [weak self] in self?.finish(3) }
    }

    func contentSharingPickerStartDidFailWithError(_ error: Error) {
        DispatchQueue.main.async { [weak self] in self?.finish(4) }
    }

    func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter,
                              for stream: SCStream?) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.picking, !self.closed else { return }
            self.picking = false
            self.authorize(filter)
        }
    }

    private func authorize(_ filter: SCContentFilter?) {
        AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
            DispatchQueue.main.async {
                guard let self, !self.closed else { return }
                guard granted else { return self.finish(4) }
                do {
                    if let filter { try self.captureStream(filter) }
                    else { try self.captureMicrophone() }
                } catch {
                    self.finish(4)
                }
            }
        }
    }

    private func captureStream(_ filter: SCContentFilter) throws {
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        // All apps can include an Atomic call. The single-app picker excludes Atomic.
        config.excludesCurrentProcessAudio = usesPicker
        config.captureMicrophone = true
        config.channelCount = 1
        config.sampleRate = 16_000
        // ScreenCaptureKit still has a video configuration. Never register
        // a screen output, so no frame is delivered to Atomic.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        let source = SCStream(filter: filter, configuration: config, delegate: self)
        stream = source
        try source.addStreamOutput(self, type: .audio, sampleHandlerQueue: .main)
        try source.addStreamOutput(self, type: .microphone, sampleHandlerQueue: .main)
        source.startCapture { [weak self] error in
            DispatchQueue.main.async {
                guard let self, !self.closed else {
                    if error == nil { source.stopCapture() }
                    return
                }
                if error != nil { self.finish(4) }
                else { self.ready() }
            }
        }
    }

    private func captureMicrophone() throws {
        guard let device = AVCaptureDevice.default(for: .audio) else { throw CaptureError.format }
        let session = AVCaptureSession()
        let input = try AVCaptureDeviceInput(device: device)
        let output = AVCaptureAudioDataOutput()
        guard session.canAddInput(input) else { throw CaptureError.format }
        session.addInput(input)
        guard session.canAddOutput(output) else { throw CaptureError.format }
        session.addOutput(output)
        output.setSampleBufferDelegate(self, queue: .main)
        micSession = session
        for name in [AVCaptureSession.runtimeErrorNotification, AVCaptureSession.didStopRunningNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(microphoneStopped(_:)),
                                                   name: name, object: session)
        }
        session.startRunning()
        guard session.isRunning else { throw CaptureError.format }
        ready()
    }

    @objc private func microphoneStopped(_ notification: Notification) {
        // AVFoundation can notify on its own queue during a blocking session call.
        DispatchQueue.main.async { [weak self] in self?.finish(4) }
    }

    private func ready() {
        started = true
        // Keep processing audio when the meeting window is behind another app.
        activity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep, reason: "Transcribing a meeting"
        )
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = NSImage(systemSymbolName: "stop.circle.fill", accessibilityDescription: "Stop listening")
        item.button?.toolTip = "Stop listening in Atomic"
        item.button?.target = self
        item.button?.action = #selector(userStopped)
        stopItem = item
        callback(id, 0, nil, 0)
    }

    @objc private func userStopped() { finish(3) }

    func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer,
                       from connection: AVCaptureConnection) {
        accept(sample, mic)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
                of type: SCStreamOutputType) {
        if type == .microphone { accept(sample, mic) }
        if type == .audio { accept(sample, app) }
    }

    private func accept(_ sample: CMSampleBuffer, _ channel: AudioChannel) {
        guard started, !closed else { return }
        do { try channel.append(sample, to: self) }
        catch { finish(4) }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async { [weak self] in
            self?.finish((error as NSError).code == SCStreamError.userStopped.rawValue ? 3 : 4)
        }
    }

    // A temporarily inactive stream can resume when its windows reappear.
    // Only an explicit stop or didStopWithError ends an open stream.

    func finish(_ code: Int32) {
        guard !closed else { return }
        closed = true
        if let stopItem { NSStatusBar.system.removeStatusItem(stopItem) }
        if let alert { alert.window.sheetParent?.endSheet(alert.window, returnCode: .cancel) }
        if usesPicker {
            let picker = SCContentSharingPicker.shared
            picker.remove(self)
            picker.isActive = false
        }
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        activity = nil
        if let micSession {
            NotificationCenter.default.removeObserver(self, name: nil, object: micSession)
            micSession.stopRunning()
        }
        stream?.stopCapture()
        stream = nil
        micSession = nil
        mic.flush(to: self)
        app.flush(to: self)
        Self.current = nil
        callback(id, code, nil, 0)
    }
}
