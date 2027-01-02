// @wc-ignore-file
// What leaves the page in an error report must not carry a credential. URLs
// are where they sit: the fragment holds a handed-over secret (`#secret=`),
// and query parameters and one path segment hold single-use tokens. The SDK
// records URLs by itself (navigation, fetch and XHR breadcrumbs, the page URL
// of an event), so every report passes through here on its way out.
import type { Breadcrumb, BrowserOptions, Event } from '@sentry/react';
import { isFeedbackEvent } from './feedback';

export const REDACTED = '[redacted]';

/** Query parameters whose value is a credential or a single-use code. */
const SECRET_PARAMS = [
  'token',
  'invite',
  'secret',
  'code',
  'handoff',
  'key',
  'app_key',
];

const PARAM_NAMES = SECRET_PARAMS.join('|');
/** `?name=value`, `&name=value` or `#name=value`, up to the next delimiter. */
const SECRET_PARAM = new RegExp(
  `([?&#;](?:${PARAM_NAMES})=)[^&#;\\s"'<>)]*`,
  'gi',
);
/** The device code of `/device-link/<code>` (and `/device-link/<code>/redeem`). */
const DEVICE_LINK = /(\/device-link\/)[^/?#\s"'<>)]+/gi;

/** Keys whose string value is a URL, whatever object they sit in. */
const URL_KEY =
  /^(?:url|from|to|href|referer|referrer|location|transaction)$|[._-]url$/i;

function looksLikeUrl(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|\/)/i.test(value);
}

/**
 * A URL without its fragment and with the values of credential parameters and
 * the device code replaced. Works on relative URLs too, and never throws.
 */
export function scrubUrl(url: string): string {
  const hash = url.indexOf('#');
  const withoutFragment = hash === -1 ? url : url.slice(0, hash);

  return scrubText(withoutFragment);
}

/** Redacts credentials in URLs that appear inside free text. */
export function scrubText(text: string): string {
  return text
    .replace(SECRET_PARAM, `$1${REDACTED}`)
    .replace(DEVICE_LINK, `$1${REDACTED}`);
}

const MAX_DEPTH = 8;

function scrubValue(
  value: unknown,
  key: string | undefined,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    return key !== undefined && URL_KEY.test(key) && looksLikeUrl(value)
      ? scrubUrl(value)
      : scrubText(value);
  }

  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(item => scrubValue(item, key, depth + 1));
  }

  const proto = Object.getPrototypeOf(value);

  // Only plain data is rewritten; an Error, a Date or a DOM node is left be.
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }

  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(value)) {
    out[k] = scrubValue(v, k, depth + 1);
  }

  return out;
}

/** A breadcrumb with every URL in it scrubbed. */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return scrubValue(breadcrumb, undefined, 0) as Breadcrumb;
}

/**
 * An event with every URL in it scrubbed: the page URL, the breadcrumbs, the
 * message and exception text, tags, extras, contexts and spans.
 */
export function scrubEvent<T extends Event>(event: T): T {
  const scrubbed = scrubValue(event, undefined, 0) as T;
  const request = scrubbed.request;

  if (request?.url) {
    request.url = scrubUrl(request.url);
  }

  if (typeof request?.query_string === 'string') {
    request.query_string = scrubText(`?${request.query_string}`).slice(1);
  }

  return scrubbed;
}

/** The `Sentry.init` options that make every outgoing report pass the scrubber. */
export const scrubbingOptions: Required<
  Pick<
    BrowserOptions,
    'beforeBreadcrumb' | 'beforeSend' | 'beforeSendTransaction'
  >
> = {
  // The SDK leaves a breadcrumb with the message of every event it sends. What a
  // person wrote as feedback must not travel along with later error reports.
  beforeBreadcrumb: (breadcrumb, hint) =>
    isFeedbackEvent(hint?.event) ? null : scrubBreadcrumb(breadcrumb),
  beforeSend: event => scrubEvent(event),
  // Tracing is off (`tracesSampleRate: 0`); should it be turned on, span and
  // transaction names and their URL attributes take the same route.
  beforeSendTransaction: event => scrubEvent(event),
};
