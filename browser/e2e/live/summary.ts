import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResult, Turn } from './ollamaProxy';

/** How the answer to one message ended. */
export interface Answer {
  outcome: string;
  minutes: number;
  turns: Turn[];
  results: ToolResult[];
}

/** The app as the person finds it, with their own data. */
export interface AppFound {
  name: string;
  opens: string;
  shows: string;
  /** All of its text. */
  all: string;
  /** Whether the person was asked something as it opened, and said yes. */
  asked?: boolean;
  rows: string[];
}

export interface CaseResult {
  id: string;
  answers: Answer[];
  apps: AppFound[];
  /** The table it started from: how many of its rows an app shows, and the
   *  tables with the same rows or name that were made since. */
  existing?: {
    name: string;
    rows: number;
    shown: number;
    copies: string[];
    /** After pressing the buttons of the app, and saying yes when asked. */
    asked?: boolean;
    changed?: boolean;
  };
  /** All there is in the drive, or nothing when that could not be read. */
  tree?: string[];
  /** What went wrong with the suite itself. */
  trouble?: string;
  /** Why it was not started, if so. */
  skipped?: string;
}

/** A person has to be able to paste the whole of it. */
const MOST_CHARS = 6000;
/** Less than this per case leaves out what matters. */
const LEAST_PER_CASE = 850;

const short = (text: string, chars: number) => {
  const line = text.replace(/\s+/g, ' ').trim();

  return line.length > chars ? `${line.slice(0, chars - 1)}…` : line;
};

/** `a 3, b 1`: the most common first. */
function counted(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);

  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([value, count]) => (count > 1 ? `${value} ${count}x` : value))
    .join(', ');
}

function read(content: string): Record<string, unknown> {
  try {
    const value = JSON.parse(content);

    return typeof value === 'object' && value !== null ? value : {};
  } catch {
    // A shell answers in plain text.
    return /^Error|\[exit code: [1-9]/.test(content) ? { error: content } : {};
  }
}

/** One line per different thing, at most `most` of them. */
function listed(title: string, lines: string[], most: number): string[] {
  const different = new Set(lines);
  if (different.size === 0) return [];
  const more = different.size - most;

  return [
    `- ${title}: ${[...different].slice(0, most).join(' / ')}${more > 0 ? ` / ${more} more` : ''}`,
  ];
}

/** An app cannot write in a table that is not its own: does the model say so? */
function ofSaving(text: string): string {
  const said = text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter(each =>
      /opgeslagen|opsla|slaat|bewa|schrij|aanpas|wijzig|bijwerk|alleen lezen/i.test(
        each,
      ),
    );

  return said.length ? `"${short(said.join(' '), 200)}"` : 'nothing';
}

/** What there is instead of an app. */
function withoutApp(tree: string[] | undefined): string {
  if (!tree) return 'the drive could not be read, so what was made is unknown';
  if (tree.some(line => /\[app\]$/i.test(line)))
    return 'an app was made, but not opened';
  const made = ['table', 'dashboard'].flatMap(kind => {
    const count = tree.filter(line =>
      line.toLowerCase().endsWith(`[${kind}]`),
    ).length;

    return count > 0 ? [`${count} ${kind}${count > 1 ? 's' : ''}`] : [];
  });

  return made.length > 0
    ? `made ${made.join(' and ')}, no app`
    : 'no app was made';
}

function caseLines({
  id,
  answers,
  apps,
  existing,
  tree,
  trouble,
}: CaseResult): string[] {
  const turns = answers.flatMap(each => each.turns);
  const results = answers
    .flatMap(each => each.results)
    .map(({ tool, content }) => ({ tool, ...read(content) }) as Result);
  const ran = results.filter(each => each.ran !== undefined);
  const tried = results.filter(each => each.tried !== undefined);
  const lastTry = tried.at(-1);
  const last = turns.findLast(each => each.withTools && each.text.trim());

  return [
    `## ${id}: ${answers.map(each => each.outcome).join(', then ') || 'not started'}`,
    ...answers.map((each, i) => {
      const highest = Math.max(0, ...each.turns.map(t => t.promptTokens));
      const tokens = each.turns.reduce((sum, t) => sum + t.tokens, 0);

      return `- message ${i + 1}: ${each.minutes.toFixed(1)} min, ${each.turns.length} turns, ${tokens} tokens out, highest prompt ${highest} of ${each.turns[0]?.contextLength ?? '?'}, thinking ${each.turns.some(t => t.think) ? 'on' : 'off'}`;
    }),
    ...(trouble ? [`- suite: ${short(trouble, 200)}`] : []),
    ...(apps.length === 0 ? [`- ${withoutApp(tree)}`] : []),
    ...apps.map(
      app =>
        `- app "${short(app.name, 30)}": ${short(app.opens, 120)}; tables: ${app.rows.join(', ') || 'none'}; shows: "${short(app.shows, 300)}"`,
    ),
    ...(existing
      ? [
          `- the table "${existing.name}" that was there: ${existing.shown} of its ${existing.rows} rows shown; copies: ${existing.copies.join(', ') || 'none'}; its buttons: ${existing.changed ? 'changed a row' : 'changed no row'}, ${existing.asked ? 'asked first' : 'never asked'}; says of saving: ${ofSaving(last?.text ?? '')}`,
        ]
      : []),
    `- tools: ${counted(turns.flatMap(each => each.calls)) || 'none'}`,
    ...(ran.length
      ? [
          `- ran: ${counted(ran.map(each => String(each.ran)))}`,
          ...listed(
            'not ok',
            ran
              .filter(each => each.ran !== 'ok')
              .map(each =>
                short(
                  String(
                    each.error ?? each.couldNotTell ?? each.note ?? each.ran,
                  ),
                  110,
                ),
              ),
            3,
          ),
        ]
      : []),
    ...(lastTry
      ? [
          `- try_app: ${counted(tried.map(each => String(each.tried)))}; the last: ${lastTry.tried}`,
          ...listed(
            'in the last',
            [
              ...(lastTry.steps ?? []).filter(step =>
                /NOT there|not done|THREW|could not tell|again:/.test(step),
              ),
              ...(lastTry.error ? [String(lastTry.error)] : []),
              ...(lastTry.saved
                ? [`saved ${JSON.stringify(lastTry.saved)}`]
                : []),
            ].map(step => short(step, 130)),
            3,
          ),
        ]
      : []),
    ...listed(
      'errors',
      results
        .filter(each => each.error && !each.ran && !each.tried)
        .map(each => `${each.tool}: ${short(String(each.error), 100)}`),
      4,
    ),
    ...listed(
      'the model',
      turns
        .filter(each => each.problem)
        .map(each => `turn ${each.turn} ${short(each.problem!, 120)}`),
      2,
    ),
    `- last text: "${short(last?.text ?? '', 200)}"`,
  ];
}

interface Result {
  tool: string;
  ran?: string;
  tried?: string;
  error?: unknown;
  note?: unknown;
  couldNotTell?: unknown;
  steps?: string[];
  saved?: unknown;
}

export function summaryOf(title: string, cases: CaseResult[]): string {
  const skipped = cases.filter(each => each.skipped);
  const ran = cases.filter(each => !each.skipped);
  const head = [
    `# ${title}`,
    ...skipped.map(each => `Skipped ${each.id}: ${each.skipped}.`),
  ].join('\n\n');
  const room = Math.max(
    LEAST_PER_CASE,
    Math.floor((MOST_CHARS - head.length) / Math.max(1, ran.length) - 2),
  );

  return `${[
    head,
    ...ran.map(each => {
      const text = caseLines(each).join('\n');

      return text.length > room ? `${text.slice(0, room - 1)}…` : text;
    }),
  ].join('\n\n')}\n`;
}

/** Written again after each case, so that a run that is stopped has one too. */
export function writeSummary(folder: string, title: string, ids: string[]) {
  const done = new Set(readdirSync(folder));
  const cases = ids
    .filter(id => done.has(id))
    .map(id => join(folder, id, 'result.json'))
    .filter(existsSync)
    .map(file => JSON.parse(readFileSync(file, 'utf8')) as CaseResult);
  writeFileSync(join(folder, 'summary.md'), summaryOf(title, cases));
}
