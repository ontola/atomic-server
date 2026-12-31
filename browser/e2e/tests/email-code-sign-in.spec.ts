import { managedTest as test, expect } from './deployment-fixtures';
import { FRONTEND_URL, signInJourney } from './test-utils';

const EMAIL = 'robin@example.com';

/** The code in the sign-in email, typed in the browser that asked for it. The
 * account service lives in the test. */
test(
  'the code from the email signs in here, once',
  signInJourney,
  async ({ page, browserDiagnostics }) => {
    let signedIn = false;
    const tried: unknown[] = [];

    await page.route('**/api/auth/providers', route =>
      route.fulfill({ json: {} }),
    );
    await page.route('**/api/me', route =>
      signedIn
        ? route.fulfill({ json: { email: EMAIL, fresh_sign_in: true } })
        : route.fulfill({ status: 204 }),
    );
    await page.route('**/api/signup', route => {
      expect(route.request().postDataJSON()).toMatchObject({
        email: EMAIL,
        code: true,
      });

      return route.fulfill({ json: { status: 'sent', code_request: 'CR' } });
    });
    await page.route('**/api/login/code', route => {
      const body = route.request().postDataJSON();
      tried.push(body);
      signedIn = body.code === '123456';

      return signedIn
        ? route.fulfill({ json: { email: EMAIL } })
        : route.fulfill({
            status: 401,
            json: { error: 'That code is not right.' },
          });
    });
    browserDiagnostics.expect(
      'error',
      /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/,
      'The wrong code is refused.',
    );

    await page.goto(new URL('/app/welcome', FRONTEND_URL).href);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByLabel('Email', { exact: true }).fill(EMAIL);
    await page.getByRole('button', { name: 'Email me a link' }).click();

    const code = page.getByLabel('Code from the email');
    await expect(code).toBeFocused();
    await code.pressSequentially('111111');
    // The app's own text, in the person's language, not the server's.
    await expect(page.getByRole('alert')).toHaveText(
      'That code is not right. Check the email and try again.',
    );

    // The refused code is selected: typing replaces it, and the sixth digit
    // signs in.
    await code.pressSequentially('123456');
    await expect(code).toBeHidden();
    await expect(page.getByText(EMAIL).first()).toBeVisible();
    expect(tried).toEqual([
      { code_request: 'CR', code: '111111' },
      { code_request: 'CR', code: '123456' },
    ]);

    // Not kept anywhere in this browser.
    const stored = await page.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
    );
    expect(stored).not.toContain('"CR"');
  },
);
