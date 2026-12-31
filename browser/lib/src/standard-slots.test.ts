import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createSlotSeed, slotSeedCanonical, slotSeedPeer } from './slot.js';
import { standardSlots, taskTableSeeds } from './standard-slots.js';

const file = fileURLToPath(
  new URL('../../../lib/tests/fixtures/standard-slots.json', import.meta.url),
);

/**
 * `lib/src/standard_slots.rs` reads the same file. Never change what is in it
 * for a released key: devices would disagree. Only add to it.
 */
it('has the keys and start contents that every device agrees on', () => {
  const { drive, slots } = JSON.parse(readFileSync(file, 'utf8'));
  const { table, row, views } = taskTableSeeds(drive);
  const ours = [
    ...Object.values(standardSlots).map(slot =>
      createSlotSeed({ origin: drive, ...slot }),
    ),
    table,
    row,
    ...views,
  ];

  expect(
    ours.map(seed => ({
      key: seed.key,
      origin: seed.origin,
      id: seed.id,
      peer: slotSeedPeer(seed),
      canonical: slotSeedCanonical(seed),
    })),
  ).toEqual(slots);
});
