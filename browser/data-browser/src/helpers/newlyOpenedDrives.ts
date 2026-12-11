import type { Resource } from '@tomic/lib';

/** The first visit after explicitly creating an empty drive in this tab. */
export const newlyOpenedDrives = new WeakSet<Resource>();
