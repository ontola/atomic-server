// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { core } from '@tomic/react';
import { PermissionRow } from './PermissionRow';

const { read, write } = core.properties;
const PLUGIN = 'did:ad:agent:plugin';
const OTHER = 'did:ad:agent:other';
const lists: Record<string, string[]> = {};
const resource = {
  subject: 'did:ad:page',
  getSubjects: (right: string) => lists[right] ?? [],
  set: async (right: string, agents: string[]) => {
    lists[right] = agents;
  },
  // What the server has and this device did not.
  loadRights: async () => {
    lists[read] = [PLUGIN, OTHER];
    lists[write] = [OTHER, PLUGIN];
  },
  save: vi.fn(),
};

vi.mock('@tomic/react', async original => ({
  ...(await original<object>()),
  useMemberFromCollection: () => resource,
  // As drawn before the server answered.
  useArray: (_: unknown, right: string) => [right === read ? [PLUGIN] : []],
}));
vi.mock('@tomic/resource-ui/views/ResourceInline/index', () => ({
  ResourceInline: () => null,
}));

it('takes a plugin off the lists of the server, and nobody else', async () => {
  render(
    <table>
      <tbody>
        <PermissionRow
          collection={{} as never}
          index={0}
          pluginAgent={PLUGIN}
          onReadUpdate={vi.fn()}
        />
      </tbody>
    </table>,
  );

  fireEvent.click(screen.getAllByRole('checkbox')[0]);

  await waitFor(() => expect(resource.save).toHaveBeenCalledOnce());
  expect(lists).toEqual({ [read]: [OTHER], [write]: [OTHER] });
});
