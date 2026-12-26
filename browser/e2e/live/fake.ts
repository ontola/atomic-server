import { fakeOllama, type Reply } from '../tests/ollama-mock';

const source = (list: string) => `export async function view({ root, store }) {
  const table = await store.getData();
  const { antwoord } = await store.getColumns(table.rowClass);
  root.innerHTML = '<label>Antwoord <input></label><button>Klaar</button><ul></ul>';
  const draw = async () => {
    root.querySelector('ul').textContent = (await store.getRows(table)).map(row => row.get(antwoord)).join(', ');
  };
  root.querySelector('button').onclick = async () => {
    await store.newResource({ parent: table.table, isA: [table.rowClass], propVals: { [antwoord]: root.querySelector('input').value } });
    await draw();
  };
  ${list}
}`;

const appIn = (results: string[]) =>
  /"app":\s*"([^"]+)"/.exec(results.join('\n'))?.[1] ?? '';

const write =
  (list: string, then: object[] = []) =>
  (results: string[]): Reply => ({
    calls: [
      {
        name: 'update_app',
        arguments: { app: appIn(results), source: source(list) },
      },
      {
        name: 'try_app',
        arguments: { app: appIn(results), steps: then },
      },
    ],
  });

const STEPS = [
  { type: '42', into: 'Antwoord' },
  { press: 'Klaar' },
  { reopen: true },
  { see: '42' },
];

/** An answer to the question that is no app. */
const tables = (): Reply => ({
  calls: ['Gasten', 'Tafels'].map(name => ({
    name: 'create_table',
    arguments: { name, columns: [{ name: 'Plek', type: 'number' }] },
  })),
});

const create = (): Reply => ({
  calls: [
    {
      name: 'create_app',
      arguments: {
        name: 'Tafels oefenen',
        emoji: '✖️',
        rowNameSingular: 'Ronde',
        rowNamePlural: 'Rondes',
        columns: [{ name: 'Antwoord', type: 'text' }],
      },
    },
  ],
});

/** Every way a case can end, to try the suite itself without a model. */
const scripts = (
  freeze: () => Promise<void>,
): ((results: string[]) => Reply)[][] => [
  [
    create,
    write('drow();', STEPS),
    write('', STEPS),
    write('await draw();', STEPS),
    () => ({ text: 'De app is klaar.' }),
    () => ({ text: 'Dat kan nu ook.' }),
  ],
  Array(3).fill(() => ({ text: 'Ik maak', error: 'XML syntax error' })),
  [create, () => ({ calls: [], text: 'Verder', promptTokens: 1e6 })],
  [
    create,
    write('await draw();'),
    () => {
      void freeze();

      return { text: 'Nu loopt de pagina vast' };
    },
  ],
  [tables, () => ({ text: 'De tafelschikking is klaar.' })],
];

/** `n`: which case of the run it answers. `freeze` makes its page hang. */
export async function fakeModel(n: number, freeze: () => Promise<void>) {
  const model = await fakeOllama(
    scripts(freeze)[n] ?? [() => ({ text: 'Klaar.' })],
  );
  const timer = setInterval(() => {
    if (model.waiting() > 0) void model.next();
  }, 200);

  return {
    url: model.url,
    close: () => {
      clearInterval(timer);
      model.close();
    },
  };
}
