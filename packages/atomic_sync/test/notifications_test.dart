import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync/testing.dart';
import 'package:test/test.dart';

const home = 'did:ad:test:home';
const council = 'did:ad:test:council';

InMemoryBackend backend() => InMemoryBackend({
      home: {
        Props.isA: const ArrayValue([LinkValue(Classes.drive)]),
        Props.name: const StringValue('Mine'),
      },
      council: {
        Props.isA: const ArrayValue([LinkValue(Classes.drive)]),
        Props.name: const StringValue('Raad'),
      },
    });

void main() {
  test('open makes one Inbox and links it from the drive', () async {
    final store = Store(backend: backend());
    final a = await Inbox.open(store, home);
    final b = await Inbox.open(store, home);
    expect(b.subject, a.subject);
    expect((await store.getResource(home)).getLink(NotifyNs.inbox), a.subject);
  });

  group('with another private drive than the one given', () {
    const older = 'did:ad:test:older';
    const derived = 'atomic:test:derived';
    const oldInbox = 'did:ad:test:oldinbox';
    const drive = {
      Props.isA: ArrayValue([LinkValue(Classes.drive)]),
    };

    /// [older] has an Inbox with [settings], [derived] is held and empty.
    InMemoryBackend both([Map<String, Value> settings = const {}]) =>
        InMemoryBackend({
          older: {...drive, NotifyNs.inbox: const LinkValue(oldInbox)},
          oldInbox: {
            Props.isA: const ArrayValue([LinkValue(NotifyNs.inboxClass)]),
            Props.parent: const LinkValue(older),
            ...settings,
          },
          derived: drive,
        })
          ..privateDrive = derived;

    const email = {NotifyNs.notifyEmail: StringValue('old@example.test')};

    test('opens the Inbox of the derived drive', () async {
      final store = Store(backend: both());
      final inbox = await Inbox.open(store, older);
      expect(inbox.resource.getLink(Props.parent), derived);
      expect((await store.getResource(derived)).getLink(NotifyNs.inbox),
          inbox.subject);
      expect(inbox.addressElsewhere, isFalse);
    });

    test('keeps the given drive when the derived one is not held or known',
        () async {
      for (final named in ['atomic:test:absent', null]) {
        final store = Store(backend: both(email)..privateDrive = named);
        final inbox = await Inbox.open(store, older);
        expect(inbox.subject, oldInbox);
        expect(inbox.addressElsewhere, isFalse);
      }
    });

    test('fails when the derived drive cannot be read now', () async {
      final backend = both(email)
        ..failNext = const StoreException(StoreErrorKind.network, 'offline');
      await expectLater(
          Inbox.open(Store(backend: backend), older),
          throwsA(isA<StoreException>()
              .having((e) => e.kind, 'kind', StoreErrorKind.network)));
      expect(backend.calls, isNot(contains('getResource $older')));
    });

    test('knows the two spellings of one drive', () async {
      final backend = both(email)..privateDrive = 'atomic:test:older';
      final inbox = await Inbox.open(Store(backend: backend), older);
      expect(inbox.subject, oldInbox);
      expect(backend.calls, isNot(contains('getResource atomic:test:older')));
    });

    test('says when an email address was left behind, without copying it',
        () async {
      final store = Store(backend: both(email));
      final inbox = await Inbox.open(store, older);
      expect(inbox.addressElsewhere, isTrue);
      expect(inbox.email, isNull);
      expect((await Inbox.open(store, older)).addressElsewhere, isTrue);

      await inbox.setEmail('new@example.test', EmailFrequency.instant);
      expect(inbox.addressElsewhere, isFalse);
      expect((await Inbox.open(store, older)).addressElsewhere, isFalse);
    });

    test('choosing no mail settles it too', () async {
      final store = Store(backend: both(email));
      final inbox = await Inbox.open(store, older);
      await inbox.setEmail(null, EmailFrequency.off);
      expect(inbox.addressElsewhere, isFalse);
      expect((await Inbox.open(store, older)).addressElsewhere, isFalse);
    });

    test('says when a device was left behind, without copying it', () async {
      final backend = both();
      backend.resources['did:ad:test:phone'] = {
        Props.isA: const ArrayValue([LinkValue(NotifyNs.pushRegistration)]),
        Props.parent: const LinkValue(oldInbox),
        NotifyNs.pushEndpoint: const UriValue('https://push.example.test/old'),
      };
      final store = Store(backend: backend);
      final inbox = await Inbox.open(store, older);
      expect(inbox.addressElsewhere, isTrue);
      expect(await inbox.pushEndpoints(), isEmpty);

      await inbox.registerPush('https://push.example.test/new');
      expect(inbox.addressElsewhere, isFalse);
      expect((await Inbox.open(store, older)).addressElsewhere, isFalse);
    });

    test('opens without the given drive or its Inbox', () async {
      for (final missing in [older, oldInbox]) {
        final backend = both(email)..resources.remove(missing);
        final inbox = await Inbox.open(Store(backend: backend), older);
        expect(inbox.resource.getLink(Props.parent), derived);
        expect(inbox.addressElsewhere, isFalse);
      }
    });
  });

  test('follow, refollow and unfollow', () async {
    final store = Store(backend: backend());
    final inbox = await Inbox.open(store, home);
    await inbox.follow(council, FollowLevel.newItems,
        classes: ['https://example.test/Meeting']);
    var f = (await inbox.follows()).single;
    expect(f.about, council);
    expect(f.level, FollowLevel.newItems);
    expect(f.classes, ['https://example.test/Meeting']);

    await inbox.follow(council, FollowLevel.everything);
    f = (await inbox.follows()).single;
    expect(f.level, FollowLevel.everything);
    expect(f.classes, isEmpty);

    await inbox.follow(council, FollowLevel.everything, key: 'stukken');
    expect(await inbox.follows(), hasLength(2));
    await inbox.unfollow(council);
    expect((await inbox.follows()).single.resource.name, 'stukken');
  });

  test('settings and push registrations live on the Inbox', () async {
    final store = Store(backend: backend());
    final inbox = await Inbox.open(store, home);
    await inbox.setEmail(' anna@example.test ', EmailFrequency.daily);
    await inbox.setMutedKinds(['changed']);
    await inbox.setLanguage('nl');
    expect(inbox.email, 'anna@example.test');
    expect(inbox.emailFrequency, EmailFrequency.daily);
    expect(inbox.mutedKinds, ['changed']);
    expect(inbox.language, 'nl');

    await inbox.registerPush('https://push.example.test/a', device: 'Tablet');
    await inbox.registerPush('https://push.example.test/a', device: 'Tablet');
    expect(await inbox.pushEndpoints(), ['https://push.example.test/a']);
    await inbox.unregisterPush('https://push.example.test/a');
    expect(await inbox.pushEndpoints(), isEmpty);
  });

  test('announce writes an Announcement with its recipients', () async {
    final store = Store(backend: backend());
    final s = await announce(store,
        parent: council,
        title: 'Nieuwe begroting',
        recipients: ['did:ad:agent:a', 'did:ad:agent:b'],
        about: 'did:ad:test:doc',
        body: 'Graag lezen',
        actionRequired: true);
    final r = await store.getResource(s);
    expect(r.isA(NotifyNs.announcement), isTrue);
    expect(r.getLinks(NotifyNs.recipients), hasLength(2));
    expect(r.getLink(NotifyNs.about), 'did:ad:test:doc');
    expect(r.get(NotifyNs.actionRequired), const BooleanValue(true));
  });

  test('items are newest first and can be marked read', () async {
    final store = Store(backend: backend());
    final inbox = await Inbox.open(store, home);
    for (final (name, at) in [('Oud', 1000), ('Nieuw', 9000)]) {
      await store.newResource(parent: inbox.subject, isA: [
        NotifyNs.notification
      ], props: {
        Props.name: name,
        NotifyNs.occurredAt: TimestampValue(at),
        NotifyNs.notificationKind: const StringValue('created'),
        NotifyNs.notificationCount: const IntegerValue(3),
      }).save();
    }
    final items = await inbox.items();
    expect(items.map((i) => i.title), ['Nieuw', 'Oud']);
    expect(items.first.count, 3);
    expect(items.first.read, isFalse);
    await inbox.markRead(items.first.subject);
    expect((await inbox.items()).first.read, isTrue);
  });
}
