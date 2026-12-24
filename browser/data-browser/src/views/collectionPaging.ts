/**
 * Whether the collection page may move to `page`. Only a forward move is
 * bounded by `totalPages`: past a counted lower bound ("34+") a deep page can
 * lie beyond `totalPages`, and moving back from there must still work.
 */
export function canGoToPage(
  page: number,
  currentPage: number,
  totalPages: number,
): boolean {
  if (page < 0) return false;

  return page <= currentPage || page < totalPages;
}
