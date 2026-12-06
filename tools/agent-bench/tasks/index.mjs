// Loads every task file in this directory (files without a default export,
// like shared data, are skipped).
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GROUPS = ['find', 'bulk', 'import', 'apps', 'history', 'rights'];

export async function loadTasks({ task, group } = {}) {
  const files = (await readdir(HERE)).filter(f => f.endsWith('.mjs') && f !== 'index.mjs').sort();
  const tasks = [];
  for (const f of files) {
    const mod = await import(path.join(HERE, f));
    if (mod.default?.id) tasks.push({ requires: [], ...mod.default });
  }
  tasks.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || a.id.localeCompare(b.id));
  return tasks.filter(t => (!task || t.id === task) && (!group || t.group === group));
}
