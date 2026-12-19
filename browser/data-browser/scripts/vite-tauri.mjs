// Shell-agnostic `TAURI=1 vite …`: the inline `VAR=1 cmd` form is not valid
// under cmd.exe (Tauri on Windows).
import { spawnSync } from 'node:child_process';

const res = spawnSync('vite', process.argv.slice(2), {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, TAURI: '1' },
});

process.exit(res.status ?? 1);
