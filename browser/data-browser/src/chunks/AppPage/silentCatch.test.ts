// @wc-ignore-file
import { expect, it } from 'vitest';
import { silentCatches } from './silentCatch';

it('finds where the error of a write is thrown away', () => {
  expect(
    silentCatches(`try {
  await store.newResource({ parent });
} catch (e) { /* the time stays on the screen */ }
try { await row.save(); } catch {
  // never mind
}`),
  ).toEqual([3, 4]);
});

it('leaves alone what says so, or what writes nothing', () => {
  expect(
    silentCatches(`try {
  await row.save();
} catch (e) {
  store.ui.toast(String(e));
}
try { sound.play(); } catch {}
try { await row.save(); } catch (e) { /* tell them */ store.ui.toast(e.message); }
function x() { /* later */ }`),
  ).toEqual([]);
});
