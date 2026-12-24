import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync/testing.dart';
import 'package:test/test.dart';

const home = 'did:ad:test:home';
const start = 'https://example.test/start';
const meeting = 'https://example.test/Meeting';

void main() {
  late Store store;
  setUp(() => store = Store(
          backend: InMemoryBackend({
        home: {
          Props.isA: const ArrayValue([LinkValue(Classes.drive)]),
          Props.name: const StringValue('Mine'),
        },
      })));

  Future<CalendarFeed> save({List<String> sources = const ['did:ad:a']}) =>
      CalendarFeed.save(store, home,
          name: 'Team',
          sources: sources,
          privateSources: ['did:ad:b'],
          classes: [meeting],
          mapping: CalendarMapping(start: start, include: [
            CalendarRule.path(['p', 'q'], ['me']),
            CalendarRule.listed('did:ad:list', 'attends'),
          ]));

  test('saving again changes the feed and keeps its link', () async {
    final a = await save();
    final link = a.url('https://example.com/');
    expect(
        link,
        matches(RegExp(
            r'^https://example\.com/calendar/[^/]+/[A-Za-z0-9_-]{43}\.ics$')));
    final b = await save(sources: ['did:ad:a', 'did:ad:c']);
    expect(b.url('https://example.com'), link);
    expect(
        b.resource.getLinks(CalendarNs.feedSources), ['did:ad:a', 'did:ad:c']);
    final json = b.resource.getJson(CalendarNs.calendarMapping) as Map;
    expect(json['start'], start);
    expect(json['include'], [
      {
        'path': ['p', 'q'],
        'values': ['me']
      },
      {'listedIn': 'did:ad:list', 'property': 'attends'},
    ]);
    expect(await (await store.getResource(home)).childSubjects(), hasLength(1));
  });

  test('a new link, and none', () async {
    final feed = await save();
    final before = feed.url('https://example.com');
    await feed.renew();
    final found = await CalendarFeed.find(store, home, key: 'Team');
    expect(found!.url('https://example.com'), isNot(before));
    await found.remove();
    expect(await CalendarFeed.find(store, home), isNull);
  });

  test('a feed that someone else changed gets another link', () async {
    final feed = await save();
    final link = feed.url('https://example.com');
    final r = feed.resource;
    r.set(CalendarNs.feedSources, const ArrayValue([LinkValue(home)]));
    await r.save();
    // Not signed along with a new link either.
    await expectLater(
        feed.renew(),
        throwsA(isA<StoreException>()
            .having((e) => e.kind, 'kind', StoreErrorKind.invalid)));
    expect(feed.url('https://example.com'), link);
    expect(await CalendarFeed.find(store, home, key: 'Team'), isNull);
    final again = await save();
    expect(again.url('https://example.com'), isNot(link));
    expect(again.resource.getLinks(CalendarNs.feedSources), ['did:ad:a']);
  });
}
