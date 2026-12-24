import 'dart:convert';

import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:atomic_sync_flutter/src/agent_secrets.dart'
    show ArchivedAgents, sameAgent;
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('MemoryAgentSecrets keeps, forgets and archives', () async {
    final s = MemoryAgentSecrets();
    expect(await s.read('k'), isNull);
    await s.write('k', 'one');
    expect(await s.read('k'), 'one');
    await s.archive('k', 'old1');
    await s.archive('k', 'old2');
    expect(s.values['k.old'], 'old1\nold2');
    await s.delete('k');
    expect(await s.read('k'), isNull);
  });

  test('an existing archive is read as accounts, and one can be removed',
      () async {
    String secret(String subject) => base64Encode(utf8.encode(jsonEncode({
          'privateKey': base64Encode(List.filled(32, 7)),
          'subject': subject,
        })));
    final (a, b) = (secret('did:ad:agent:a'), secret('did:ad:agent:b'));
    final s = MemoryAgentSecrets()..values['k.old'] = '$a\nnot a secret\n$b';
    final archive = ArchivedAgents(s, 'k');
    expect(await archive.read(), {'did:ad:agent:b': b, 'did:ad:agent:a': a});
    await archive.add(b);
    await archive.remove('did:ad:agent:a');
    expect(s.values['k.old'], 'not a secret\n$b');
    await archive.remove('did:ad:agent:unknown');
    expect(s.values['k.old'], 'not a secret\n$b');
  });

  test('one agent, however its subject is spelled', () {
    expect(sameAgent('did:ad:agent:x', 'atomic:agent:x'), isTrue);
    expect(sameAgent('https://a.example/agents/x', 'did:ad:agent:x'), isTrue);
    expect(sameAgent('did:ad:agent:x', 'did:ad:agent:y'), isFalse);
    expect(sameAgent(null, null), isFalse);
  });

  test('secret key depends on the path only without a keychain group', () {
    expect(AtomicFlutter.agentSecretKey('/a'), 'atomic_agent:/a');
    expect(AtomicFlutter.agentSecretKey('/a', keychainGroup: 'g'),
        AtomicFlutter.agentSecretKey('/b', keychainGroup: 'g'));
    expect(AtomicFlutter.agentSecretKey('/a', keychainGroup: 'g'),
        isNot(AtomicFlutter.agentSecretKey('/a')));
  });

  test('keychainGroup together with a custom secretStore is refused', () {
    expect(
        () => AtomicFlutter.open(
            path: '/x',
            secretStore: MemoryAgentSecrets(),
            keychainGroup: 'g'),
        throwsArgumentError);
  });

  test('the database key is per path, also with a keychain group', () {
    expect(AtomicFlutter.storeKeyName('/a'), 'atomic_store_key:/a');
    expect(AtomicFlutter.storeKeyName('/a'),
        isNot(AtomicFlutter.storeKeyName('/b')));
    expect(AtomicFlutter.storeKeyName('/a'),
        isNot(AtomicFlutter.agentSecretKey('/a')));
  });

  test('a new database key is 32 random bytes as hex and round-trips', () {
    final a = AtomicFlutter.newStoreKey();
    final b = AtomicFlutter.newStoreKey();
    expect(a, matches(RegExp(r'^[0-9a-f]{64}$')));
    expect(a, isNot(b));
    final bytes = AtomicFlutter.storeKeyBytes(a);
    expect(bytes.length, 32);
    expect(bytes.map((x) => x.toRadixString(16).padLeft(2, '0')).join(), a);
  });

  test('a saved database key that is not 32 bytes of hex is refused', () {
    expect(() => AtomicFlutter.storeKeyBytes('abc'),
        throwsA(isA<StoreException>()));
    expect(() => AtomicFlutter.storeKeyBytes('zz' * 32),
        throwsA(isA<StoreException>()));
  });
}
