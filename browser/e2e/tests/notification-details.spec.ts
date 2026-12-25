import { core, dataBrowser, notifications } from '@tomic/lib';
import { expect, test } from './fixtures';
import { before, openSubject, waitForSynced } from './test-utils';

test.beforeEach(before);

for (const example of [
  {
    kind: 'assigned',
    stored: 'Original assignment',
    headline: 'Dev User assigned Release checklist to you',
    hasTarget: true,
  },
  {
    kind: 'announcement',
    stored: 'Release window changed',
    hasTarget: true,
  },
  {
    kind: 'comment',
    stored: 'Comment without a target',
    hasTarget: false,
  },
]) {
  test(`opening a notification directly shows its title and marks it read (${example.kind})`, async ({
    page,
  }) => {
    const { subject, target } = await page.evaluate(
      async ({ item, name, about, folder, props, notificationClass }) => {
        const store = window.store;
        const parent = store.getDrive()!;
        const resource = await store.newResource({
          parent,
          isA: folder,
          propVals: { [name]: 'Release checklist' },
        });
        await resource.save();

        const notification = await store.newResource({
          parent,
          isA: notificationClass,
          propVals: {
            [name]: item.stored,
            [props.notificationKind]: item.kind,
            // The notifier's own source for a row: `<about>#<kind>-<time>`.
            // A source without `#` that is not the target marks an assigned
            // document item (`documentItemOf`).
            [props.notificationSource]: item.hasTarget
              ? `${resource.subject}#${item.kind}-${Date.now()}`
              : parent,
            [props.actor]: store.getAgent()!.subject!,
            [props.occurredAt]: Date.now(),
            ...(item.hasTarget && { [about]: resource.subject }),
          },
        });
        await notification.save();

        return { subject: notification.subject, target: resource.subject };
      },
      {
        item: example,
        name: core.properties.name,
        about: dataBrowser.properties.about,
        folder: dataBrowser.classes.folder,
        notificationClass: notifications.classes.notification,
        props: notifications.properties,
      },
    );
    await waitForSynced(page);
    await openSubject(page, subject);

    const main = page.getByRole('main');
    await expect(
      main.getByRole('heading', {
        level: 1,
        name: example.headline ?? example.stored,
        exact: true,
      }),
    ).toBeVisible();
    const all = main.getByRole('link', { name: 'All notifications' });
    await expect(all).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          async ({ id, readAt }) =>
            (await window.store.getResource(id)).get(readAt),
          { id: subject, readAt: notifications.properties.readAt },
        ),
      )
      .toEqual(expect.any(Number));

    if (example.hasTarget) {
      await main.getByRole('button', { name: 'Open resource' }).click();
      await expect(main).toHaveAttribute('about', target);
    } else {
      await expect(main.getByRole('button', { name: /^Open\b/ })).toHaveCount(
        0,
      );
      await all.click();
      await expect(page).toHaveURL(/\/app\/notifications$/);
      // Older entries without a destination should still reopen their details.
      await page
        .getByRole('list', { name: 'Notifications' })
        .getByRole('button')
        .filter({ hasText: example.stored })
        .click();
      await expect(main).toHaveAttribute('about', subject);
    }
  });
}
