import 'dart:async';
import 'dart:io' show CompressionOptions, WebSocket, WebSocketException;

/// The socket of a live call: JSON text both ways.
abstract interface class LiveSocket {
  /// The messages; done when the connection is gone.
  Stream<dynamic> get messages;
  void send(String text);
  Future<void> close();

  /// Why the other side closed, once [messages] is done.
  String? get closeReason;
}

/// The server refused the call before it began.
class LiveRefused implements Exception {
  const LiveRefused(this.status);

  /// The HTTP status of the refused upgrade.
  final int status;

  @override
  String toString() => 'LiveRefused($status)';
}

/// What an account's live voice costs, from `GET /api/ai/live/status`.
class LiveVoiceStatus {
  const LiveVoiceStatus(
      {required this.enabled, this.creditsPerMinute, this.direct = false});

  factory LiveVoiceStatus.fromJson(Map<String, dynamic> json) =>
      LiveVoiceStatus(
        enabled: json['enabled'] == true,
        creditsPerMinute: json['credits_per_minute'] as num?,
        direct: json['via'] == 'openai',
      );

  final bool enabled;

  /// Null when the account does not say.
  final num? creditsPerMinute;

  /// The account's server sends the call to OpenAI itself, not through
  /// OpenRouter.
  final bool direct;
}

/// A way to talk with GPT-Live: through the account, or with the person's
/// own OpenRouter key. Both speak the same protocol.
class LiveVoice {
  const LiveVoice(
      {required this.connect, required this.status, this.ownKey = false});

  /// Live voice at [url], with [headers] on the upgrade request.
  factory LiveVoice.at(
    Uri url,
    Map<String, String> Function() headers, {
    required Future<LiveVoiceStatus?> Function() status,
    bool ownKey = false,
  }) =>
      LiveVoice(
        connect: () => _DartSocket.connect(url, headers()),
        status: status,
        ownKey: ownKey,
      );

  /// Opens the socket. Throws a [LiveRefused] when the server says no.
  final Future<LiveSocket> Function() connect;

  /// Null or not enabled: not offered here.
  final Future<LiveVoiceStatus?> Function() status;

  /// Paid to OpenRouter by the person, not with the account's credits.
  final bool ownKey;
}

class _DartSocket implements LiveSocket {
  _DartSocket(this._socket);
  final WebSocket _socket;

  static Future<LiveSocket> connect(
      Uri url, Map<String, String> headers) async {
    try {
      final socket = await WebSocket.connect(
        '$url',
        headers: headers,
        // Audio as base64 does not get smaller, it only costs battery.
        compression: CompressionOptions.compressionOff,
      );
      // A dead network is noticed within two of these.
      socket.pingInterval = const Duration(seconds: 8);
      return _DartSocket(socket);
    } on WebSocketException catch (e) {
      final status = e.httpStatusCode;
      if (status != null) throw LiveRefused(status);
      rethrow;
    }
  }

  @override
  Stream<dynamic> get messages => _socket;
  @override
  void send(String text) => _socket.add(text);
  @override
  Future<void> close() => _socket.close();
  @override
  String? get closeReason => _socket.closeReason;
}
