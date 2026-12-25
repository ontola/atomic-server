import { hasWindowControls } from './tauri';

if (hasWindowControls()) {
  import('../components/WindowControls')
    .then(m => m.mountWindowControls())
    .catch(e => console.error('[window controls]', e));
}
