import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// The enrollments of an account like the owner's: several drives, all hosted
/// on the account's Cloud Server node.
Map<String, dynamic> enrollment(
  String drive, {
  String status = 'Active',
  int? resources = 12,
  String? origin = 'https://node1.atomic.place',
}) => {
  'drive_subject': drive,
  'status': status,
  'resource_count': resources,
  'http_origin': origin,
};

void main() {
  group('hostedDriveOrigin', () {
    test('the drive in view picks its own enrollment, either scheme', () {
      final all = [
        enrollment('did:ad:personal', origin: 'https://node2.atomic.place'),
        enrollment('did:ad:ontola'),
      ];
      expect(
        hostedDriveOrigin(all, drive: 'atomic:ontola'),
        'https://node1.atomic.place',
      );
      expect(
        hostedDriveOrigin(all, drive: 'did:ad:ontola?hint=x'),
        'https://node1.atomic.place',
      );
      expect(
        hostedDriveOrigin(all, drive: 'did:ad:personal'),
        'https://node2.atomic.place',
      );
    });

    test('a single node is only a hint when no drive was supplied', () {
      final one = [enrollment('did:ad:a'), enrollment('did:ad:b')];
      expect(hostedDriveOrigin(one, drive: 'did:ad:other'), isNull);
      expect(
        hostedDriveOrigin([...one, enrollment('did:ad:local', resources: 0)],
            drive: 'atomic:local'),
        isNull,
      );
      expect(hostedDriveOrigin(one), 'https://node1.atomic.place');

      final two = [
        enrollment('did:ad:a'),
        enrollment('did:ad:b', origin: 'https://node2.atomic.place'),
      ];
      expect(hostedDriveOrigin(two, drive: 'did:ad:other'), isNull);
    });

    test(
      'a placement without data or a node that does not serve is no answer',
      () {
        expect(
          hostedDriveOrigin([enrollment('did:ad:a', resources: 0)]),
          isNull,
        );
        expect(
          hostedDriveOrigin([enrollment('did:ad:a', status: 'Pending')]),
          isNull,
        );
        expect(
          hostedDriveOrigin([enrollment('did:ad:a', status: 'Suspended')]),
          isNull,
        );
        expect(
          hostedDriveOrigin([enrollment('did:ad:a', origin: null)]),
          isNull,
        );
        expect(
          hostedDriveOrigin([enrollment('did:ad:a', origin: 'ftp://x')]),
          isNull,
        );
        // An older control plane that sends no count is still hosted.
        expect(
          hostedDriveOrigin([enrollment('did:ad:a', resources: null)]),
          'https://node1.atomic.place',
        );
        expect(
          hostedDriveOrigin([enrollment('did:ad:a', status: 'Error')]),
          'https://node1.atomic.place',
        );
      },
    );

    test('the origin is only scheme, host and port', () {
      expect(
        hostedDriveOrigin([
          enrollment('did:ad:a', origin: 'https://node1.atomic.place/x?y=1'),
        ]),
        'https://node1.atomic.place',
      );
    });
  });

  group('shouldAdoptHostedServer', () {
    test('an automatic server gives way to the account answer', () {
      expect(
        shouldAdoptHostedServer(
          current: 'https://atomicdata.dev',
          chosen: false,
          hosted: 'https://node1.atomic.place',
        ),
        isTrue,
      );
      expect(
        shouldAdoptHostedServer(
          current: null,
          chosen: false,
          hosted: 'https://node1.atomic.place',
        ),
        isTrue,
      );
    });

    test('a hand-picked server always wins', () {
      expect(
        shouldAdoptHostedServer(
          current: 'https://my.server',
          chosen: true,
          hosted: 'https://node1.atomic.place',
        ),
        isFalse,
      );
    });

    test('nothing to do when already there or nothing is known', () {
      expect(
        shouldAdoptHostedServer(
          current: 'https://node1.atomic.place/',
          chosen: false,
          hosted: 'https://node1.atomic.place',
        ),
        isFalse,
      );
      expect(
        shouldAdoptHostedServer(
          current: 'https://atomicdata.dev',
          chosen: false,
          hosted: null,
        ),
        isFalse,
      );
    });
  });

  group('driveHostingOf', () {
    test('hosted, also while the drive has no data there yet', () {
      final hosting = driveHostingOf([
        {...enrollment('did:ad:a'), 'resource_count': 0},
      ], 'atomic:a');
      expect(hosting.state, DriveHostingState.hosted);
      expect(hosting.server, 'https://node1.atomic.place');
    });

    test('not hosted: no row for this drive, or one that is off', () {
      for (final rows in [
        <Map<String, dynamic>>[],
        [enrollment('did:ad:b')],
        [
          {...enrollment('did:ad:a'), 'status': 'Disabled'}
        ],
      ]) {
        expect(driveHostingOf(rows, 'did:ad:a').state,
            DriveHostingState.notHosted);
      }
    });

    test('a place that has no address yet is unknown', () {
      expect(
          driveHostingOf([
            {...enrollment('did:ad:a'), 'http_origin': null}
          ], 'did:ad:a').state,
          DriveHostingState.unknown);
    });
  });

  group('hostedDriveOriginFor', () {
    AtomicAccountClient linked(MockClient http_) =>
        AtomicAccountClient('https://atomic.place', client: http_)
          ..restoreSession(
            jsonEncode({'origin': 'https://atomic.place', 'token': 't'}),
          );

    test('reads the enrollments of the linked account', () async {
      final client = linked(
        MockClient((r) async {
          expect(r.url.path, '/api/sync-enrollments');
          expect(r.headers['Authorization'], 'Bearer t');
          return http.Response(
            jsonEncode({
              'enrollments': [enrollment('did:ad:ontola')],
            }),
            200,
          );
        }),
      );
      expect(
        await client.hostedDriveOriginFor('atomic:ontola'),
        'https://node1.atomic.place',
      );
    });

    test(
      'an error, a slow portal or no session is no answer, not a throw',
      () async {
        expect(
          await linked(MockClient((_) async => http.Response('', 500)))
              .hostedDriveOriginFor('did:ad:a'),
          isNull,
        );
        final slow = linked(
          MockClient((_) => Completer<http.Response>().future),
        );
        final started = DateTime.now();
        expect(
          await slow.hostedDriveOriginFor(
            'did:ad:a',
            timeout: const Duration(milliseconds: 50),
          ),
          isNull,
        );
        expect(DateTime.now().difference(started).inSeconds, lessThan(2));
        expect(
          await AtomicAccountClient(
            'https://atomic.place',
            client: MockClient((_) async => fail('no request')),
          ).hostedDriveOriginFor('did:ad:a'),
          isNull,
        );
      },
    );
  });
}
