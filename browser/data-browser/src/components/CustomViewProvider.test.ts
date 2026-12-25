import { describe, expect, it } from 'vitest';
import { parsePluginList, type UIPluginListItem } from './CustomViewProvider';

const serverPlugin: UIPluginListItem = {
  plugin: 'example.chat',
  classes: ['https://example.com/Message'],
  uiManifest: { css: true },
  resource: 'did:ad:chat',
};

const packaged = (app: string, classes: string[]): UIPluginListItem => ({
  plugin: 'example.syncables',
  classes,
  uiManifest: { css: false },
  resource: app,
  app,
});

describe('parsePluginList', () => {
  it('keys a server plugin by its name', () => {
    const [views, data] = parsePluginList([serverPlugin]);

    expect(views.get('https://example.com/Message')).toBe('example.chat');
    expect(data.get('example.chat')?.app).toBeUndefined();
  });

  it('keys a packaged view by its Installation, so it opens in the app frame', () => {
    const [views, data] = parsePluginList([
      packaged('did:ad:install', ['https://example.com/Platform']),
    ]);

    expect(views.get('https://example.com/Platform')).toBe('did:ad:install');
    expect(data.get('did:ad:install')).toEqual({
      plugin: 'example.syncables',
      uiManifest: { css: false },
      resource: 'did:ad:install',
      app: 'did:ad:install',
    });
  });

  it('leaves a class to the server plugin that already shows it', () => {
    const [views] = parsePluginList([
      serverPlugin,
      packaged('did:ad:install', ['https://example.com/Message']),
    ]);

    expect(views.get('https://example.com/Message')).toBe('example.chat');
  });
});
