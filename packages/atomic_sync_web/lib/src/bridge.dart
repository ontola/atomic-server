import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:typed_data';

import 'package:atomic_sync/atomic_sync.dart';

extension type _Module(JSObject _) implements JSObject {
  external _Bridge openAtomicWeb(JSFunction emit);
}

extension type _Bridge(JSObject _) implements JSObject {
  external JSPromise<JSString> call(String method, String args);
  external JSPromise<JSString> uploadFile(
      String parent, String filename, String mimetype, JSUint8Array bytes);
  external JSPromise<JSAny> readFile(String file);
  external bool isConnected();
}

/// The JavaScript side: `atomic_web.js`, built from browser/flutter-web.
class AtomicWebBridge {
  AtomicWebBridge._(this._events);

  late final _Bridge _js;
  final StreamController<StoreEvent> _events;
  final _connection = StreamController<void>.broadcast();

  /// Loads the bundle at [url], relative to the page's base address.
  static Future<AtomicWebBridge> load(String url) async {
    final bridge = AtomicWebBridge._(StreamController.broadcast());
    final module = _Module(
        await importModule(Uri.base.resolve(url).toString().toJS).toDart);
    bridge._js = module.openAtomicWeb(((JSString kind, JSString subject) {
      bridge._heard(kind.toDart, subject.toDart);
    }).toJS);
    return bridge;
  }

  /// Fires when the connection with the server opens or closes.
  Stream<void> get connection => _connection.stream;

  /// Changes and destroys, one at a time: a sync brings hundreds at once, and
  /// who waits for the next one must be back before it comes.
  Stream<StoreEvent> get events => _events.stream;

  final _queue = <String, StoreEvent>{};
  bool _draining = false;

  void _heard(String kind, String subject) {
    if (kind == 'connection') {
      _connection.add(null);
      return;
    }
    _queue.remove(subject);
    _queue[subject] = StoreEvent(
        kind == 'destroyed'
            ? ResourceEventKind.destroyed
            : ResourceEventKind.changed,
        subject);
    if (!_draining) {
      _draining = true;
      Timer.run(_next);
    }
  }

  void _next() {
    if (!_events.hasListener) _queue.clear();
    if (_queue.isEmpty) {
      _draining = false;
      return;
    }
    _events.add(_queue.remove(_queue.keys.first)!);
    Timer.run(_next);
  }

  /// Runs [method] of the bridge with [args], anything `jsonEncode` takes.
  Future<Object?> call(String method, [List<Object?> args = const []]) async =>
      _answer((await _js.call(method, jsonEncode(args)).toDart).toDart);

  Future<String> uploadFile(String parent, String filename, String mimetype,
          Uint8List bytes) async =>
      _answer(
          (await _js.uploadFile(parent, filename, mimetype, bytes.toJS).toDart)
              .toDart) as String;

  Future<Uint8List?> readFile(String file) async {
    final answer = await _js.readFile(file).toDart;
    if (answer.isA<JSUint8Array>()) return (answer as JSUint8Array).toDart;
    _answer((answer as JSString).toDart);
    return null;
  }

  bool get isConnected => _js.isConnected();

  static Object? _answer(String json) {
    final answer = jsonDecode(json) as Map<String, dynamic>;
    final error = answer['error'];
    if (error is! Map) return answer['ok'];
    throw StoreException(
        StoreErrorKind.values.asNameMap()[error['kind']] ??
            StoreErrorKind.other,
        '${error['message']}');
  }
}
