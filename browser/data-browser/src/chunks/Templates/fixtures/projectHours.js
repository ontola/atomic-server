// @wc-ignore-file
// The hours written on each project, with a button that adds one.
// Example of a starter's app: see ../README.md.
const P = 'https://atomicdata.dev/properties/';
const TEXT = {
  en: { hours: n => `${n} hours`, add: 'Add an hour', row: 'Work' },
  nl: { hours: n => `${n} uur`, add: 'Uur toevoegen', row: 'Werk' },
};

/** The columns of a table, by their key: `column.rate` is a property subject. */
async function columnsOf(store, rowClass) {
  const cls = await store.getResource(rowClass);
  const properties = await store.getMany([
    ...(cls.get(`${P}requires`) ?? []),
    ...(cls.get(`${P}recommends`) ?? []),
  ]);

  return Object.fromEntries(
    properties.map(p => [p.get(`${P}shortname`), p.subject]),
  );
}

/** The rows of a table. Its views are its children too. */
const rowsOf = async (store, { table, rowClass }) =>
  (
    await store.getMany(
      await store.query({ property: `${P}parent`, value: table }),
    )
  ).filter(row => row.hasClasses(rowClass));

export async function view({ root, store }) {
  const { locale = 'en' } = await store.ui.environment();
  const t = TEXT[locale] ?? TEXT.en;
  // The tables of the starter, by the keys of its parts.
  const { tables } = await store.getData();
  const { projects, hours } = tables;
  const column = await columnsOf(store, hours.rowClass);

  async function draw() {
    const entries = await rowsOf(store, hours);
    const items = (await rowsOf(store, projects)).map(project => {
      const total = entries
        .filter(entry => entry.get(column.project) === project.subject)
        .reduce((sum, entry) => sum + (entry.get(column.hours) ?? 0), 0);
      const item = document.createElement('li');
      item.textContent = `${project.get(`${P}name`)}: ${t.hours(total)} `;

      const add = document.createElement('button');
      add.textContent = t.add;

      add.onclick = async () => {
        await store.newResource({
          parent: hours.table,
          isA: [hours.rowClass],
          propVals: {
            [`${P}name`]: t.row,
            [column.project]: project.subject,
            [column.hours]: 1,
          },
        });
        await draw();
      };

      item.append(add);

      return item;
    });
    root.replaceChildren(...items);
  }

  await draw();
}
