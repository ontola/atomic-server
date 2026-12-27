import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' show Translate;
import 'package:flutter/foundation.dart';

import 'assistant_api.dart';
import 'resource_view.dart';
import 'package:atomic_embed/atomic_embed.dart';

/// A tool the web app offers its AI chat: what the model is told of it.
class ToolDef {
  final String name;
  final String description;

  /// The JSON Schema of its input.
  final Map<String, dynamic> parameters;

  const ToolDef({
    required this.name,
    required this.description,
    required this.parameters,
  });

  /// `{name, description, parameters}`, as the web page lists its tools;
  /// null when [json] is no tool.
  static ToolDef? fromJson(Object? json) {
    if (json is! Map) return null;
    final name = json['name'];
    if (name is! String || name.isEmpty) return null;
    final parameters = json['parameters'];
    return ToolDef(
      name: name,
      description:
          json['description'] is String ? json['description'] as String : '',
      parameters: parameters is Map
          ? Map<String, dynamic>.from(parameters)
          : {'type': 'object', 'properties': <String, dynamic>{}},
    );
  }
}

/// The web app's AI tools, run by the web app: the tool list and the system
/// prompt come from the page, and every call is `{name, args}` sent to it
/// (the page runs `useAtomicTools`, so a tool does what it does in the web
/// chat; its writes go through the page's store to this device's).
abstract class WebToolBridge {
  /// The tools the model may be given.
  Future<List<ToolDef>> listTools();

  /// The web chat's system prompt for the current drive.
  Future<String> systemPrompt();

  /// Runs [name] with [args]; the result as the web chat gives it to the
  /// model (text, usually JSON). A failing tool answers `{"error": …}`; a
  /// page that cannot be reached throws.
  Future<String> run(String name, Map<String, dynamic> args);
}

/// An edit of the model, saved already, that the person can keep or undo.
class PendingChange {
  final String subject;
  final String title;

  /// A short line on what changed, e.g. `Changed name, text`.
  final String summary;

  const PendingChange(
      {required this.subject, required this.title, this.summary = ''});

  /// [summary] in the language of [t]. The web app's page gives its own as it is.
  String summaryIn(Translate t) => summary;

  /// `{subject, title, summary}`; null when [json] is no change.
  static PendingChange? fromJson(Object? json) {
    if (json is! Map || json['subject'] is! String) return null;
    final subject = json['subject'] as String;
    final title = json['title'];
    final summary = json['summary'];
    return PendingChange(
      subject: subject,
      title: title is String && title.isNotEmpty ? title : subject,
      summary: summary is String ? summary : '',
    );
  }
}

/// Holds the model's edits for review, as the web chat does: each is saved at
/// once and can be undone. A [WebToolBridge] whose page does that is one, and a
/// host has one for its own tools (`ChatScreen.changes`). Each call answers the
/// edits still in review.
abstract class ReviewableBridge {
  /// The edits in review now.
  Future<List<PendingChange>> pendingChanges();

  /// Keeps the edits of [subject], or all of them: ends their review.
  Future<List<PendingChange>> acceptChanges([String? subject]);

  /// Undoes the edits of [subject], or all of them.
  Future<List<PendingChange>> revertChanges([String? subject]);
}

/// A [ReviewableBridge] whose undo leaves alone what somebody changed after the
/// model did. The chat says which edits those were.
abstract interface class PartialUndo implements ReviewableBridge {
  /// What the last [revertChanges] left as it is now.
  List<PendingChange> get leftAlone;
}

List<PendingChange> _parseChanges(String json) {
  final decoded = jsonDecode(json);
  final changes = <PendingChange>[];
  if (decoded is List) {
    for (final c in decoded) {
      final change = PendingChange.fromJson(c);
      if (change != null) changes.add(change);
    }
  }
  return changes;
}

/// Async calls to the page over its JavaScript channel, as the page's
/// `atomicEmbed.aiCall(id, method, args)` answers them: a message
/// `{method: 'aiResult', callId, ok, payload}` on the channel. (A script run
/// in a web view does not wait for a promise, so the answer comes back as a
/// message.)
class AiCallChannel {
  /// [runScript] runs a script in the page; [ready] completes when the page
  /// is up (calls wait for it).
  AiCallChannel({required this.runScript, Future<void>? ready})
      : _ready = ready ?? Future.value();

  final Future<void> Function(String script) runScript;
  final Future<void> _ready;
  final _pending = <int, Completer<String>>{};
  int _next = 0;

  /// Calls [method] (`tools`, `prompt` or `run`) of the page with [args]; the
  /// answer's payload. Throws what the page threw, or a [TimeoutException].
  Future<String> call(
    String method,
    List<Object?> args, {
    Duration timeout = const Duration(seconds: 60),
  }) async {
    final id = ++_next;
    final done = _pending[id] = Completer<String>();
    final awake = _keepAwake();
    try {
      await _ready.timeout(timeout);
      await runScript('window.atomicEmbed.aiCall($id,${jsonEncode(method)},'
          '${jsonEncode(args)})');
      return await done.future.timeout(timeout);
    } finally {
      awake?.cancel();
      _pending.remove(id);
    }
  }

  /// macOS suspends a web view that is in no window: `create_table` stopped at
  /// the first timer it waited for and never went on. Any script wakes the
  /// page for a second or so.
  ///
  /// Measured on macOS 27.3: a timer of 100 ms did not run for 8 s, and
  /// `create_table` (3.2 s) was not done after 40 s. With a script every
  /// 100, 500, 1000 or 3000 ms it was, as with `WKPreferences`'
  /// `inactiveSchedulingPolicy` on `none` or `throttle`. That is the setting
  /// for this, but webview_flutter does not have it, and a plugin cannot reach
  /// the web view on macOS (flutter/flutter#186911). An iPhone simulator
  /// (iOS 27.2) only slowed the timers down to one a second, awake or not.
  Timer? _keepAwake() => defaultTargetPlatform == TargetPlatform.macOS
      ? Timer.periodic(const Duration(milliseconds: 500),
          (_) => unawaited(runScript('void 0').catchError((Object _) {})))
      : null;

  /// Hands a message of the page's channel over; true when it was an answer
  /// of this channel.
  bool handleMessage(String message) {
    if (!message.contains('"aiResult"')) return false;
    final Object? json;
    try {
      json = jsonDecode(message);
    } catch (_) {
      return false;
    }
    if (json is! Map || json['method'] != 'aiResult') return false;
    final done = _pending[json['callId']];
    if (done == null || done.isCompleted) return true;
    final payload = json['payload'];
    if (json['ok'] == true) {
      done.complete(payload is String ? payload : jsonEncode(payload));
    } else {
      done.completeError(StateError('$payload'));
    }
    return true;
  }

  /// Fails every call still waiting (the page is gone).
  void close([Object error = 'closed']) {
    for (final c in _pending.values) {
      if (!c.isCompleted) c.completeError(StateError('$error'));
    }
    _pending.clear();
  }
}

/// A [WebToolBridge] over an [AiCallChannel]. The tool list is kept for the
/// session ([invalidate] when the drive changes).
class ChannelToolBridge implements WebToolBridge, ReviewableBridge {
  ChannelToolBridge(this.channel);

  final AiCallChannel channel;
  Future<List<ToolDef>>? _tools;

  void invalidate() => _tools = null;

  @override
  Future<List<ToolDef>> listTools() {
    final cached = _tools;
    if (cached != null) return cached;
    final fresh = _tools = () async {
      final json = jsonDecode(await channel.call('tools', const []));
      final defs = <ToolDef>[];
      if (json is List) {
        for (final t in json) {
          final def = ToolDef.fromJson(t);
          if (def != null) defs.add(def);
        }
      }
      return defs;
    }();
    // A failure is not kept: the next run asks again.
    fresh.catchError((Object _) {
      if (identical(_tools, fresh)) _tools = null;
      return <ToolDef>[];
    });
    return fresh;
  }

  @override
  Future<String> systemPrompt() => channel.call('prompt', const []);

  @override
  Future<String> run(String name, Map<String, dynamic> args) =>
      channel.call('run', [name, jsonEncode(args)]);

  @override
  Future<List<PendingChange>> pendingChanges() async =>
      _parseChanges(await channel.call('changes', const []));

  @override
  Future<List<PendingChange>> acceptChanges([String? subject]) async =>
      _parseChanges(await channel.call('accept', [subject]));

  @override
  Future<List<PendingChange>> revertChanges([String? subject]) async =>
      _parseChanges(await channel.call('revert', [subject]));
}

/// Only the tools [names] of [inner]: for a host that wants some of the web
/// app's tools (the app builder, say) next to its own. The others are not
/// listed, and refused when the model calls them all the same.
///
/// [prompt] stands in for the web app's system prompt: null keeps the web
/// app's, an empty one drops it ([HostedAi] then uses its own).
///
/// Keep one for as long as [inner]: [HostedAi] remembers what it read per
/// bridge. Closing [inner] stays with whoever made it.
class SelectedToolBridge implements WebToolBridge, ReviewableBridge {
  SelectedToolBridge(this.inner, {required Iterable<String> names, this.prompt})
      : names = Set.unmodifiable(names);

  final WebToolBridge inner;
  final Set<String> names;
  final String? prompt;

  @override
  Future<List<ToolDef>> listTools() async => [
        for (final t in await inner.listTools())
          if (names.contains(t.name)) t,
      ];

  @override
  Future<String> systemPrompt() async => prompt ?? await inner.systemPrompt();

  @override
  Future<String> run(String name, Map<String, dynamic> args) async =>
      names.contains(name)
          ? inner.run(name, args)
          : jsonEncode({'error': 'The tool $name is not available here.'});

  ReviewableBridge? get _reviewer {
    final bridge = inner;
    return bridge is ReviewableBridge ? bridge as ReviewableBridge : null;
  }

  // Nothing is in review on a bridge without reviews.
  @override
  Future<List<PendingChange>> pendingChanges() async =>
      await _reviewer?.pendingChanges() ?? const [];

  @override
  Future<List<PendingChange>> acceptChanges([String? subject]) async =>
      await _reviewer?.acceptChanges(subject) ?? const [];

  @override
  Future<List<PendingChange>> revertChanges([String? subject]) async =>
      await _reviewer?.revertChanges(subject) ?? const [];
}

/// The web app's tools in a hidden web view: the embedded page loaded as
/// `?ai=1&drive=…`, which shows nothing and only offers its tools. It reads
/// and writes this device's store through [api], like any embedded page. The
/// page loads on the first use.
class WebViewToolBridge implements WebToolBridge, ReviewableBridge {
  WebViewToolBridge({required this.api, required this.drive});

  final AssistantApi api;

  /// The drive the tools work on (its subject); empty while unknown.
  final Future<String> Function() drive;

  Future<ChannelToolBridge>? _opening;
  ChannelToolBridge? _bridge;
  WarmPage? _page;
  bool _closed = false;

  /// Makes the page for [url]. A test swaps it.
  @visibleForTesting
  static Future<WarmPage> Function(
      Uri url, void Function(String message) onMessage)? pageFactory;

  /// One page, also for calls that come while it is made (an answer asks for
  /// the tools and the prompt at once). A failure is not kept.
  Future<ChannelToolBridge> _open() =>
      _opening ??= _openPage().catchError((Object e, StackTrace st) {
        _opening = null;
        return Future<ChannelToolBridge>.error(e, st);
      });

  Future<ChannelToolBridge> _openPage() async {
    final driveSubject = await drive();
    // The page puts the classes of an app or a table in the drive's default
    // ontology and does not make one. Before the page reads the drive.
    if (driveSubject.isNotEmpty) {
      try {
        await api.embedCall(
            'ensureDefaultOntology', jsonEncode([driveSubject]));
      } catch (e) {
        debugPrint('[ai] no default ontology for $driveSubject: $e');
      }
    }
    final factory = pageFactory;
    final Uri url;
    if (factory == null) {
      final server = await ResourceView.serverFactory();
      url = server.page.replace(queryParameters: {
        'ai': '1',
        if (driveSubject.isNotEmpty) 'drive': driveSubject,
      });
    } else {
      url = Uri(path: '/embed.html', queryParameters: {
        'ai': '1',
        if (driveSubject.isNotEmpty) 'drive': driveSubject,
      });
    }
    late final AiCallChannel channel;
    late final WarmPage page;
    void onMessage(String message) {
      if (channel.handleMessage(message)) return;
      unawaited(_answer(page, message));
    }

    page = factory != null
        ? await factory(url, onMessage)
        : await WebViewEmbedPage.create(url,
            onMessage: onMessage, pollReady: true);
    if (_closed) {
      page.release();
      throw StateError('closed');
    }
    channel =
        AiCallChannel(runScript: page.runJavaScript, ready: page.whenReady);
    _page = page;
    return _bridge = ChannelToolBridge(channel);
  }

  /// A call of the page to the store: read or written through [api].
  Future<void> _answer(WarmPage page, String message) async {
    final Map<String, dynamic> request;
    try {
      request = jsonDecode(message) as Map<String, dynamic>;
    } catch (_) {
      return;
    }
    final id = request['id'];
    final method = request['method'];
    if (id is! int || method is! String) return;
    String reply;
    try {
      // Nothing here is shown or opened: the page's reports are acknowledged.
      final answer = const {
        'opened',
        'theme',
        'sidebarIcons',
        'openNative',
        'askAssistant',
      }.contains(method)
          ? 'false'
          : await api.embedCall(
              method, jsonEncode(request['args'] ?? const []));
      reply = 'true,${jsonEncode(answer)}';
    } catch (e) {
      reply = 'false,${jsonEncode('$e')}';
    }
    try {
      await page.runJavaScript('window.__atomicReply($id,$reply)');
    } catch (_) {}
  }

  @override
  Future<List<ToolDef>> listTools() async => (await _open()).listTools();

  @override
  Future<String> systemPrompt() async => (await _open()).systemPrompt();

  @override
  Future<String> run(String name, Map<String, dynamic> args) async =>
      (await _open()).run(name, args);

  // A page that never opened holds nothing.
  @override
  Future<List<PendingChange>> pendingChanges() async =>
      await _bridge?.pendingChanges() ?? const [];

  @override
  Future<List<PendingChange>> acceptChanges([String? subject]) async =>
      await _bridge?.acceptChanges(subject) ?? const [];

  @override
  Future<List<PendingChange>> revertChanges([String? subject]) async =>
      await _bridge?.revertChanges(subject) ?? const [];

  /// Drops the page. Edits it still holds are lost (see [ChatScreen]).
  void close() {
    _closed = true;
    _bridge?.channel.close();
    _page?.release();
    _page = null;
    _bridge = null;
    _opening = null;
  }
}
