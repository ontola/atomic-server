import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

/// Why a call to an MCP server failed, in words for the person.
class McpException implements Exception {
  const McpException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// Calls tools of one MCP server over HTTP (a POST per call, answered with
/// JSON or one server-sent event). No session, so only for servers that do
/// not ask for one.
class McpClient {
  McpClient(this.url,
      {http.Client? client,
      this.timeout = const Duration(seconds: 30),
      this.maxBytes = 2 * 1024 * 1024})
      : _client = client ?? http.Client();

  final Uri url;
  final http.Client _client;

  /// For the whole call, the answer included.
  final Duration timeout;

  /// The largest answer that is read.
  final int maxBytes;

  int _id = 0;

  /// The text of the result of [tool]; throws a [McpException] when it fails.
  Future<String> callTool(String tool, Map<String, Object?> arguments) async {
    final id = ++_id;
    final String body;
    try {
      body = await _post({
        'jsonrpc': '2.0',
        'id': id,
        'method': 'tools/call',
        'params': {'name': tool, 'arguments': arguments},
      }).timeout(timeout);
    } on TimeoutException {
      throw McpException('${url.host} did not answer within '
          '${timeout.inSeconds} seconds. Try again later.');
    } on http.ClientException {
      throw McpException('${url.host} could not be reached. Check the '
          'internet connection.');
    }
    final message = _message(body, id);
    if (message == null) {
      throw McpException('${url.host} gave an answer that cannot be read.');
    }
    if (message['error'] case final Map error) {
      throw _failure('${error['message'] ?? 'Unknown error'}');
    }
    final result = message['result'];
    final content = result is Map ? result['content'] : null;
    final text = [
      if (content is List)
        for (final c in content)
          if (c is Map && c['type'] == 'text') '${c['text']}',
    ].join('\n\n');
    if (result is Map && result['isError'] == true) throw _failure(text);
    return text;
  }

  Future<String> _post(Map<String, Object?> message) async {
    final request = http.Request('POST', url)
      ..followRedirects = false
      ..headers['content-type'] = 'application/json'
      ..headers['accept'] = 'application/json, text/event-stream'
      ..body = jsonEncode(message);
    final response = await _client.send(request);
    final bytes = <int>[];
    await for (final chunk in response.stream) {
      bytes.addAll(chunk);
      if (bytes.length > maxBytes) {
        throw McpException('The answer of ${url.host} is too large.');
      }
    }
    final status = response.statusCode;
    if (status == 429) throw _rateLimited();
    if (status == 401 || status == 402 || status == 403) {
      throw McpException('${url.host} refused the request (HTTP $status).');
    }
    if (status < 200 || status >= 300) {
      throw McpException('${url.host} failed (HTTP $status). Try again later.');
    }
    return utf8.decode(bytes, allowMalformed: true);
  }

  McpException _rateLimited() => McpException('${url.host} gets too many '
      'requests right now (its free limit). Try again later.');

  McpException _failure(String text) {
    if (RegExp(r'rate.?limit|too many requests|\b429\b', caseSensitive: false)
        .hasMatch(text)) {
      return _rateLimited();
    }
    final line = text.trim();
    return McpException(line.isEmpty
        ? '${url.host} could not do this.'
        : '${url.host}: ${line.length > 500 ? line.substring(0, 500) : line}');
  }

  static Map<String, dynamic>? _message(String body, int id) {
    Map<String, dynamic>? read(String text) {
      try {
        final v = jsonDecode(text);
        // An error about the request as a whole has no id.
        if (v is Map<String, dynamic> &&
            (v['id'] == id || (v['id'] == null && v['error'] is Map))) {
          return v;
        }
      } on FormatException {
        // Not this one.
      }
      return null;
    }

    final whole = read(body);
    if (whole != null) return whole;
    for (final event in body.split(RegExp(r'\r?\n\r?\n'))) {
      final data = [
        for (final line in const LineSplitter().convert(event))
          if (line.startsWith('data:')) line.substring(5).trimLeft(),
      ].join('\n');
      if (data.isEmpty) continue;
      final message = read(data);
      if (message != null) return message;
    }
    return null;
  }
}
