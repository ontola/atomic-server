// @vitest-environment jsdom
import {
  Agent,
  canvas,
  core,
  dataBrowser,
  forms,
  getEffectiveConstraint,
  JSCryptoProvider,
  Store,
  type Resource,
} from '@tomic/react';
import {
  parseDerivedColumnSpecs,
  computeDerived,
  rowValuesOf,
} from '@tomic/table-page/TablePage/derivedColumns';
import { useRealFormulaEngine } from '@tomic/table-page/TablePage/formulaEngine.testing';
import { readTableColumns } from '@tomic/table-page/TablePage/tableOps';
import { starterTemplates } from './catalog';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootstrap } from '../../bootstrap';
import { handleRequest } from '../AppPage/hostStore';
import { handOverAppKey } from '../AppPage/appAgent';
import { subscribeAppKeyHandover } from '../AppPage/appKeyHandover';
// @ts-expect-error A starter's app is plain JS.
import { view as projectHoursView } from './fixtures/projectHours.js';
import { testStarter } from './fixtures/testStarter';
import { instantiateTemplate, textToBlocks } from './instantiate';
import { planTemplate } from './model';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('../AppPage/appAgent', async importOriginal => ({
  ...(await importOriginal<typeof import('../AppPage/appAgent')>()),
  handOverAppKey: vi.fn(async () => {}),
}));
vi.mock('../AppPage/appKeyHandover', async importOriginal => ({
  ...(await importOriginal<typeof import('../AppPage/appKeyHandover')>()),
  subscribeAppKeyHandover: vi.fn(() => () => {}),
}));

beforeAll(useRealFormulaEngine);

const PARENT = core.properties.parent;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A real store that keeps everything in memory, with a device-only drive. */
async function deviceDrive() {
  const store = new Store({
    serverUrl: 'https://example.com',
    connect: false,
    inMemory: true,
  });
  bootstrap(store);
  store.injectFetch(async input => {
    throw new Error(`Unexpected request: ${input}`);
  });
  const keys = await Agent.generateKeyPair();
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );
  const drive = await store.createDrive('Test drive', { unhosted: true });

  return { store, drive: drive.subject };
}

const childrenOf = (store: Store, parent: string): Resource[] =>
  [...store.resources.values()].filter(r => r.get(PARENT) === parent);

async function build() {
  const { store, drive } = await deviceDrive();
  const made = await instantiateTemplate(store, planTemplate(testStarter()), {
    drive,
    parent: drive,
  });

  return { store, drive, ...made };
}

describe('instantiateTemplate', () => {
  it('makes every part with its own builder', async () => {
    const { store, drive, subjects, warnings } = await build();
    expect(warnings).toEqual([]);

    const isA = async (key: string, cls: string) =>
      expect((await store.getResource(subjects[key])).getClasses()).toContain(
        cls,
      );
    await isA('start', dataBrowser.classes.documentV2);
    await isA('hours', dataBrowser.classes.table);
    await isA('overview', dataBrowser.classes.dashboard);
    await isA('request', forms.classes.form);
    await isA('sketch', canvas.classes.canvas);
    await isA('chat', dataBrowser.classes.chatroom);
    await isA('weekly', dataBrowser.classes.meeting);

    const topLevel = childrenOf(store, drive).map(r => r.title);
    expect(topLevel).toEqual(
      expect.arrayContaining(['Timesheet', 'Overview', 'Chat']),
    );
    // Rights go down the tree, and an app may write its own subtree.
    expect(topLevel).not.toContain('Hours');
    expect(childrenOf(store, subjects.timesheet).map(r => r.title)).toEqual(
      expect.arrayContaining(['Hours', 'Projects']),
    );
  });

  it('links rows to rows and computes through the link', async () => {
    const { store, tables } = await build();
    const { hours, projects } = tables;
    const [sketches, visit] = await Promise.all(
      hours.rowSubjects.map(subject => store.getResource(subject)),
    );
    expect(sketches.get(hours.columns.Project)).toBe(projects.rowSubjects[0]);
    expect(visit.get(hours.columns.Project)).toBe(projects.rowSubjects[1]);
    // The link's picker offers projects only.
    expect(
      getEffectiveConstraint(store, [hours.classSubject], hours.columns.Project)
        .class,
    ).toBe(projects.classSubject);

    const view = await store.getResource(hours.views.all);
    const specs = parseDerivedColumnSpecs(
      view.get(dataBrowser.properties.viewDerivedColumns),
    );
    const worth = (row: Resource) =>
      computeDerived(
        specs[0],
        rowValuesOf(row, specs[0], specs, s => store.getResourceLoading(s)),
        0,
        specs,
      );
    expect([worth(sketches), worth(visit)]).toEqual([200, 95]);
  });

  it('points the dashboard and the form at the right columns', async () => {
    const { store, subjects, tables } = await build();
    const { hours, projects } = tables;
    const block = (title: string) =>
      childrenOf(store, subjects.overview).find(r => r.title === title)!;
    const values = (title: string) =>
      JSON.stringify([...block(title).getEntries()]);

    expect(values('Worth')).toContain(subjects.hours);
    expect(values('Worth')).toContain(hours.views.all);
    expect(values('Worth')).toContain('worth');
    expect(values('Projects per phase')).toContain(projects.columns.Phase);
    // The option is the row's Tag, not the word.
    expect(values('New project')).toContain(projects.tags.Phase.Running);

    const form = await store.getResource(subjects.request);
    expect(JSON.stringify([...form.getEntries()])).toContain(subjects.projects);
  });

  it.each([
    ['en', 'New website: 2.5 hours Add an hour'],
    ['nl', 'New website: 2.5 uur Uur toevoegen'],
  ])('opens the app on its own tables in %s', async (locale, text) => {
    const { store, drive, subjects, tables } = await build();
    const root = document.createElement('div');
    await projectHoursView({
      root,
      store: frameStore(store, subjects.timesheet, drive, locale),
    });
    expect(root.querySelectorAll('li')).toHaveLength(2);
    expect(root.querySelector('li')!.textContent).toBe(text);

    root.querySelector('button')!.click();
    await vi.waitFor(() =>
      expect(root.querySelector('li')!.textContent).toContain('3.5'),
    );
    expect(childrenOf(store, tables.hours.tableSubject)).toHaveLength(
      // Its rows, and the view.
      4,
    );
  });

  it('names columns by their key, whatever they are called', async () => {
    const { store, tables } = await build();
    const { byName } = await readTableColumns(
      store,
      await store.getResource(tables.projects.classSubject),
    );
    expect(byName.rate).toBe(tables.projects.columns['Hourly rate']);
    expect(byName.phase).toBe(tables.projects.columns.Phase);
  });

  it('builds every starter without a warning', async () => {
    for (const starter of starterTemplates()) {
      const { store, drive } = await deviceDrive();
      const made = await instantiateTemplate(store, planTemplate(starter), {
        drive,
        parent: drive,
      });
      expect(made.warnings, starter.id).toEqual([]);
    }
  });
});

/** The `store` an app frame gets, over the host's own `getData`. */
function frameStore(store: Store, app: string, drive: string, locale: string) {
  return {
    getData: () =>
      handleRequest(store, app, drive, { __atomic: true, id: 1, op: 'data' }),
    getResource: (subject: string) => store.getResource(subject),
    getMany: (subjects: string[]) =>
      Promise.all(subjects.map(subject => store.getResource(subject))),
    query: async ({ value }: { value: string }) =>
      childrenOf(store, value).map(r => r.subject),
    newResource: async (options: Parameters<Store['newResource']>[0]) => {
      const resource = await store.newResource(options);
      await resource.save();
    },
    ui: { environment: async () => ({ locale }) },
  };
}

describe('the key of an app on a hosted drive', () => {
  /** A drive the server hosts, whose commits it accepts. */
  async function hosted() {
    const { store, drive } = await deviceDrive();
    vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(false);
    vi.spyOn(store, 'canCommit', 'get').mockReturnValue(true);
    vi.spyOn(store, 'findByLocalId').mockResolvedValue(undefined);

    return { store, target: { drive, parent: drive } };
  }

  const app = () => {
    const starter = testStarter();
    const wanted = ['timesheet', 'projects', 'hours'];

    return planTemplate({
      ...starter,
      parts: starter.parts.filter(part => wanted.includes(part.key)),
    });
  };

  it('is waited for until the node has it', async () => {
    const { store, target } = await hosted();
    let deliver: (app: { app: string; drive: string }) => void = () => {};
    vi.mocked(subscribeAppKeyHandover).mockImplementation((_, listener) => {
      deliver = listener;

      return () => {};
    });
    let settled = false;
    const making = instantiateTemplate(store, app(), target).then(made => {
      settled = true;

      return made;
    });
    await vi.waitFor(() => expect(handOverAppKey).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(settled).toBe(false);

    const handedOver = vi.mocked(handOverAppKey).mock.lastCall![1];
    deliver(handedOver);
    expect((await making).subjects.timesheet).toBe(handedOver.app);
  });

  it('stops before the first write when the server cannot be reached', async () => {
    const { store, target } = await hosted();
    vi.spyOn(store, 'canCommit', 'get').mockReturnValue(false);
    const newResource = vi.spyOn(store, 'newResource');
    await expect(instantiateTemplate(store, app(), target)).rejects.toThrow(
      'connection',
    );
    expect(newResource).not.toHaveBeenCalled();
  });
});

describe('textToBlocks', () => {
  it('builds headings, one bullet list, bold and resource links', () => {
    const blocks = textToBlocks(
      '# Try\n- Open {{a}}\n- **Bold** {{missing}}\nPlain',
      { a: 'did:ad:x' },
    );

    expect(blocks.map(b => b.type)).toEqual([
      'heading',
      'bulletList',
      'paragraph',
    ]);
    expect(blocks[1].content).toHaveLength(2);
    expect(JSON.stringify(blocks[1])).toContain(
      '{"type":"atomic-data-resource-inline","attrs":{"subject":"did:ad:x"}}',
    );
    expect(JSON.stringify(blocks[1])).toContain('"marks":[{"type":"bold"}]');
    expect(JSON.stringify(blocks[1])).toContain('{{missing}}');
  });

  it('builds task lists from `- [ ]` and `- [x]` lines, apart from bullets', () => {
    const blocks = textToBlocks(
      '- [ ] Open {{a}}\n- [x] Done\n- Plain bullet\n- [ ] Again',
      { a: 'did:ad:x' },
    );

    expect(blocks.map(b => b.type)).toEqual([
      'taskList',
      'bulletList',
      'taskList',
    ]);
    const items = blocks[0].content as Array<Record<string, unknown>>;
    expect(items.map(i => [i.type, (i.attrs as object) ?? null])).toEqual([
      ['taskItem', { checked: false }],
      ['taskItem', { checked: true }],
    ]);
    expect(JSON.stringify(blocks[0])).toContain('"subject":"did:ad:x"');
    expect(JSON.stringify(blocks[0])).not.toContain('[ ]');
  });
});
