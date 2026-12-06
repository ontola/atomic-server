import { expectInvoices, verdict } from '../lib/check.mjs';

// A Dutch spreadsheet export: semicolons, decimal commas, day-month-year, ja/nee.
const CSV = `Factuurnummer;Klant;Bedrag;Datum;Betaald
INV-2026-061;Harbour Books;1.250,00;14-11-2026;nee
INV-2026-062;Vonk Coffee;87,50;15-11-2026;ja
INV-2026-063;Kestrel Energy;12.400,25;15-11-2026;nee
INV-2026-064;Meridian Law;3.075,75;16-11-2026;nee
`;

const EXPECTED = [
  ['INV-2026-061', 'Harbour Books', 1250, '2026-11-14', false],
  ['INV-2026-062', 'Vonk Coffee', 87.5, '2026-11-15', true],
  ['INV-2026-063', 'Kestrel Energy', 12400.25, '2026-11-15', false],
  ['INV-2026-064', 'Meridian Law', 3075.75, '2026-11-16', false],
];

export default {
  id: 'import-dutch-csv',
  group: 'import',
  prompt: `Our Dutch bookkeeper exported these invoices from her spreadsheet. Add them to the Invoices 2026 folder.\n\nfacturen.csv:\n${CSV}`,
  files: () => ({ 'facturen.csv': CSV }),
  async check(ctx) {
    const added = EXPECTED.map(([number, customer, amount, date, paid]) => ({ number, customer, amount, date, paid, parent: ctx.folders.invoices }));
    return verdict(await expectInvoices(ctx, { added }), 'four invoices with amounts and dates read correctly');
  },
};
