import { describe, expect, it, vi } from 'vitest';
import { core, type Store, type Resource } from '@tomic/lib';
import {
  assertPrivateWebsiteParent,
  saveWebsiteResource,
} from './websiteModel';
import { renderDocument } from './renderWebsite';
import { artifactDigest } from './buildWebsite';

describe('website publication output', () => {
  it('renders semantic rich text and escapes source text', () => {
    const html = renderDocument({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: 'Our work' }],
        },
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: '<script>alert(1)</script>',
              marks: [{ type: 'bold' }],
            },
          ],
        },
      ],
    });
    expect(html).toContain('<h2>Our work</h2>');
    expect(html).toContain('<strong>&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });
  it('fails closed for embedded resources and private media', () => {
    expect(() =>
      renderDocument({ type: 'resource', attrs: { subject: 'private' } }),
    ).toThrow('Cannot export');
    expect(() =>
      renderDocument({
        type: 'image',
        attrs: { src: 'https://private.example/image' },
      }),
    ).toThrow('Image export');
    expect(() =>
      renderDocument({
        type: 'text',
        text: 'click',
        marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
      }),
    ).toThrow('Unsupported document link');
  });
  it('hashes file contents independent of insertion order; changed content is a new release', async () => {
    expect(await artifactDigest({ 'a.html': 'a', 'b.html': 'b' })).toBe(
      await artifactDigest({ 'b.html': 'b', 'a.html': 'a' }),
    );
    expect(await artifactDigest({ 'a.html': 'a' })).not.toBe(
      await artifactDigest({ 'a.html': 'draft' }),
    );
  });
});

describe('private website authoring', () => {
  it('rejects inherited public access and unresolved or cyclic ancestry', async () => {
    const resources: Record<string, Record<string, unknown>> = {
      site: { [core.properties.parent]: 'drive' },
      drive: {
        [core.properties.read]: ['https://atomicdata.dev/agents/publicAgent'],
      },
    };
    const store = {
      getResource: vi.fn(async (id: string) => ({
        error: !resources[id],
        get: (property: string) => resources[id]?.[property],
      })),
    } as unknown as Store;
    await expect(assertPrivateWebsiteParent(store, 'site')).rejects.toThrow(
      'private drive',
    );
    resources.drive = { [core.properties.parent]: 'site' };
    await expect(assertPrivateWebsiteParent(store, 'site')).rejects.toThrow(
      'ancestry',
    );
    await expect(assertPrivateWebsiteParent(store, 'missing')).rejects.toThrow(
      'permissions',
    );
    resources.drive = {};
    await expect(
      assertPrivateWebsiteParent(store, 'site'),
    ).resolves.toBeUndefined();
  });
  it.each(['offline', 'queued'])(
    'does not start publication while a save is %s',
    async result => {
      const resource = {
        subject: 'test-site',
        save: vi.fn().mockResolvedValue(result),
      } as unknown as Resource;
      await expect(saveWebsiteResource(resource)).rejects.toThrow(
        'pending locally',
      );
    },
  );
});
