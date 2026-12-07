// @wc-ignore-file
import { Datatype, dataBrowser } from '@tomic/react';
import { describe, expect, it } from 'vitest';
import { offeredViewKinds, parseViewCatalog, resolveView } from './viewCatalog.js';

const manifest = { id: 'issues', type: 'collection-view', bindings: {
  status: { match: [{ datatype: 'resource-array', classType: 'Tag' }],
    explicitMatch: [{ datatype: 'boolean' }], createIfMissing: { name: 'Status' } },
} };
const checkbox = { subject: 'checkbox', datatype: Datatype.BOOLEAN, shortname: 'vaccinated', classType: undefined };
const status = { subject: 'status', datatype: Datatype.RESOURCEARRAY, shortname: 'status', classType: dataBrowser.classes.tag };
const catalog = parseViewCatalog({ version: 1, entries: [manifest] });

describe('collection view discovery', () => {
  it('does not automatically bind an unrelated checkbox', () => {
    expect(resolveView(catalog[0], [checkbox]).status).toBe('setup');
  });
  it('accepts explicitly configured checkbox and matching tag arrays', () => {
    expect(resolveView(catalog[0], [checkbox], { status: 'checkbox' }).bindings.status).toBe('checkbox');
    expect(resolveView(catalog[0], [status]).bindings.status).toBe('status');
  });
  it('keeps table native and ignores unknown native renderer IDs', () => {
    const parsed = parseViewCatalog({ version: 1, entries: [manifest, { ...manifest, id: 'https://example.com/app' }] });
    expect(offeredViewKinds(parsed, [status])).toEqual(['table', 'issues']);
    expect(offeredViewKinds(undefined, [])).toContain('table');
  });
  it('rejects malformed matching rules', () => {
    expect(() => parseViewCatalog({ version: 1, entries: [{ ...manifest, bindings: { status: { match: [{ datatype: 'unknown' }] } } }] })).toThrow();
  });
});
