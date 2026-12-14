// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../../../test/providers';
import { Mention } from './MarkdownMention';

const renderMention = (id: string, label: string) =>
  render(
    <StoreContext.Provider value={new Store({ connect: false })}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <Mention id={id} label={label} />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

describe('Mention', () => {
  afterEach(cleanup);

  // Agents and new resources get `atomic:` subjects; a chip for one was a
  // plain span, so clicking a mentioned person in a chat bubble did nothing.
  it.each([
    'atomic:agent:polle',
    'did:ad:agent:polle',
    'https://example.com/agents/polle',
  ])('links a mention of %s to the resource', subject => {
    renderMention(subject, 'Polle');
    expect(screen.getByText('Polle').closest('a')).not.toBeNull();
  });

  it('does not link a mention without a resource subject', () => {
    renderMention('not-a-subject', 'Plain');
    expect(screen.getByText('Plain').closest('a')).toBeNull();
  });
});
