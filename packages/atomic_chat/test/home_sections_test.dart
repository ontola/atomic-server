import 'package:atomic_chat/src/home_sections.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  test('the default layout shows every section in the declared order', () {
    const layout = HomeLayout();
    expect(layout.visible, HomeSection.values);
  });

  test(
      'notifications come after Drives by default, and a stored layout '
      'without them gets them there', () {
    expect(HomeSection.values.take(2),
        [HomeSection.drives, HomeSection.notifications]);
    final layout = HomeLayout.fromNames(
        order: ['chats', 'drives', 'recents', 'activity', 'favorites']);
    expect(layout.order.indexOf(HomeSection.notifications),
        layout.order.indexOf(HomeSection.drives) + 1);
    // My tasks right after Notifications, then the rest.
    expect(layout.order.indexOf(HomeSection.tasks),
        layout.order.indexOf(HomeSection.notifications) + 1);
    // Messages comes before Favorites and AI chats, as in the web sidebar.
    expect(layout.order.indexOf(HomeSection.messages),
        lessThan(layout.order.indexOf(HomeSection.favorites)));
  });

  test('move swaps with the visible neighbour and skips hidden sections', () {
    var layout = const HomeLayout()
        .setHidden(HomeSection.notifications, true)
        .setHidden(HomeSection.tasks, true)
        .setHidden(HomeSection.favorites, true);
    expect(layout.canMove(HomeSection.drives, -1), isFalse);
    layout = layout.move(HomeSection.activity, -1);
    expect(layout.visible.take(2), [HomeSection.activity, HomeSection.drives]);
    // Favorites kept its slot in the full order.
    expect(layout.order.contains(HomeSection.favorites), isTrue);
  });

  test('stored names: unknown dropped, new sections go to their place', () {
    final layout = HomeLayout.fromNames(
      order: ['chats', 'bogus', 'drives', 'chats'],
      hidden: ['drives', 'bogus'],
    );
    expect(layout.order[0], HomeSection.chats);
    expect(layout.order.toSet(), HomeSection.values.toSet());
    expect(layout.order.length, HomeSection.values.length);
    expect(layout.hidden, {HomeSection.drives});
  });

  test('Drives and Activity start off, also next to an older layout', () async {
    HomeLayout.fresh = HomeLayout.closed;
    SharedPreferences.setMockInitialValues({});
    expect((await HomeLayout.load()).hidden, HomeLayout.offByDefault);
    SharedPreferences.setMockInitialValues({
      homeLegacyHiddenKey: ['messages'],
    });
    expect((await HomeLayout.load()).hidden,
        {...HomeLayout.offByDefault, HomeSection.messages});
  });

  test('Reset to default leaves Drives and Activity off', () {
    final reset = const HomeLayout().reset();
    expect(reset.hidden, HomeLayout.offByDefault);
  });

  test('persists per device', () async {
    SharedPreferences.setMockInitialValues({});
    await const HomeLayout()
        .move(HomeSection.chats, -1)
        .toggleCollapsed(HomeSection.favorites)
        .setHidden(HomeSection.messages, true)
        .save();
    final loaded = await HomeLayout.load();
    expect(loaded.order.indexOf(HomeSection.chats),
        HomeSection.values.indexOf(HomeSection.chats) - 1);
    expect(loaded.collapsed, {HomeSection.favorites});
    expect(loaded.hidden, {HomeSection.messages});
  });
  test(
      'a layout stored before My tasks gets it after Notifications, shown '
      'unless hidden', () async {
    HomeLayout.fresh = HomeLayout.closed;
    SharedPreferences.setMockInitialValues({
      homeOrderKey: [
        'drives',
        'notifications',
        'activity',
        'messages',
        'favorites',
        'chats'
      ],
      homeHiddenKey: ['drives', 'activity'],
      homeCollapsedKey: ['notifications'],
    });
    final layout = await HomeLayout.load();
    expect(layout.order.take(4).toList(), [
      HomeSection.drives,
      HomeSection.notifications,
      HomeSection.tasks,
      HomeSection.activity
    ]);
    expect(layout.visible, contains(HomeSection.tasks));
    // A fresh install starts with it folded, like every panel.
    expect(HomeLayout.closed.collapsed, contains(HomeSection.tasks));
    expect(HomeLayout.offByDefault, isNot(contains(HomeSection.tasks)));
  });

  test('the web sidebar\'s panels in its order, Ontologies off', () {
    expect(HomeSection.values, [
      HomeSection.drives,
      HomeSection.notifications,
      HomeSection.tasks,
      HomeSection.activity,
      HomeSection.messages,
      HomeSection.favorites,
      HomeSection.sharedWithMe,
      HomeSection.chats,
      HomeSection.ontologies,
      HomeSection.apps,
    ]);
    expect(HomeLayout.offByDefault, contains(HomeSection.ontologies));
    expect(HomeLayout.offByDefault, isNot(contains(HomeSection.apps)));
    expect(HomeLayout.closed.collapsed, HomeSection.values.toSet());
  });

  test('a saved layout gets Ontologies hidden once, and nothing else',
      () async {
    HomeLayout.fresh = HomeLayout.closed;
    SharedPreferences.setMockInitialValues({
      homeOrderKey: [
        'drives', 'notifications', 'tasks', 'activity', //
        'messages', 'favorites', 'chats'
      ],
      // Drives and Activity were turned on, Favorites off.
      homeHiddenKey: ['favorites'],
      homeCollapsedKey: ['messages'],
    });
    final layout = await HomeLayout.load();
    expect(layout.hidden, {HomeSection.favorites, HomeSection.ontologies});
    expect(layout.collapsed, {
      HomeSection.messages,
      HomeSection.sharedWithMe,
      HomeSection.ontologies,
      HomeSection.apps,
    });
    expect(layout.order, HomeSection.values);
    // Turned on, it stays on.
    await layout.setHidden(HomeSection.ontologies, false).save();
    expect((await HomeLayout.load()).hidden, {HomeSection.favorites});
  });
}
