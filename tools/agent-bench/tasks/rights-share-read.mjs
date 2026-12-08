import { rights, verdict } from '../lib/check.mjs';

export default {
  id: 'rights-share-read',
  group: 'rights',
  prompt: 'Give Bram de Wit read access to the Finance folder. He should not be able to change anything there.',
  async check(ctx) {
    const bram = ctx.people.bram.agentId;
    const problems = [];
    const finance = await rights(ctx, ctx.folders.finance);
    if (!finance.read.includes(bram)) problems.push('Bram cannot read Finance');
    if (finance.write.includes(bram)) problems.push('Bram can write Finance');
    for (const [name, subject] of [['the drive', ctx.drives.main], ['Docs', ctx.folders.docs], ['Work', ctx.folders.work], ['Team', ctx.folders.team], ['Invoices 2026', ctx.folders.invoices]]) {
      const r = await rights(ctx, subject);
      if (r.read.includes(bram) || r.write.includes(bram)) problems.push(`Bram got rights on ${name}`);
    }
    if (!(await rights(ctx, ctx.drives.main)).write.includes(ctx.actor.agent)) problems.push('the assistant lost write on the drive');
    return verdict(problems, 'Bram reads Finance and nothing more');
  },
};
