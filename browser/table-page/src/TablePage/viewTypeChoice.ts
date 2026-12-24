import { tableTemplates } from './tableTemplates.js';
import {
  appViewOf,
  normalizeViewKind,
  VIEW_KIND_LABELS,
  VIEW_KINDS,
} from './tableViewKinds.js';

/**
 * What choosing a view type may do to the views a table already has (#1806).
 *
 * The rule is Michiel's: the user should always be able to switch between all
 * the applicable views. So picking a type from a tab's menu adds a view of that
 * type, and never turns the one table view into something else. Changing a
 * view in place is still offered, but only when another view of its type
 * stays behind — nothing the table could show before becomes unreachable.
 */

/**
 * The type a stored `view-kind` stands for, as a comparable key: a built-in
 * kind, or the app's subject. A view with no kind (or an unknown one) is a
 * table, which is what it renders as.
 */
export function viewTypeKey(storedKind: string | undefined): string {
  return appViewOf(storedKind) ?? normalizeViewKind(storedKind);
}

/**
 * Whether `subject` can be changed to another type in place: only when some
 * other view of the same type remains to show the rows that way.
 */
export function canChangeViewType(
  subject: string,
  typesBySubject: ReadonlyMap<string, string>,
): boolean {
  const own = typesBySubject.get(subject);

  if (own === undefined) return false;

  for (const [other, type] of typesBySubject) {
    if (other !== subject && type === own) return true;
  }

  return false;
}

/**
 * Whether `subject` can be deleted without taking the table layout away.
 *
 * The last saved Table view is kept while other views exist. Deleting the only
 * view is fine: the table falls back to its implicit Table tab.
 */
export function canDeleteView(
  subject: string,
  typesBySubject: ReadonlyMap<string, string>,
): boolean {
  if (typesBySubject.get(subject) !== 'table') return true;
  if (typesBySubject.size <= 1) return true;

  return canChangeViewType(subject, typesBySubject);
}

/**
 * View names the templates ship in the current language, e.g. "All issues",
 * "Board", "Schedule".
 */
const isTemplateViewName = (name: string): boolean =>
  ENGLISH_VIEW_NAMES.has(name) ||
  tableTemplates()
    .flatMap(template => template.spec?.views ?? [])
    .some(view => view.name.trim().toLowerCase() === name);

/**
 * The names every table got before templates were translated, in any language
 * the app was in ("All <rows>" is recognized by its shape).
 */
const ENGLISH_VIEW_NAMES: ReadonlySet<string> = new Set([
  'assigned to me',
  'board',
  'by answer',
  'by category',
  'calendar',
  'guests',
  'list',
  'log',
  'low stock',
  'pipeline',
  'routines',
  'schedule',
  'shelves',
  'stock',
  'timer',
]);

const GENERIC_VIEW_NAMES: ReadonlySet<string> = new Set(
  ['Default View', 'Untitled view', 'View'].map(n => n.toLowerCase()),
);

/**
 * Whether `name` is one the view was given rather than one a person chose, so
 * it describes the view's old type and would mislead once the type changes.
 *
 * That is: empty, the generic "Default View", a type's own label ("Table",
 * "Kanban", …), the app's name, a template's view name — or, for a table
 * view, the "All <rows>" shape templates and the assistant give the table
 * that lists every row ("All pieces"). On a calendar that name is wrong.
 */
export function isDefaultViewName(
  name: string | undefined,
  typeKey: string,
  appName?: string,
): boolean {
  const n = (name ?? '').trim().toLowerCase();

  if (!n) return true;
  if (GENERIC_VIEW_NAMES.has(n) || isTemplateViewName(n)) return true;
  // Resolve translated labels after the host has loaded its language.
  if (VIEW_KINDS.some(kind => VIEW_KIND_LABELS[kind].toLowerCase() === n))
    return true;
  if (appName && n === appName.trim().toLowerCase()) return true;

  return typeKey === 'table' && /^all\s/.test(n);
}

/**
 * The name a view should carry after changing from `fromType` to a type
 * labelled `toLabel`: the new label when the old name was a default, and
 * `undefined` (keep it) when a person named the view themselves.
 */
export function nameAfterTypeChange(
  name: string | undefined,
  fromType: string,
  toLabel: string,
  fromAppName?: string,
): string | undefined {
  return isDefaultViewName(name, fromType, fromAppName) ? toLabel : undefined;
}

/**
 * The app whose last tab on this table goes away when `subject` is deleted
 * (no `newKind`) or changed to `newKind`; `undefined` when another tab of
 * that app remains, or `subject` is no app's tab. The host then takes back
 * the write access it gave the app when its tab was added.
 */
export function appLosingLastTab(
  subject: string,
  typesBySubject: ReadonlyMap<string, string>,
  newKind?: string,
): string | undefined {
  const app = appViewOf(typesBySubject.get(subject));

  if (!app || appViewOf(newKind) === app) return undefined;

  for (const [other, type] of typesBySubject) {
    if (other !== subject && type === app) return undefined;
  }

  return app;
}
