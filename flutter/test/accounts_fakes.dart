import 'dart:convert';

import 'package:atomic_app/atomic/accounts.dart';
import 'package:atomic_app/atomic/own_profile.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show parsePastedSecret;
import 'package:ed25519_edwards/ed25519_edwards.dart' as ed;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

/// A secret as the app exports one.
String testSecret(int n) {
  final seed = Uint8List.fromList(List.filled(32, n));
  String b64u(List<int> b) => base64Url.encode(b).replaceAll('=', '');
  final subject =
      'did:ad:agent:${b64u(ed.public(ed.newKeyFromSeed(seed)).bytes)}';
  return base64.encode(
      utf8.encode(jsonEncode({'privateKey': b64u(seed), 'subject': subject})));
}

/// Secure storage as a map.
class FakeKeychain {
  final Map<String, String> values = {};

  /// Every call fails.
  bool locked = false;

  /// Writes of this key fail.
  String? refuse;

  /// Deletes of this key fail.
  String? stuck;

  /// Reads of a key that fail before one works.
  final failingReads = <String, int>{};

  void install() => TestDefaultBinaryMessengerBinding
          .instance.defaultBinaryMessenger
          .setMockMethodCallHandler(
              const MethodChannel(
                  'plugins.it_nomads.com/flutter_secure_storage'),
              (call) async {
        final args = (call.arguments as Map).cast<String, Object?>();
        final key = '${args['key']}';
        final failing = call.method == 'read' ? failingReads[key] ?? 0 : 0;
        if (failing > 0) failingReads[key] = failing - 1;
        if (locked ||
            failing > 0 ||
            call.method == 'write' && key == refuse ||
            call.method == 'delete' && key == stuck) {
          throw PlatformException(code: 'locked');
        }
        switch (call.method) {
          case 'write':
            values[key] = '${args['value']}';
          case 'read':
            return values[key];
          case 'delete':
            values.remove(key);
          case 'deleteAll':
            values.clear();
        }
        return null;
      });
}

/// The Rust node as [Accounts] uses it.
class FakeNode {
  /// The secret of the agent that is signed in.
  String? active;
  String? failFor;

  /// The app stops while it signs out.
  bool stopsAtSignOut = false;
  bool hosted = false;
  bool ready = true;
  bool running = true;
  bool overlapped = false;
  bool _busy = false;
  OwnProfile profile = const OwnProfile();
  List<String> guestDrives = const [];

  /// Who got rights on the drives of the agent before.
  final sharedWith = <String>[];
  final resumed = <(String, String, String?)>[];

  Accounts accounts() => Accounts(
        active: () async => switch (active) {
          null => null,
          final secret => (
              subject: parsePastedSecret(secret)!.subject,
              secret: secret
            ),
        },
        resume: (server, secret, drive) async {
          overlapped |= _busy;
          _busy = true;
          await Future<void>.value();
          _busy = false;
          resumed.add((server, secret, drive));
          // Halfway: the agent is in, the rest is not.
          active = secret;
          if (failFor == secret) throw StateError('no');
          return ready;
        },
        bringAlong: (secret) async {
          sharedWith.add(secret);
          return guestDrives;
        },
        hosted: () async => hosted,
        profile: () async => profile,
        nameOf: (_) async => '',
        stop: () async => running = false,
        start: () => running = true,
        // The app's own queue outlives the zone of a widget test.
        serialized: (run) => run(),
        signOutAgent: () async {
          if (stopsAtSignOut) throw StateError('stopped');
          active = null;
        },
      );
}
