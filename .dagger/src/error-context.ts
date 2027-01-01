/**
 * Trim a Playwright `error-context.md` to the part worth reading in a CI log.
 *
 * The file leads with ~2.5k characters of breadcrumbs, sidebar and app menu —
 * identical on every failure — and only then reaches the `main` region where
 * the grid, board or form under test lives. A flat head-truncation therefore
 * spends its whole budget on boilerplate and cuts off exactly the part that
 * explains the failure.
 */
export function condenseErrorContext(body: string): string {
  const details = body.match(/# Error details\s*```\n([\s\S]{0,900}?)```/);
  const main = body.indexOf('- main:');
  const region =
    main === -1 ? body.slice(-2500) : body.slice(main, main + 2500);

  return `${details ? details[1].trim() : ''}\n\n${region}`;
}
