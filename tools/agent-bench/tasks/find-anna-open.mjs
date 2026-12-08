import { NAMES_FORMAT, exactNames, nothingChanged, verdict } from '../lib/check.mjs';

export default {
  id: 'find-anna-open',
  group: 'find',
  prompt: `Which tasks assigned to Anna Jansen are still open, so neither done nor cancelled? ${NAMES_FORMAT}`,
  async check(ctx, answer) {
    const open = ctx.tasks.filter(t => t.assignee === 'anna' && ['todo', 'doing'].includes(t.status));
    const named = exactNames(answer, ctx.tasks.map(t => t.name), open.map(t => t.name));
    if (!named.pass) return named;
    return verdict(await nothingChanged(ctx), named.reason);
  },
};
