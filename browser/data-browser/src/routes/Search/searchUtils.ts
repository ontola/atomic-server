type FilterObject = Record<string, string | number | string[]>;

export function base64StringToFilter(base64String: string): FilterObject {
  return JSON.parse(atob(base64String));
}
