import 'dart:convert';

import 'package:atomic_app/assistant/atomic_assistant_api.dart';
import 'package:atomic_app/atomic/new_drive_server.dart';
import 'package:atomic_app/atomic/settings_backend.dart';
import 'package:atomic_app/atomic/vault_backup_host.dart';
import 'package:atomic_sync_flutter/bridge/api/resources.dart';
import 'package:atomic_sync_flutter/bridge/frb_generated.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Store extends Fake implements AtomicStore {
  @override
  Future<String> embedCall(
          {required String method, required String argsJson}) async =>
      'null';
}

class _Bridge implements RustLibApi {
  @override
  dynamic noSuchMethod(Invocation call) => switch (call.memberName) {
        #crateApiSimpleDriveCreateDrive => Future.value('did:ad:own'),
        #crateApiResourcesAtomicStoreDefaultStore => _Store(),
        #crateApiSimpleResourceGetProperty =>
          Future.value('https://atomicdata.dev/classes/Drive'),
        _ => null,
      };
}

/// The ways the app makes a drive, up to what is remembered for Cloud Vault.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUpAll(() => RustLib.initMock(api: _Bridge()));
  setUp(() => SharedPreferences.setMockInitialValues({}));

  Future<Set<String>> kept() async {
    await Future<void>.delayed(const Duration(milliseconds: 20));
    return const VaultRequestPrefs(vaultMadeHereKey).read();
  }

  test('the User page', () async {
    await AppSettingsBackend().createDrive('Work');
    expect(await kept(), {'own'});
  });

  test('a page of the web app, and a server that did not take it', () async {
    final api = AtomicAssistantApi();
    const p = 'https://atomicdata.dev/properties';
    await api.embedCall(
        'applyCommit',
        jsonEncode([
          jsonEncode({'$p/subject': 'atomic:page', '$p/isGenesis': true})
        ]));
    expect(await kept(), {'page'});

    // It goes to a server, which this app does not know: it stays here.
    final put = api.embedCall(
        'putDriveOnServer', jsonEncode(['atomic:page', 'https://x.example']));
    await expectLater(put, throwsA(isA<NewDriveServerException>()));
    expect(await kept(), {'page'});
  });
}
