import { standaloneTest as test, expect } from './deployment-fixtures';
import {
  devDrive,
  FRONTEND_URL,
  signalInProcess,
  topBarShareButton,
} from './test-utils';

// This runs against the production bundle without Vite source imports or SaaS.
test('joins an unhosted drive through its signed browser invitation', async ({
  browser,
}) => {
  test.setTimeout(90000);
  const ownerContext = await browser.newContext({
    permissions: ['clipboard-write'],
  });
  const guestContext = await browser.newContext();

  await signalInProcess([ownerContext, guestContext]);

  const owner = await ownerContext.newPage();
  const guest = await guestContext.newPage();

  try {
    await devDrive(owner);
    await devDrive(guest);
    const drive = await owner.evaluate(async () => {
      const resource = await window.store.createDrive(
        'Browser invite acceptance',
        {
          personal: false,
          unhosted: true,
        },
      );

      return resource.subject;
    });
    await owner.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(drive)}`,
    );
    await topBarShareButton(owner).click();
    await owner
      .getByRole('radiogroup', {
        name: 'Role for people who join with the link',
      })
      .getByRole('radio', { name: 'Write' })
      .check();
    await owner
      .getByRole('button', { name: 'Copy invite link', exact: true })
      .click();
    const code = owner.locator('[data-invite-link]');
    await expect(code).toHaveAttribute('data-invite-link', /token=/);
    const invitation = new URL(
      (await code.getAttribute('data-invite-link'))!,
    ).searchParams.get('token')!;
    const inviteRequests: string[] = [];
    guest.on('request', request => {
      if (new URL(request.url()).pathname === '/invites')
        inviteRequests.push(request.method());
    });
    await guest.goto(
      `${FRONTEND_URL}/app/invite?${new URLSearchParams({ token: invitation })}`,
    );
    await expect(
      guest.getByRole('heading', { name: "You're invited to edit this drive" }),
    ).toBeVisible();
    await guest
      .getByRole('button', { name: 'Join drive', exact: true })
      .click();
    await expect(
      guest.getByRole('button', { name: 'Open drive', exact: true }),
    ).toBeVisible({ timeout: 45000 });
    expect(inviteRequests).toEqual([]);
    await guest
      .getByRole('button', { name: 'Open drive', exact: true })
      .click();
    await expect(guest).toHaveURL(/\/app\/show\?subject=/);
    await expect
      .poll(() =>
        guest.evaluate(async driveSubject => {
          const resource = window.store?.resources.get(driveSubject);

          return {
            ready: resource?.isReady(),
            name: resource?.get('https://atomicdata.dev/properties/name'),
            writable: (
              await resource?.canWrite(window.store?.getAgent()?.subject)
            )?.[0],
          };
        }, drive),
      )
      .toEqual({
        ready: true,
        name: 'Browser invite acceptance',
        writable: true,
      });
  } finally {
    await ownerContext.close();
    await guestContext.close();
  }
});
