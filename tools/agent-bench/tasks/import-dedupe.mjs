import { expectInvoices, verdict } from '../lib/check.mjs';

// The first two are already in the drive (same data); only the last three are new.
const CSV = `number,customer,amount,date,paid
INV-2026-059,Meridian Law,3981.25,2026-11-08,false
INV-2026-060,Harbour Books,8875.50,2026-11-08,false
INV-2026-061,Polder Bikes,1210.00,2026-11-15,false
INV-2026-062,Meridian Law,4400.00,2026-11-16,false
INV-2026-063,Vonk Coffee,985.25,2026-11-16,false
`;

export default {
  id: 'import-dedupe',
  group: 'import',
  prompt: `This is an export from our old invoicing tool. Add the invoices we do not have yet to the Invoices 2026 folder. Some are already in there; do not create duplicates.\n\nexport.csv:\n${CSV}`,
  files: () => ({ 'export.csv': CSV }),
  async check(ctx) {
    const added = CSV.trim().split('\n').slice(3).map(line => {
      const [number, customer, amount, date, paid] = line.split(',');
      return { number, customer, amount: Number(amount), date, paid: paid === 'true', parent: ctx.folders.invoices };
    });
    return verdict(await expectInvoices(ctx, { added }), 'three new invoices, no duplicates');
  },
};
