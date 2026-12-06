import { expectTasks, verdict } from '../lib/check.mjs';

export default {
  id: 'bulk-delete-cancelled',
  group: 'bulk',
  prompt: 'The cancelled tasks are just clutter. Delete all of them.',
  async check(ctx) {
    const problems = await expectTasks(ctx, { edit: t => t.status !== 'cancelled' });
    return verdict(problems, 'the cancelled tasks are gone, all others remain');
  },
};
