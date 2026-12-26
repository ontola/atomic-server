// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import Markdown from './Markdown';

const navigate = vi.fn(async () => {});

const renderMarkdown = (text: string, markExternalLinks = false) =>
  render(
    <StoreContext.Provider value={new Store({ connect: false })}>
      <ThemeProvider
        theme={buildTheme(false, '#1b50d8')}
        hostOverrides={{ navigateWithTransition: navigate }}
      >
        <Markdown text={text} markExternalLinks={markExternalLinks} />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

describe('Markdown links', () => {
  afterEach(() => {
    cleanup();
    navigate.mockClear();
  });

  const clickLink = (text: string) => {
    const link = screen.getByText(text).closest('a');
    expect(link).not.toBeNull();
    fireEvent.click(link!);
  };

  // A link to another resource by its subject opens it in the app. A plain
  // `<a href="atomic:…">` leads nowhere: the browser can't open that scheme.
  it.each(['atomic:abc123', 'did:ad:abc123'])(
    'opens a link to %s in the app',
    subject => {
      renderMarkdown(`See [the plan](${subject}).`);
      clickLink('the plan');

      expect(navigate).toHaveBeenCalledWith(
        `/show?subject=${encodeURIComponent(subject)}`,
      );
    },
  );

  it('opens a link to an atomic subject in the app in a chat message too', () => {
    renderMarkdown('[the plan](atomic:abc123)', true);
    clickLink('the plan');

    expect(navigate).toHaveBeenCalledWith(
      `/show?subject=${encodeURIComponent('atomic:abc123')}`,
    );
  });

  it('keeps an ordinary web link as it is', () => {
    renderMarkdown('[a site](https://example.com/page)');

    const link = screen.getByText('a site').closest('a');

    expect(link?.getAttribute('href')).toBe('https://example.com/page');
    fireEvent.click(link!);
    expect(navigate).not.toHaveBeenCalled();
  });

  // A mention in a Markdown value is a badge that opens what it names, also
  // for the `atomic:` subjects agents and new resources get (#3276).
  it.each(['atomic:agent:polle', 'did:ad:agent:polle'])(
    'opens a mentioned %s from a Markdown value',
    subject => {
      renderMarkdown(`Ask [@id="${subject}" label="Polle"] about it.`);
      clickLink('Polle');

      expect(navigate).toHaveBeenCalledWith(
        `/show?subject=${encodeURIComponent(subject)}`,
      );
    },
  );
});
