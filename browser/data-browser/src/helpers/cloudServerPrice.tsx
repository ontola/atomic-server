/**
 * Launch price of a Cloud Server (five editors), shown where a limit is
 * explained. A constant until the portal serves it.
 */
export const CLOUD_SERVER_PRICE = '€30/month';

/**
 * A price as the account service gives it ("€30/month"). The amount stays as
 * served; only a trailing "/month" is translated. Any other shape is shown
 * verbatim.
 */
export function Price({ value }: { value: string }) {
  const suffix = '/month';

  if (!value.endsWith(suffix)) return <>{value}</>;

  const amount = value.slice(0, -suffix.length);

  return <>{amount} per month</>;
}
