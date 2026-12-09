// @vitest-environment jsdom
// @wc-ignore-file
import * as Sentry from '@sentry/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REDACTED,
  scrubBreadcrumb,
  scrubEvent,
  scrubText,
  scrubUrl,
  scrubbingOptions,
} from './sentryScrub';
import { captureSecretFragment, takeSecretFragment } from './secretFragment';

// Made at runtime so no fixed credential-looking string sits in the repository.
const SECRET = btoa(['placeholder', 'agent', 'value'].join('-')).replace(
  /=+$/,
  '',
);
const TOKEN = ['tok', 'placeholder'].join('_');
const CODE = ['dc', String(8).repeat(8)].join('_');

describe('scrubUrl', () => {
  it('drops the fragment', () => {
    expect(scrubUrl(`https://app.example/app/welcome#secret=${SECRET}`)).toBe(
      'https://app.example/app/welcome',
    );
    expect(scrubUrl('/app/show#anything')).toBe('/app/show');
  });

  it('redacts the values of credential parameters and keeps the rest', () => {
    const url = scrubUrl(
      `https://app.example/app/invite?drive=abc&token=${TOKEN}&invite=${TOKEN}&secret=${SECRET}&code=${CODE}&handoff=${TOKEN}&key=${TOKEN}&app_key=${TOKEN}&page=2`,
    );

    expect(url).not.toContain(TOKEN);
    expect(url).not.toContain(SECRET);
    expect(url).not.toContain(CODE);
    expect(url).toContain('drive=abc');
    expect(url).toContain('page=2');
    expect(url).toContain(`token=${REDACTED}`);
    expect(url).toContain(`app_key=${REDACTED}`);
  });

  it('does not touch a parameter that only ends in a credential name', () => {
    expect(scrubUrl('/search?monkey=1&barcode=2')).toBe(
      '/search?monkey=1&barcode=2',
    );
  });

  it('redacts the device code of a device link', () => {
    expect(scrubUrl(`https://account.example/api/device-link/${CODE}`)).toBe(
      `https://account.example/api/device-link/${REDACTED}`,
    );
    expect(
      scrubUrl(`https://account.example/api/device-link/${CODE}/redeem?x=1`),
    ).toBe(`https://account.example/api/device-link/${REDACTED}/redeem?x=1`);
    expect(scrubUrl('https://account.example/api/device-link')).toBe(
      'https://account.example/api/device-link',
    );
  });
});

describe('scrubText', () => {
  it('redacts credentials in a URL inside a sentence', () => {
    const text = scrubText(
      `Failed to fetch https://app.example/app/welcome?from_portal=true#secret=${SECRET} (link?code=${CODE})`,
    );

    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(CODE);
    expect(text).toContain('from_portal=true');
  });
});

describe('scrubBreadcrumb', () => {
  it('scrubs navigation, fetch and xhr breadcrumbs', () => {
    const navigation = scrubBreadcrumb({
      category: 'navigation',
      data: {
        from: `/app/welcome?from_portal=true#secret=${SECRET}`,
        to: `/app/invite?invite=${TOKEN}`,
      },
    });
    const fetched = scrubBreadcrumb({
      category: 'fetch',
      data: {
        method: 'GET',
        url: `https://account.example/api/device-link/${CODE}`,
        status_code: 200,
      },
    });
    const xhr = scrubBreadcrumb({
      category: 'xhr',
      data: { url: `/api/handoff?handoff=${TOKEN}` },
    });
    const all = JSON.stringify([navigation, fetched, xhr]);

    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(CODE);
    expect(navigation.data?.from).toBe('/app/welcome?from_portal=true');
    expect(fetched.data?.status_code).toBe(200);
  });
});

describe('scrubEvent', () => {
  it('scrubs the page URL, referer, extras and exception text', () => {
    const event = scrubEvent({
      message: `Could not open /app/invite?token=${TOKEN}`,
      request: {
        url: `https://app.example/app/welcome?code=${CODE}#secret=${SECRET}`,
        query_string: `code=${CODE}&a=1`,
        headers: { Referer: `https://app.example/x?key=${TOKEN}#f` },
      },
      exception: {
        values: [{ type: 'Error', value: `GET /device-link/${CODE} failed` }],
      },
      extra: { href: `https://app.example/?secret=${SECRET}`, count: 3 },
      transaction: `/device-link/${CODE}`,
    });
    const all = JSON.stringify(event);

    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(CODE);
    expect(event.request?.url).toBe(
      `https://app.example/app/welcome?code=${REDACTED}`,
    );
    expect(event.request?.query_string).toBe(`code=${REDACTED}&a=1`);
    expect(event.extra?.count).toBe(3);
  });
});

describe('what the SDK sends', () => {
  afterEach(async () => {
    await Sentry.close();
  });

  it('carries no fragment, token or device code', async () => {
    const sent: string[] = [];

    Sentry.init({
      dsn: 'https://public@sentry.invalid/1',
      defaultIntegrations: false,
      integrations: [],
      ...scrubbingOptions,
      // A transport that keeps what it is given and sends nothing.
      transport: () => ({
        send: async envelope => {
          sent.push(JSON.stringify(envelope));

          return {};
        },
        flush: async () => true,
      }),
    });

    Sentry.addBreadcrumb({
      category: 'navigation',
      data: {
        from: `/app/welcome?from_portal=true#secret=${SECRET}`,
        to: `/app/invite?invite=${TOKEN}`,
      },
    });
    Sentry.addBreadcrumb({
      category: 'fetch',
      data: { url: `https://account.example/api/device-link/${CODE}` },
    });
    Sentry.captureException(
      new Error(`Request to /link?code=${CODE}&handoff=${TOKEN} failed`),
      { extra: { url: `https://app.example/app#secret=${SECRET}` } },
    );
    await Sentry.flush(2000);

    const all = sent.join('\n');

    expect(sent.length).toBeGreaterThan(0);
    expect(all).toContain('navigation');
    expect(all).toContain(REDACTED);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(CODE);
  });
});

describe('the handed-over secret fragment', () => {
  it('is out of the URL once captured, and handed out once', () => {
    window.history.replaceState(
      null,
      '',
      `/app/welcome?from_portal=true#secret=${SECRET}`,
    );

    captureSecretFragment();

    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(SECRET);
    expect(window.location.search).toBe('?from_portal=true');
    expect(takeSecretFragment()).toBe(SECRET);
    expect(takeSecretFragment()).toBeUndefined();
  });

  it('leaves a URL without one alone', () => {
    window.history.replaceState(null, '', '/app/show#section');

    captureSecretFragment();

    expect(window.location.hash).toBe('#section');
    expect(takeSecretFragment()).toBeUndefined();
  });
});
