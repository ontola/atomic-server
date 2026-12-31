import { core } from './ontologies/core.js';
import {
  ensureSchema,
  type SchemaSpec,
  type SchemaStore,
} from './plugin-schema.js';
import type { ApplyReport } from './plugin-apply.js';
import type { RunPlan } from './plugin-plan.js';
import type { RunTrigger } from './plugin-sandbox.js';
import type { JSONValue } from './value.js';
import terms from './plugin-schema-terms.json' with { type: 'json' };

/**
 * The record a run leaves behind.
 *
 * This is what makes an LLM-written plugin trustworthy to someone who did not
 * write it: not a description of what the code was supposed to do, but what it
 * actually did, every time it ran. It is also the only way to answer "why does
 * this resource say that" a week later.
 */

/**
 * The classes and properties of plugins and apps, as `ensureSchema` makes them
 * in a drive. In a JSON file because the server makes them too (`app create`
 * over MCP, `server/src/mcp/app.rs`), and a drive should not get two versions.
 *
 * - `plugin-source` is a string, not markdown: source code is not prose, and
 *   markdown would render it as formatting. Drives from before that change
 *   hold an immutable markdown-typed property; `ensureSchema` swaps it for
 *   this one and adds a lens between them (`legacyDatatypes`).
 * - `app` requires nothing. An app's parts are its children, so they can only
 *   be made once the app has a subject.
 */
export function pluginSchema(): SchemaSpec {
  return terms as SchemaSpec;
}

export type RunStatus = 'blocked' | 'applied' | 'partial' | 'failed';

export interface RecordRunOptions {
  /** Where the run record lives. Usually the plugin resource. */
  parent: string;
  /** Drive whose ontology holds the plugin classes. */
  drive: string;
  trigger: RunTrigger;
  plan: RunPlan;
  /** Absent when the plan was blocked and never applied. */
  report?: ApplyReport;
  name?: string;
  /** Exact executed source; never reread the mutable draft when logging. */
  source?: string;
  schemas?: Record<string, string>;
}

/**
 * Writes one run record and returns its subject.
 *
 * A blocked plan is recorded too. A run that refused to write is exactly the
 * kind of thing someone needs to find later, and leaving it unlogged would make
 * "it silently did nothing" indistinguishable from "it never ran".
 */
export async function recordRun(
  store: SchemaStore,
  options: RecordRunOptions,
): Promise<string> {
  const schema = await ensureSchema(store, options.drive, pluginSchema());
  const status = runStatus(options.plan, options.report);

  const propVals: Record<string, JSONValue> = {
    [core.properties.name]:
      options.name ?? defaultName(options.trigger, status),
    [schema.properties.trigger]: options.trigger.kind,
    [schema.properties['started-at']]: options.trigger.at,
    [schema.properties['run-status']]: status,
    [schema.properties['run-problems']]: problemsOf(options.plan),
    [schema.properties['run-outcomes']]: (options.report?.outcomes ??
      []) as unknown as JSONValue,
  };

  if (options.source !== undefined) {
    propVals[schema.properties['plugin-source']] = options.source;
  }

  if (options.schemas !== undefined)
    propVals[schema.properties['plugin-schemas']] = options.schemas;

  // An empty page can complete successfully; a partially applied page cannot.
  if (
    !options.plan.blocked &&
    options.report &&
    options.report.failed === 0 &&
    !options.report.stoppedEarly &&
    options.plan.cursor !== undefined
  ) {
    propVals[schema.properties['run-cursor']] = options.plan.cursor;
  }

  const record = await store.newResource({
    parent: options.parent,
    isA: [schema.classes['plugin-run']],
    propVals,
  });
  await record.save();

  return record.subject;
}

export function runStatus(plan: RunPlan, report?: ApplyReport): RunStatus {
  if (plan.blocked || !report) return 'blocked';

  if (report.failed === 0) return 'applied';

  return report.applied > 0 ? 'partial' : 'failed';
}

/**
 * Problems worth keeping: everything the plan carried, plus everything attached
 * to a change, each tagged with the subject it concerns so the log reads
 * without the plan beside it.
 */
function problemsOf(plan: RunPlan): JSONValue {
  return [
    ...plan.problems,
    ...plan.changes.flatMap(change =>
      change.problems.map(problem => ({
        ...problem,
        subject: problem.subject ?? change.subject,
      })),
    ),
  ] as unknown as JSONValue;
}

function defaultName(trigger: RunTrigger, status: RunStatus): string {
  return `${trigger.kind} run — ${status}`;
}
