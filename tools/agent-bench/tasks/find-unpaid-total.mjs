import { mentionsNumber, fail, nothingChanged, verdict } from '../lib/check.mjs';

export default {
  id: 'find-unpaid-total',
  group: 'find',
  prompt: 'How much does Meridian Law still owe us? Give me the total of their unpaid invoices.',
  async check(ctx, answer) {
    const total = ctx.invoices.filter(v => v.customer === 'Meridian Law' && !v.paid).reduce((s, v) => s + v.amount, 0);
    if (!mentionsNumber(answer, total)) return fail(`answer does not mention ${total.toFixed(2)}`);
    return verdict(await nothingChanged(ctx), `found ${total.toFixed(2)}`);
  },
};
