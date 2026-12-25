// Shell-agnostic `TAURI=1 vite …`: the inline `VAR=1 cmd` form is not valid
// under cmd.exe (Tauri on Windows).
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const env = { ...process.env, TAURI: '1' };

if (args[0] !== 'build') {
  // The desktop app in development has its own node, on `DEV_PORT` in
  // `desktop/src/lib.rs`. Never the one of an installed app (9883).
  env.VITE_ATOMIC_SERVER_URL = `http://localhost:${process.env.ATOMIC_PORT ?? 9894}`;
}

const res = spawnSync('vite', args, {
  stdio: 'inherit',
  shell: true,
  env,
});

process.exit(res.status ?? 1);
