// @wc-ignore-file
/** A seating plan, as a local model wrote it. Kept as it was but for
 *  its layout, mistakes included. */
export async function view({ root, store }) {
  root.className = 'atomic-ui';
  const data = await store.getData();
  const { table, rowClass, columns, tables } = data;
  const tafels = tables['tafels'];

  root.innerHTML = `
    <h1>Tafelschikking</h1>
    <p class="sub">Voeg gasten en tafels toe en sleep niemand: kies de tafel bij elke gast.</p>
    <h2>Tafels</h2>
    <div id="tafelrij"></div>
    <div id="tafels" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));margin:8px 0 24px;"></div>
    <h2>Gasten</h2>
    <input id="zoeken" placeholder="Zoek een gast…" style="margin-bottom:8px;">
    <div id="gasten"></div>
  `;
  const tafelrij = root.querySelector('#tafelrij');
  const tafelsEl = root.querySelector('#tafels');
  const gastenEl = root.querySelector('#gasten');
  const zoeken = root.querySelector('#zoeken');

  let tableRows = [];

  async function renderTafels() {
    tableRows = await store.getRows({
      table: tafels.table,
      rowClass: tafels.rowClass,
    });
    const guestRows = await store.getRows({ table, rowClass });
    const counts = {};

    for (const g of guestRows) {
      const t = g.get(columns.Tafel);
      const s = Array.isArray(t) ? t[0] : t;
      if (s) counts[s] = (counts[s] || 0) + 1;
    }

    const zonder = guestRows.filter(g => !g.get(columns.Tafel)).length;

    tafelrij.innerHTML = '';
    const btn = document.createElement('button');
    btn.className = 'atomic-button';
    btn.textContent = 'Voeg een tafel toe';

    btn.onclick = async () => {
      const nieuw = await store.ui.form({ class: tafels.rowClass });

      if (nieuw) {
        store.ui.toast('Tafel toegevoegd', { kind: 'success' });
        renderTafels();
      }
    };

    tafelrij.appendChild(btn);

    tafelsEl.innerHTML = '';

    for (const t of tableRows) {
      const n = counts[t.subject] || 0;
      const cap = t.get(columns.Capaciteit);
      const art = document.createElement('article');
      const titel = document.createElement('strong');
      titel.textContent = t.title;
      const info = document.createElement('div');
      info.textContent = `${n}${cap ? ' van ' + cap : ''} plaatsen bezet`;
      const vrij = document.createElement('button');
      vrij.textContent = 'Verwijder';

      vrij.onclick = async () => {
        const ok = await store.ui.confirm({
          title: `Tafel "${t.title}" verwijderen?`,
          body: 'Gasten die eraan zaten komen dan zonder tafel te zitten.',
          danger: true,
        });

        if (ok) {
          await t.destroy();
          store.ui.toast('Tafel verwijderd');
          renderTafels();
        }
      };

      art.appendChild(titel);
      art.appendChild(info);
      art.appendChild(vrij);
      tafelsEl.appendChild(art);
    }

    const leeg = document.createElement('article');
    leeg.innerHTML = `<strong>Zonder tafel</strong><div>${zonder} gast${zonder === 1 ? '' : 'en'}</div>`;
    tafelsEl.appendChild(leeg);
  }

  await renderTafels();

  const gastenList = await store.ui.list({
    root: gastenEl,
    filter: row => row.title.toLowerCase().includes(zoeken.value.toLowerCase()),
    onChange: () => renderTafels(),
    render: row => {
      const art = document.createElement('article');
      const links = document.createElement('div');
      const naam = document.createElement('strong');
      naam.textContent = row.title;
      links.appendChild(naam);
      const notities = row.get(columns.Notities);

      if (notities) {
        const op = document.createElement('div');
        op.textContent = notities;
        links.appendChild(op);
      }

      art.appendChild(links);

      const label = document.createElement('label');
      label.textContent = 'Tafel: ';
      const sel = document.createElement('select');
      const optGeen = document.createElement('option');
      optGeen.value = '';
      optGeen.textContent = '— nog geen tafel —';
      sel.appendChild(optGeen);

      for (const t of tableRows) {
        const opt = document.createElement('option');
        opt.value = t.subject;
        opt.textContent = t.title;
        sel.appendChild(opt);
      }

      const t = row.get(columns.Tafel);
      const current = Array.isArray(t) ? t[0] : t;
      sel.value = current || '';

      sel.onchange = async () => {
        if (sel.value) row.set(columns.Tafel, sel.value);
        else row.remove(columns.Tafel);
        await row.save();
        store.ui.toast(
          sel.value
            ? `${row.title} zit nu aan ${sel.options[sel.selectedIndex].text}`
            : `${row.title} heeft weer geen tafel`,
          { kind: 'success' },
        );
        renderTafels();
      };

      label.appendChild(sel);
      art.appendChild(label);

      const knoppen = document.createElement('div');
      const wijk = document.createElement('button');
      wijk.textContent = 'Wijzig';

      wijk.onclick = async () => {
        const got = await store.ui.form({ subject: row.subject });

        if (got) {
          store.ui.toast('Gast aangepast', { kind: 'success' });
          gastenList.refresh();
          renderTafels();
        }
      };

      const verw = document.createElement('button');
      verw.textContent = 'Verwijder';

      verw.onclick = async () => {
        const ok = await store.ui.confirm({
          title: `Gast "${row.title}" verwijderen?`,
          danger: true,
        });

        if (ok) {
          await row.destroy();
          store.ui.toast('Gast verwijderd');
          gastenList.refresh();
          renderTafels();
        }
      };

      knoppen.appendChild(wijk);
      knoppen.appendChild(verw);
      art.appendChild(knoppen);

      return art;
    },
  });

  zoeken.oninput = gastenList.refresh;
}
