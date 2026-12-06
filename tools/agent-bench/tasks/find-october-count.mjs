import { mentionsNumber, fail, nothingChanged, verdict } from '../lib/check.mjs';

export default {
  id: 'find-october-count',
  group: 'find',
  prompt: 'How many invoices did we send in October 2026, and what was their total amount?',
  async check(ctx, answer) {
    const october = ctx.invoices.filter(v => v.date.startsWith('2026-10'));
    const total = october.reduce((s, v) => s + v.amount, 0);
    if (!mentionsNumber(answer, october.length)) return fail(`answer does not give the count ${october.length}`);
    if (!mentionsNumber(answer, total)) return fail(`answer does not give the total ${total.toFixed(2)}`);
    return verdict(await nothingChanged(ctx), `${october.length} invoices, ${total.toFixed(2)}`);
  },
};
