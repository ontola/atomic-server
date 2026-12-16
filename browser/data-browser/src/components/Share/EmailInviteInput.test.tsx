// @vitest-environment jsdom
// @wc-ignore-file
import React, { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { core, Resource, Store, StoreContext } from '@tomic/react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { EmailInviteInput, parseRecipients } from './EmailInviteInput';
import type { ShareRole } from './RoleSelect';

afterEach(cleanup);
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const theme = { colors: {} } as unknown as DefaultTheme;
const writeRole: ShareRole = 'write';

const agent = 'atomic:agent:9Hc-J_2n4jIpXqzTZMDSnNFOFB1fWqCsGSk3Wdyy9Bs';

function RecipientInput({ allowEmail }: { allowEmail: boolean }) {
  const [recipients, setRecipients] = useState<string[]>([]);
  const [draft, setDraft] = useState('');

  return (
    <ThemeProvider theme={theme}>
      <EmailInviteInput
        recipients={recipients}
        onRecipientsChange={setRecipients}
        allowEmail={allowEmail}
        draft={draft}
        onDraftChange={setDraft}
        role={writeRole}
        onRoleChange={() => undefined}
      />
    </ThemeProvider>
  );
}

const renderInput = (allowEmail = true, name?: string) => {
  const store = new Store({
    serverUrl: 'https://node.example',
    connect: false,
  });
  const profile = new Resource(agent);
  profile.applyHydratedValues([[core.properties.isA, [core.classes.agent]]]);
  if (name) profile.applyHydratedValues([[core.properties.name, name]]);
  store.addResource(profile);

  return render(
    <StoreContext.Provider value={store}>
      <RecipientInput allowEmail={allowEmail} />
    </StoreContext.Provider>,
  );
};

it.each([
  [undefined, '9Hc-J…y9Bs'],
  ['Avery', 'Avery'],
])(
  'shows a compact recipient label for %s while keeping the full ID',
  (name, label) => {
    const { getByRole, getByText, getByLabelText } = renderInput(true, name);
    fireEvent.paste(getByRole('textbox'), {
      clipboardData: { getData: () => agent },
    });
    const chip = getByText(label!).closest('[title]')!;
    expect(chip.getAttribute('title')).toBe(agent);
    expect(chip.querySelector('[data-agent-avatar]')).toBeTruthy();
    expect(getByLabelText(`Remove ${agent}`)).toBeTruthy();
  },
);

it('preserves key case and separates IDs from email delivery, including aliases', () => {
  const legacy =
    agent.replace('atomic:', 'did:ad:').replace('-', '+').replace('_', '/') +
    '=';
  const emails = ['mail@example.org'];
  const direct = agent.toLowerCase();
  const result = parseRecipients(
    [agent, legacy, direct, 'Mail@example.org', ...emails],
    true,
  );

  expect(result.agents).toEqual([agent, direct]);
  expect(result.emails).toEqual(emails);
  expect(result.invalid).toEqual([]);
});

it('keeps malformed IDs out of both kinds of sharing', () => {
  const invalid = [
    'atomic:agent:',
    'atomic:agent:truncated',
    'atomic:agent:fake@example.com',
    'atomic:node:' + 'A'.repeat(43),
    agent + '#profile',
    agent + '?test',
  ];

  expect(parseRecipients(invalid, true)).toEqual({
    recipients: [],
    agents: [],
    emails: [],
    invalid,
  });
});

it('pastes mixed lines into removable chips and leaves every invalid entry editable', () => {
  const { getByRole, getByLabelText } = renderInput();
  const input = getByRole('textbox') as HTMLInputElement;

  fireEvent.paste(input, {
    clipboardData: {
      getData: () => `BAD\n${agent}\r\nWrong; HELLO@example.org, ${agent}`,
    },
  });
  expect(input.value).toBe('BAD Wrong');
  expect(getByLabelText('Remove hello@example.org')).toBeTruthy();
  fireEvent.click(getByLabelText(`Remove ${agent}`));
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.keyDown(input, { key: 'Backspace' });
  expect(input.value).toBe('hello@example.org');
});

it('accepts only direct Atomic IDs when mail delivery is unavailable', () => {
  const { getByLabelText } = renderInput(false);
  const input = getByLabelText('Add people by Atomic ID') as HTMLInputElement;

  fireEvent.change(input, { target: { value: agent } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(getByLabelText(`Remove ${agent}`)).toBeTruthy();
  fireEvent.change(input, { target: { value: 'Mail@example.org' } });
  fireEvent.blur(input);
  expect(input.value).toBe('Mail@example.org');
});

it('leaves focus on the role switch when it is clicked', () => {
  const { getByLabelText, getByRole } = renderInput();
  const input = getByLabelText('Add people by email or Atomic ID');
  const read = getByRole('radio', { name: 'Read' });

  read.focus();
  fireEvent.click(read);

  expect(document.activeElement).toBe(read);
  expect(document.activeElement).not.toBe(input);
});

it('focuses the input when the empty part of the field is clicked', () => {
  const { getByLabelText } = renderInput();
  const input = getByLabelText('Add people by email or Atomic ID');
  const field = input.closest('div')!;

  fireEvent.click(field);

  expect(document.activeElement).toBe(input);
});

it('asks password managers not to fill the invite field', () => {
  const { getByLabelText } = renderInput();
  const input = getByLabelText('Add people by email or Atomic ID');

  expect(input.getAttribute('type')).toBe('text');
  expect(input.getAttribute('autocapitalize')).toBe('none');
  expect(input.getAttribute('autocomplete')).toBe('off');
  expect(input.hasAttribute('data-bwignore')).toBe(true);
  expect(input.hasAttribute('data-1p-ignore')).toBe(true);
  expect(input.getAttribute('data-lpignore')).toBe('true');
});
