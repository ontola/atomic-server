import 'package:atomic_app/atomic/agree_to_drive_server.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late int asked;
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    asked = 0;
  });

  Future<bool> agree(DriveServerAnswer answer,
          {String? person = 'did:ad:agent:me',
          String drive = 'did:ad:home',
          String server = 'https://home.example',
          bool askAgain = false}) =>
      agreeToDriveServer(
        drive: drive,
        server: server,
        askAgain: askAgain,
        person: () async => person,
        hostedServer: (_) async => null,
        stillHere: () => true,
        ask: () async {
          asked++;
          return answer;
        },
      );

  test('a yes is asked for once', () async {
    expect(await agree(DriveServerAnswer.yes), isTrue);
    expect(await agree(DriveServerAnswer.no), isTrue);
    expect(asked, 1);
    expect(await AtomicSession.knownServers(), ['https://home.example']);
  });

  test('"Not now" counts for this person, drive and server', () async {
    expect(await agree(DriveServerAnswer.no), isFalse);
    // Either spelling of the drive and the person.
    expect(
        await agree(DriveServerAnswer.yes,
            drive: 'atomic:home', person: 'atomic:agent:me'),
        isFalse);
    expect(asked, 1);
    expect(await AtomicSession.knownServers(), isEmpty);

    await agree(DriveServerAnswer.no, person: 'did:ad:agent:other');
    await agree(DriveServerAnswer.no, drive: 'did:ad:other');
    await agree(DriveServerAnswer.no, server: 'https://other.example');
    expect(asked, 4);

    expect(await agree(DriveServerAnswer.yes, askAgain: true), isTrue);
    expect(asked, 5);
  });

  test('a server the person picks later is not declined anymore', () async {
    Future<bool> declined() => declinedServerFor('atomic:home',
        person: () async => 'atomic:agent:me');
    expect(await declined(), isFalse);
    await agree(DriveServerAnswer.no);
    expect(await declined(), isTrue);
    await AtomicSession.setActiveServer('https://other.example', chosen: true);
    expect(await declined(), isTrue);
    await AtomicSession.setActiveServer('https://home.example', chosen: true);
    expect(await declined(), isFalse);
  });

  test('a question that ended is asked again', () async {
    expect(await agree(DriveServerAnswer.gone), isFalse);
    expect(await agree(DriveServerAnswer.yes), isTrue);
    expect(asked, 2);
  });

  test('nobody signed in: no question, no server', () async {
    expect(await agree(DriveServerAnswer.yes, person: null), isFalse);
    expect(asked, 0);
  });
}
