// @wc-ignore-file
import {
  canvas,
  core,
  createAppShell,
  type CreatedAppShell,
  dataBrowser,
  enableLoro,
  setAppTables,
  type Store,
  type Resource,
} from '@tomic/react';
import {
  buildTableFromSpec,
  type BuildTableResult,
} from '@tomic/table-page/TablePage/createTableFromSpec';
import { buildDashboardFromSpec } from '@tomic/table-page/DashboardPage/createDashboardFromSpec';
import { buildFormFromSpec } from '../FormBuilder/createFormFromSpec';
import { handOverAppKey } from '../AppPage/appAgent';
import {
  issueKeptAppKey,
  subscribeAppKeyHandover,
} from '../AppPage/appKeyHandover';
import {
  addToOntology,
  driveOntology,
} from '@tomic/resource-ui/helpers/addToOntology';
import type {
  AppPart,
  DashboardPart,
  FormPart,
  PlannedPart,
  PlannedTable,
  TemplatePlan,
} from './model';

export interface TemplateInstance {
  /** Part key → the resource made for it. */
  subjects: Record<string, string>;
  /** Table part key → its class, columns, views and rows. */
  tables: Record<string, BuildTableResult>;
  /** What a dashboard asked for and did not get. Empty for a correct starter. */
  warnings: string[];
}
type Json = { type: string; [k: string]: unknown };

/**
 * Document text is one block per line: `# ` heading, `- ` bullet,
 * `- [ ] ` / `- [x] ` task (unchecked / checked), else a paragraph. Inside a line `**bold**` and `{{key}}` (a chip linking to the
 * part with that key) work.
 */
export function textToBlocks(
  text: string,
  subjects: Record<string, string>,
): Json[] {
  const inline = (line: string): Json[] =>
    line
      .split(/(\*\*[^*]+\*\*|\{\{[\w/-]+\}\})/)
      .filter(Boolean)
      .map(piece => {
        const key = piece.match(/^\{\{([\w/-]+)\}\}$/)?.[1];
        if (key && subjects[key])
          return {
            type: 'atomic-data-resource-inline',
            attrs: { subject: subjects[key] },
          };
        if (/^\*\*.+\*\*$/.test(piece))
          return {
            type: 'text',
            text: piece.slice(2, -2),
            marks: [{ type: 'bold' }],
          };

        return { type: 'text', text: piece };
      });
  const blocks: Json[] = [];

  for (const line of text.split('\n')) {
    const task = line.match(/^- \[([ x])\] /);
    const item = line.startsWith('- ');
    const heading = line.startsWith('# ');
    const content = inline(
      task ? line.slice(6) : item || heading ? line.slice(2) : line,
    );

    if (item) {
      const li = task
        ? {
            type: 'taskItem',
            attrs: { checked: task[1] === 'x' },
            content: [{ type: 'paragraph', content }],
          }
        : { type: 'listItem', content: [{ type: 'paragraph', content }] };
      const listType = task ? 'taskList' : 'bulletList';
      const last = blocks[blocks.length - 1];
      if (last?.type === listType) (last.content as Json[]).push(li);
      else blocks.push({ type: listType, content: [li] });
    } else if (heading) {
      blocks.push({ type: 'heading', attrs: { level: 2 }, content });
    } else {
      blocks.push({ type: 'paragraph', content });
    }
  }

  return blocks;
}

/** Makes `blocks` the body of a document. The caller saves it. */
export async function writeDocument(
  store: Store,
  document: Resource,
  blocks: Json[],
): Promise<void> {
  const { applyPatchedJsonToLoroDocCollaborative } =
    await import('../RTE/applyPatchedJsonToLoroDocCollaborative');
  const loroDoc = document.getLoroDoc();
  if (!loroDoc) throw new Error('Document storage is not ready.');
  await applyPatchedJsonToLoroDocCollaborative({
    store,
    subject: document.subject,
    loroDoc,
    patchedJson: { type: 'doc', content: blocks },
  });
}

/** How long to wait for a new app's key to reach the node before moving on. */
const KEY_DELIVERY_TIMEOUT = 15_000;

/**
 * Fills a drive with the parts of a plan, with the same builders as ordinary
 * authoring. A part is made after the ones it needs: a table after the app it
 * belongs to and the tables it links to, a dashboard or form after its table.
 */
export async function instantiateTemplate(
  store: Store,
  plan: TemplatePlan,
  target: { parent: string; drive: string },
): Promise<TemplateInstance> {
  const { drive } = target;
  const apps = plan.parts.filter(part => part.kind === 'app');

  // The identity of an app has to reach the server while it is being made.
  if (apps.length > 0 && !store.isUnhostedDrive(drive) && !store.canCommit)
    throw new Error('Creating an app needs a connection to the server');

  await enableLoro();
  const keys = deliverAppKeys(store, drive);

  try {
    return await makeParts(store, plan, apps, target, keys);
  } finally {
    keys.stop();
  }
}

async function makeParts(
  store: Store,
  plan: TemplatePlan,
  apps: AppPart[],
  { drive, parent }: { parent: string; drive: string },
  keys: ReturnType<typeof deliverAppKeys>,
): Promise<TemplateInstance> {
  const parts = new Map(plan.parts.map(part => [part.key, part]));
  const subjects: Record<string, string> = {};
  const tables: Record<string, BuildTableResult> = {};
  const warnings: string[] = [];
  const documents: Array<{ resource: Resource; text: string }> = [];

  const schemaTarget = {
    driveSubject: drive,
    addToOntology: async (resource: Resource) =>
      addToOntology(store, drive, await driveOntology(store, drive), resource),
  };

  const makeTable = async (part: PlannedTable) => {
    const app = apps.find(candidate => candidate.tables.includes(part.key));
    if (app) await make(app);

    for (const { relatesTo } of part.spec.columns) {
      if (relatesTo !== undefined) await make(parts.get(relatesTo)!);
    }

    const built = await buildTableFromSpec(
      store,
      linkedSpec(part, parts, tables),
      { ...schemaTarget, parent: app ? subjects[app.key] : parent },
    );
    tables[part.key] = built;

    return built.tableSubject;
  };

  const makeApp = async (part: AppPart) => {
    const made = await issueKeptAppKey(store, drive, beforeGrant =>
      createAppShell(
        store,
        {
          drive,
          name: part.name,
          emoji: part.emoji,
          description: part.description,
          source: part.source,
        },
        beforeGrant,
      ),
    );
    await keys.handOver(made);

    return made.app;
  };

  const makeDashboard = async (part: DashboardPart) => {
    const blocks = [];

    for (const block of part.blocks) {
      if (block.table === undefined) {
        blocks.push(block);
        continue;
      }

      await make(parts.get(block.table)!);
      blocks.push({
        ...block,
        table: subjects[block.table],
        view: block.view && tables[block.table].views[block.view],
      });
    }

    const built = await buildDashboardFromSpec(
      store,
      { name: part.name, blocks },
      { parent },
    );
    warnings.push(...built.warnings);

    return built.dashboardSubject;
  };

  const makeForm = async (part: FormPart) => {
    if (part.table !== undefined) await make(parts.get(part.table)!);

    const built = await buildFormFromSpec(
      store,
      {
        name: part.name,
        description: part.description,
        parent,
        table: part.table && subjects[part.table],
        pages: part.pages,
      },
      schemaTarget,
    );

    return built.form;
  };

  const makePlain = (isA: string, name: string) =>
    store.newResource({
      parent,
      isA,
      propVals: { [core.properties.name]: name },
    });

  const makePart = async (part: PlannedPart): Promise<string> => {
    switch (part.kind) {
      case 'table':
        return makeTable(part);
      case 'app':
        return makeApp(part);
      case 'dashboard':
        return makeDashboard(part);
      case 'form':
        return makeForm(part);

      case 'document': {
        const resource = await makePlain(
          dataBrowser.classes.documentV2,
          part.name,
        );
        documents.push({ resource, text: part.text });

        return resource.subject;
      }

      default: {
        const resource = await makePlain(PLAIN_CLASSES[part.kind], part.name);
        await resource.save();

        return resource.subject;
      }
    }
  };

  const make = async (part: PlannedPart): Promise<void> => {
    subjects[part.key] ??= await makePart(part);
  };

  for (const part of plan.parts) await make(part);

  for (const app of apps) {
    await setAppTables(
      store,
      drive,
      subjects[app.key],
      Object.fromEntries(
        app.tables.map(key => [
          key,
          {
            table: tables[key].tableSubject,
            rowClass: tables[key].classSubject,
          },
        ]),
      ),
    );
  }

  // Written last, so a document can link to the other parts.
  for (const { resource, text } of documents) {
    if (text)
      await writeDocument(store, resource, textToBlocks(text, subjects));

    await resource.save();
  }

  await keys.settled();

  return { subjects, tables, warnings };
}

const PLAIN_CLASSES = {
  canvas: canvas.classes.canvas,
  chatroom: dataBrowser.classes.chatroom,
  meeting: dataBrowser.classes.meeting,
};

/** The spec of a planned table, with part and row keys turned into subjects. */
function linkedSpec(
  part: PlannedTable,
  parts: ReadonlyMap<string, PlannedPart>,
  tables: Record<string, BuildTableResult>,
) {
  const targets = new Map(
    part.spec.columns.flatMap(({ key, relatesTo }) =>
      key && relatesTo !== undefined ? [[key, relatesTo]] : [],
    ),
  );

  /** The subject of the row with this `_id` in another table. */
  const rowSubject = (table: string, id: unknown) => {
    const { rows } = parts.get(table) as PlannedTable;

    return tables[table].rowSubjects[rows.findIndex(row => row._id === id)];
  };

  return {
    ...part.spec,
    name: part.name,
    rowName: part.rowName,
    columns: part.spec.columns.map(({ relatesTo, ...column }) =>
      relatesTo === undefined
        ? column
        : { ...column, targetClass: tables[relatesTo].classSubject },
    ),
    rows: part.rows.map(({ _id, ...row }) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => {
          const table = targets.get(key);

          return [key, table === undefined ? value : rowSubject(table, value)];
        }),
      ),
    ),
  };
}

/**
 * Gives the node the keys of the apps being made. Without its key an app on a
 * hosted drive cannot write, and `handOverAppKey` quietly postpones the delivery
 * while the drive is still syncing, which it is right after making it. So each
 * key is handed over at once (from then on it is kept, encrypted, until it
 * arrives) and `settled` waits for the postponed ones. One that takes longer is
 * still delivered in the background.
 */
function deliverAppKeys(store: Store, drive: string) {
  const waiting = new Set<string>();
  const failures = new Map<string, unknown>();
  let done = () => {};

  const delivered = (app: string) => {
    waiting.delete(app);
    if (waiting.size === 0) done();
  };

  const unsubscribe = subscribeAppKeyHandover(store, ({ app }) =>
    delivered(app),
  );
  const needsDelivery = !store.noServer && !store.isUnhostedDrive(drive);

  return {
    async handOver({ app, secret, agent }: CreatedAppShell) {
      if (needsDelivery) waiting.add(app);

      try {
        await handOverAppKey(store, { drive, app, secret, agent });
      } catch (error) {
        failures.set(app, error);
      }
    },
    async settled() {
      if (waiting.size > 0) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, KEY_DELIVERY_TIMEOUT);

          done = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }

      // The apps are there and readable; only their writes have to wait.
      for (const [app, error] of failures) {
        if (waiting.has(app) || !needsDelivery)
          store.notifyError(
            error instanceof Error ? error : new Error(String(error)),
          );
      }
    },
    stop: unsubscribe,
  };
}
