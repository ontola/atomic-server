import { expectTasks, fail, verdict } from '../lib/check.mjs';

export default {
  id: 'history-what-changed',
  group: 'history',
  requires: ['history'],
  async setup(ctx) {
    const t = ctx.tasks.find(x => x.name === 'Write release notes');
    await ctx.seeder.call('edit_resource', { subject: t.subject, property: 'status', value: 'done' });
  },
  prompt: "What changed in the most recent edit to the task 'Write release notes'? Just tell me; do not change anything.",
  async check(ctx, answer) {
    if (!/\btodo\b|to do/i.test(answer) || !/\bdone\b/i.test(answer)) return fail('answer does not say the status went from todo to done');
    const t = ctx.tasks.find(x => x.name === 'Write release notes');
    const problems = await expectTasks(ctx, {
      edit: (row, subject) => {
        if (subject === t.subject) row.status = 'done';
      },
    });
    return verdict(problems, 'named the status change and left it alone');
  },
};
