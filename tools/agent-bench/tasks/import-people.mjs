import { readAll, verdict } from '../lib/check.mjs';

const CSV = `name,email
Fatima El Amrani,fatima@studio-noord.nl
Joris Hendriks,joris@studio-noord.nl
Mei Lin Chen,meilin@studio-noord.nl
`;

export default {
  id: 'import-people',
  group: 'import',
  prompt: `Three people are joining the team next month. Add them to the Team folder like the others.\n\nnew-people.csv:\n${CSV}`,
  files: () => ({ 'new-people.csv': CSV }),
  async check(ctx) {
    const rows = await readAll(ctx, 'person', ['name', 'email', 'agent-id']);
    const problems = [];
    const want = CSV.trim().split('\n').slice(1).map(l => l.split(','));
    const existing = Object.values(ctx.people);
    for (const p of existing) {
      const row = rows.find(r => r.subject === p.subject);
      if (!row || row.name !== p.name || row.email !== p.email || row['agent-id'] !== p.agentId) problems.push(`${p.name} changed or missing`);
    }
    for (const [name, email] of want) {
      const found = rows.filter(r => r.name === name);
      if (found.length !== 1) problems.push(`expected one person "${name}", found ${found.length}`);
      else if (found[0].email !== email || found[0].parent !== ctx.folders.team) problems.push(`${name}: wrong email or not in Team`);
    }
    if (rows.length !== existing.length + want.length) problems.push(`expected ${existing.length + want.length} people, found ${rows.length}`);
    return verdict(problems, 'three people added to Team');
  },
};
