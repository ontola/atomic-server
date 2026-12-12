import { useMediaQuery } from './useMediaQuery.js';

const DEFAULT_FILE_SIZE_LIMIT = 10 * 1024 * 1024; // 10 MB
const REDUCED_FILE_SIZE_LIMIT = 1024 * 100; // 100 KB

export function useFilePreviewSizeLimit() {
  const prefersReducedData = useMediaQuery('(prefers-reduced-data: reduce)');

  return prefersReducedData ? REDUCED_FILE_SIZE_LIMIT : DEFAULT_FILE_SIZE_LIMIT;
}
