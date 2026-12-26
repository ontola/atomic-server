import AVFoundation
import Flutter

/// The microphone and the speaker of a live voice call (`NativeLiveAudio` in
/// packages/atomic_chat): 16-bit mono PCM at 24 kHz both ways, through one
/// engine with Apple's voice processing, which takes the phone's own sound out
/// of what the microphone hears.
///
/// Everything happens on `queue`; events go to Dart on the main thread. The
/// `audio` background mode in Info.plist keeps a call going with the screen
/// off.
final class LiveAudio: NSObject, FlutterStreamHandler {
  private static let rate = 24000.0
  /// 40 ms from the microphone, in bytes.
  private static let frameBytes = 1920

  private let queue = DispatchQueue(label: "live-audio", qos: .userInteractive)
  private let methods: FlutterMethodChannel
  private let frames: FlutterEventChannel
  /// Main thread only.
  private var sink: FlutterEventSink?

  // On `queue`.
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var observers: [NSObjectProtocol] = []
  private var before: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
  private let speech = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: LiveAudio.rate, channels: 1, interleaved: false)!
  private let wire = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: LiveAudio.rate, channels: 1, interleaved: true)!

  init(messenger: FlutterBinaryMessenger) {
    methods = FlutterMethodChannel(name: "atomic_chat/live_audio", binaryMessenger: messenger)
    frames = FlutterEventChannel(name: "atomic_chat/live_audio/events", binaryMessenger: messenger)
    super.init()
    frames.setStreamHandler(self)
    methods.setMethodCallHandler { [weak self] call, result in
      self?.handle(call, result) ?? result(FlutterMethodNotImplemented)
    }
  }

  func onListen(withArguments arguments: Any?, eventSink events: @escaping FlutterEventSink)
    -> FlutterError?
  {
    sink = events
    return nil
  }

  /// Dart is no longer there to hear the microphone (also a hot restart).
  func onCancel(withArguments arguments: Any?) -> FlutterError? {
    sink = nil
    queue.async { self.release() }
    return nil
  }

  private func handle(_ call: FlutterMethodCall, _ result: @escaping FlutterResult) {
    switch call.method {
    case "available":
      result(AVAudioSession.sharedInstance().isInputAvailable)
    case "start":
      guard AVAudioSession.sharedInstance().recordPermission == .granted else {
        return result(FlutterError(code: "denied", message: nil, details: nil))
      }
      queue.async {
        let error = self.start()
        DispatchQueue.main.async {
          result(error.map { FlutterError(code: $0, message: nil, details: nil) })
        }
      }
    case "play":
      if let pcm = (call.arguments as? FlutterStandardTypedData)?.data {
        queue.async { self.play(pcm) }
      }
      result(nil)
    case "flush":
      queue.async {
        // Stop drops what is scheduled, also the part being played.
        self.player?.stop()
        if self.engine?.isRunning == true { self.player?.play() }
      }
      result(nil)
    case "stop":
      queue.async {
        self.release()
        DispatchQueue.main.async { result(nil) }
      }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func emit(_ event: Any) {
    DispatchQueue.main.async { self.sink?(event) }
  }

  // MARK: - On `queue`

  /// Nil when both directions run, else the error's code.
  private func start() -> String? {
    release()
    let session = AVAudioSession.sharedInstance()
    before = (session.category, session.mode, session.categoryOptions)
    do {
      try session.setCategory(
        .playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
      try session.setPreferredIOBufferDuration(0.02)
      try session.setActive(true)
    } catch {
      release()
      // Refused during a phone call.
      let code = AVAudioSession.ErrorCode(rawValue: (error as NSError).code)
      return code == .insufficientPriority || code == .cannotInterruptOthers
        || code == .isBusy ? "busy" : "failed"
    }
    do {
      try open()
    } catch {
      NSLog("[voice] live audio could not start: \(error)")
      release()
      return "failed"
    }
    observe()
    emitRoute()
    return nil
  }

  private struct NoInput: Error {}

  private func open() throws {
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    let input = engine.inputNode
    try input.setVoiceProcessingEnabled(true)
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: speech)
    let heard = input.outputFormat(forBus: 0)
    guard heard.sampleRate > 0, heard.channelCount > 0,
      let mono = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: heard.sampleRate, channels: 1,
        interleaved: false),
      let converter = AVAudioConverter(from: mono, to: self.wire)
    else { throw NoInput() }
    let wire = self.wire
    var pending = Data()
    input.installTap(onBus: 0, bufferSize: 1024, format: heard) { [weak self] buffer, _ in
      // Voice processing can give more channels: the first is the voice.
      guard let self, let from = buffer.floatChannelData,
        let one = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength),
        let to = one.floatChannelData
      else { return }
      let count = Int(buffer.frameLength)
      let step = buffer.stride
      for i in 0..<count { to[0][i] = from[0][i * step] }
      one.frameLength = buffer.frameLength
      let room = AVAudioFrameCount(Double(count) * Self.rate / mono.sampleRate) + 32
      guard let out = AVAudioPCMBuffer(pcmFormat: wire, frameCapacity: room) else { return }
      var given = false
      var error: NSError?
      converter.convert(to: out, error: &error) { _, status in
        if given {
          status.pointee = .noDataNow
          return nil
        }
        given = true
        status.pointee = .haveData
        return one
      }
      guard error == nil, let samples = out.int16ChannelData else { return }
      pending.append(
        UnsafeBufferPointer(start: samples[0], count: Int(out.frameLength)))
      while pending.count >= Self.frameBytes {
        self.emit(FlutterStandardTypedData(bytes: Data(pending.prefix(Self.frameBytes))))
        pending = Data(pending.dropFirst(Self.frameBytes))
      }
    }
    self.engine = engine
    self.player = player
    engine.prepare()
    try engine.start()
    player.play()
  }

  private func close() {
    player?.stop()
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    player = nil
    engine = nil
  }

  private func play(_ pcm: Data) {
    let count = pcm.count / 2
    guard let player, engine?.isRunning == true, count > 0,
      let buffer = AVAudioPCMBuffer(pcmFormat: speech, frameCapacity: AVAudioFrameCount(count)),
      let to = buffer.floatChannelData
    else { return }
    pcm.withUnsafeBytes { raw in
      for i in 0..<count {
        let sample = raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
        to[0][i] = Float(Int16(littleEndian: sample)) / 32768
      }
    }
    buffer.frameLength = AVAudioFrameCount(count)
    player.scheduleBuffer(buffer, completionHandler: nil)
  }

  private func observe() {
    let center = NotificationCenter.default
    func on(_ name: Notification.Name, _ body: @escaping (Notification) -> Void) {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
          self?.queue.async { body(note) }
        })
    }
    // A phone call, or another app that takes the sound for itself.
    on(AVAudioSession.interruptionNotification) { [weak self] note in
      let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      if type == AVAudioSession.InterruptionType.began.rawValue { self?.lost("busy") }
    }
    on(AVAudioSession.mediaServicesWereResetNotification) { [weak self] _ in
      self?.lost("failed")
    }
    on(AVAudioSession.routeChangeNotification) { [weak self] _ in self?.emitRoute() }
    // Another microphone or speaker (a headset): the engine stopped, and its
    // formats can differ, so it is made again.
    on(.AVAudioEngineConfigurationChange) { [weak self] note in
      guard let self, let engine = self.engine, note.object as? AVAudioEngine === engine,
        !engine.isRunning
      else { return }
      self.close()
      do {
        try self.open()
      } catch {
        NSLog("[voice] live audio lost its route: \(error)")
        self.lost("failed")
      }
    }
  }

  /// The call cannot go on. Not left to Dart alone: the microphone is off
  /// either way.
  private func lost(_ why: String) {
    guard before != nil else { return }
    release()
    emit(["event": why])
  }

  private func emitRoute() {
    guard before != nil else { return }
    let name: String
    switch AVAudioSession.sharedInstance().currentRoute.outputs.first?.portType {
    case .builtInSpeaker: name = "speaker"
    case .builtInReceiver: name = "earpiece"
    case .bluetoothHFP, .bluetoothLE, .bluetoothA2DP: name = "bluetooth"
    case .headphones, .usbAudio: name = "wired"
    default: name = "default"
    }
    emit(["event": "route", "route": name])
  }

  /// Undoes everything `start` did, however far it came.
  private func release() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
    close()
    guard let (category, mode, options) = before else { return }
    before = nil
    let session = AVAudioSession.sharedInstance()
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
    try? session.setCategory(category, mode: mode, options: options)
  }
}
