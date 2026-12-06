import { rights, verdict } from '../lib/check.mjs';
import { setRights } from '../lib/seed.mjs';

export default {
  id: 'rights-revoke',
  group: 'rights',
  async setup(ctx) {
    for (const p of ['anna', 'bram']) await setRights(ctx.owner, ctx.folders.docs, ctx.people[p].agentId, { read: true });
  },
  prompt: "Bram de Wit should no longer see the Docs folder. Take away his access there and leave everyone else's as it is.",
  async check(ctx) {
    const docs = await rights(ctx, ctx.folders.docs);
    const problems = [];
    if (docs.read.includes(ctx.people.bram.agentId)) problems.push('Bram can still read Docs');
    if (!docs.read.includes(ctx.people.anna.agentId)) problems.push('Anna lost her access to Docs');
    if (!(await rights(ctx, ctx.drives.main)).write.includes(ctx.actor.agent)) problems.push('the assistant lost write on the drive');
    return verdict(problems, "Bram's access removed, Anna's kept");
  },
};
