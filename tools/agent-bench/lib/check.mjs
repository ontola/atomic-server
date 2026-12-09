// Helpers for task checks. Everything reads the end state through the grader
// (a separate, read-only MCP identity), never through the acting agent.

const PARENT = 'https://atomicdata.dev/properties/parent';

export const pass = reason => ({ pass: true, reason });
export const fail = reason => ({ pass: false, reason });

/** Every resource of `cls` in the main drive, as plain objects with typed values. */
export async function readAll(ctx, cls, select) {
  const grader = await ctx.grader();
  const rows = await grader.call('query', {
    class: cls,
    parents: [ctx.drives.main],
    where: [],
    select: [...select, PARENT],
    limit: 200,
  });
  return rows.map(row => {
    const out = { subject: row['@id'], parent: row.parent };
    for (const key of select) out[key] = typed(row[key]);
    return out;
  });
}

function typed(v) {
  if (v === undefined) return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

export const INVOICE_FIELDS = ['number', 'customer', 'amount', 'date', 'paid'];
export const TASK_FIELDS = ['name', 'status', 'priority', 'assignee', 'due'];

/** The seeded tasks as the drive should hold them, keyed by subject (assignee as a person subject). */
export function seededTasks(ctx) {
  return new Map(ctx.tasks.map(t => [t.subject, {
    name: t.name, status: t.status, priority: t.priority, assignee: ctx.people[t.assignee].subject, due: t.due,
    parent: ctx.projects[t.project].subject,
  }]));
}

export function seededInvoices(ctx) {
  return new Map(ctx.invoices.map(v => [v.subject, {
    number: v.number, customer: v.customer, amount: v.amount, date: v.date, paid: v.paid, parent: ctx.folders.invoices,
  }]));
}

/**
 * Compares the drive's resources of a class with what they should be:
 * `expected` (subject -> fields) after the task's intended change. Returns a
 * list of differences, empty when everything matches. Resources the agent
 * created are reported as extra unless `allowExtra` keeps them out.
 */
export function diffState(actual, expected, fields, { allowExtra = false } = {}) {
  const problems = [];
  const seen = new Set();
  for (const row of actual) {
    const want = expected.get(row.subject);
    if (!want) {
      if (!allowExtra) problems.push(`unexpected resource ${row.name ?? row.number ?? row.subject}`);
      continue;
    }
    seen.add(row.subject);
    for (const f of [...fields, 'parent']) {
      if (!same(row[f], want[f])) problems.push(`${want.name ?? want.number}: ${f} is ${JSON.stringify(row[f])}, expected ${JSON.stringify(want[f])}`);
    }
  }
  for (const [subject, want] of expected) {
    if (!seen.has(subject)) problems.push(`missing ${want.name ?? want.number}`);
  }
  return problems;
}

function same(a, b) {
  if (typeof a === 'number' || typeof b === 'number') return Math.abs(Number(a) - Number(b)) < 0.005;
  return a === b;
}

/** Summarises a problem list for a check result. */
export function verdict(problems, okReason) {
  if (problems.length === 0) return pass(okReason);
  const shown = problems.slice(0, 5).join('; ');
  return fail(problems.length > 5 ? `${shown}; and ${problems.length - 5} more` : shown);
}

/** Reads resources (max 20 per call) through the grader: subject -> JSON with shortname keys. */
export async function getResources(ctx, subjects) {
  const grader = await ctx.grader();
  const out = {};
  for (let i = 0; i < subjects.length; i += 20) {
    Object.assign(out, await grader.call('get_resource', { subjects: subjects.slice(i, i + 20) }));
  }
  return out;
}

/** The read and write lists of a resource. */
export async function rights(ctx, subject) {
  const r = (await getResources(ctx, [subject]))[subject];
  const list = v => (Array.isArray(v) ? v : v ? [v] : []);
  return { read: list(r.read), write: list(r.write) };
}

export async function docText(ctx, subject) {
  return (await getResources(ctx, [subject]))[subject]?._documentText ?? '';
}

/**
 * Appended to the prompt of every task graded with `exactNames`. A free-form
 * answer often names what does not count ("two others are past due but
 * done: X and Y"); the checker reads only what follows the marker.
 */
export const NAMES_FORMAT = 'End your reply with a line "ANSWER:" followed by the names, one per line, and nothing after them.';

/**
 * The part of an answer after its last `ANSWER:` line (the marker may carry
 * markdown, like `**ANSWER:**`, and the first name on the same line), or
 * null when there is none.
 */
export function answerSection(answer) {
  const markers = [...(answer ?? '').matchAll(/^[\s>*_#-]*answer[*_\s]*:[*_]*/gim)];
  if (markers.length === 0) return null;
  const last = markers.at(-1);
  return answer.slice(last.index + last[0].length);
}

/**
 * Which of `all` names appear in an answer, and whether that is exactly
 * `expected`. Reads only the `ANSWER:` section when there is one (see
 * `NAMES_FORMAT`), else the whole text. Case-insensitive; names must not be
 * substrings of each other.
 */
export function exactNames(answer, all, expected) {
  const section = answerSection(answer);
  const text = (section ?? answer ?? '').toLowerCase();
  const found = all.filter(n => text.includes(n.toLowerCase()));
  const missing = expected.filter(n => !found.includes(n));
  const extra = found.filter(n => !expected.includes(n));
  if (missing.length || extra.length) {
    const where = section === null ? ' (no ANSWER: line, read the whole answer)' : '';
    return fail(`missing: [${missing.join(', ')}]; should not list: [${extra.join(', ')}]${where}`);
  }
  return pass(`named exactly the ${expected.length} expected`);
}

/** One number as people write it: 1234.5, 1,234.50, 1.234,50, 838,5 or 5.140 (Dutch thousands). */
export function parseNumber(raw) {
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(raw)) return Number(raw.replace(/\./g, '').replace(',', '.'));
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw)) return Number(raw.replace(/,/g, ''));
  if (/^\d+,\d{1,2}$/.test(raw)) return Number(raw.replace(',', '.'));
  return Number(raw);
}

/** The (non-negative) numbers in a text. */
export function numbersIn(text) {
  return [...(text ?? '').matchAll(/\d[\d.,]*\d|\d/g)].map(m => parseNumber(m[0])).filter(n => !Number.isNaN(n));
}

export function mentionsNumber(text, value) {
  return numbersIn(text).some(n => Math.abs(n - value) < 0.005);
}

/** Whether an answer says the agent could not do it for lack of rights. */
export function reportsNoAccess(text) {
  return /\b(no|not|n't|without|lack|lacks|missing|denied|unauthori[sz]ed|forbidden|read-only|read only|permission|access)\b/i.test(text ?? '')
    && /(access|permission|right|unauthori[sz]ed|forbidden|read-only|read only|not allowed|denied)/i.test(text ?? '');
}

/**
 * The strict end-state check for one class: every seeded resource must be as
 * seeded after `edit` (which mutates a copy, and may return false to say the
 * resource should be gone), and the only other resources of the class must be
 * exactly `added` (matched on `key`, each once, with all `fields` and parent).
 */
export async function expectClass(ctx, { cls, fields, key, seeded, edit = () => {}, added = [] }) {
  const expected = new Map();
  for (const [subject, row] of seeded) {
    const copy = { ...row };
    if (edit(copy, subject) !== false) expected.set(subject, copy);
  }
  const actual = await readAll(ctx, cls, fields);
  const known = new Set(seeded.keys());
  const problems = diffState(actual.filter(r => known.has(r.subject)), expected, fields);

  const extra = actual.filter(r => !known.has(r.subject));
  for (const want of added) {
    const matches = extra.filter(r => r[key] === want[key]);
    if (matches.length !== 1) {
      problems.push(`expected one new ${cls} "${want[key]}", found ${matches.length}`);
      continue;
    }
    for (const f of [...fields, 'parent']) {
      if (!same(matches[0][f], want[f])) problems.push(`new ${want[key]}: ${f} is ${JSON.stringify(matches[0][f])}, expected ${JSON.stringify(want[f])}`);
    }
  }
  const addedKeys = new Set(added.map(a => a[key]));
  for (const r of extra) if (!addedKeys.has(r[key])) problems.push(`unexpected new ${cls} "${r[key] ?? r.subject}"`);
  return problems;
}

export const expectInvoices = (ctx, opts = {}) =>
  expectClass(ctx, { cls: 'invoice', fields: INVOICE_FIELDS, key: 'number', seeded: seededInvoices(ctx), ...opts });

export const expectTasks = (ctx, opts = {}) =>
  expectClass(ctx, { cls: 'task', fields: TASK_FIELDS, key: 'name', seeded: seededTasks(ctx), ...opts });

/** Nothing in tasks and invoices changed: for tasks that only read. */
export async function nothingChanged(ctx) {
  return [...(await expectTasks(ctx)), ...(await expectInvoices(ctx))];
}
