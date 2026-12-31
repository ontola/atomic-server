import { describe, expect, it } from 'vitest';
import {
  ai,
  contacts,
  core,
  dataBrowser,
  DEFAULT_ONTOLOGY_DESCRIPTION,
  notifications,
  server,
  taskSchema,
  type Resource,
} from '@tomic/lib';
import {
  isDuplicateStandardLocation,
  isHiddenFromChildLists,
  isInviteContact,
  isItemTask,
  releasePackageFiles,
} from './hiddenFromChildLists';

const agent = 'did:ad:agent:abc';

describe('isHiddenFromChildLists', () => {
  it('hides AI chats, not meetings', () => {
    expect(isHiddenFromChildLists([ai.classes.aiChat])).toBe(true);
    expect(isHiddenFromChildLists([dataBrowser.classes.meeting])).toBe(false);
  });

  it('hides app records (ExternalApp)', () => {
    expect(isHiddenFromChildLists([server.classes.externalApp])).toBe(true);
  });

  it('hides installed apps, which the Apps panel lists', () => {
    expect(isHiddenFromChildLists([server.classes.installation])).toBe(true);
  });

  it('hides the Release an installed app runs', () => {
    expect(isHiddenFromChildLists([server.classes.release])).toBe(true);
  });

  it('hides a private note on an agent', () => {
    expect(isHiddenFromChildLists([dataBrowser.classes.plainText], agent)).toBe(
      true,
    );
  });

  it('hides the profile picture of an agent, in both spellings', () => {
    const file = [server.classes.file];
    expect(isHiddenFromChildLists(file, agent)).toBe(true);
    expect(isHiddenFromChildLists(file, 'atomic:agent:abc')).toBe(true);
    expect(isHiddenFromChildLists(file)).toBe(false);
    expect(isHiddenFromChildLists(file, 'did:ad:abc')).toBe(false);
  });

  it('keeps a document that merely has an about value', () => {
    expect(
      isHiddenFromChildLists([dataBrowser.classes.plainText], 'did:ad:abc'),
    ).toBe(false);
    expect(
      isHiddenFromChildLists([dataBrowser.classes.documentV2], agent),
    ).toBe(false);
  });
});

const res = (cls: string, props: Record<string, unknown> = {}) =>
  ({
    hasClasses: (c: string) => c === cls,
    get: (p: string) => props[p],
  }) as unknown as Resource;

describe('isInviteContact', () => {
  const invited = { [contacts.properties.invitedTo]: 'did:ad:abc' };

  it('is a Contact with invitedTo, not one made by hand', () => {
    const { contact } = contacts.classes;
    expect(isInviteContact(res(contact, invited))).toBe(true);
    expect(isInviteContact(res(contact))).toBe(false);
    expect(isInviteContact(res(dataBrowser.classes.folder, invited))).toBe(
      false,
    );
  });
});

describe('isItemTask', () => {
  const task = (classes: string[], ...props: string[]) =>
    ({
      getClasses: () => classes,
      get: (p: string) => (props.includes(p) ? 'x' : undefined),
    }) as unknown as Resource;
  const { about } = dataBrowser.properties;
  const { assignees } = taskSchema.properties;

  it('is only the bare assignment of a checklist item or comment', () => {
    expect(isItemTask(task([], about, assignees))).toBe(true);
    expect(isItemTask(task([], about))).toBe(false);
    expect(
      isItemTask(task([dataBrowser.classes.documentV2], about, assignees)),
    ).toBe(false);
  });
});

describe('isDuplicateStandardLocation', () => {
  it('hides an Inbox copy', () => {
    expect(isDuplicateStandardLocation(res(notifications.classes.inbox))).toBe(
      true,
    );
  });

  it('hides an empty default ontology copy only', () => {
    const base = {
      [core.properties.description]: DEFAULT_ONTOLOGY_DESCRIPTION,
    };

    expect(
      isDuplicateStandardLocation(
        res(core.classes.ontology, { ...base, [core.properties.classes]: [] }),
      ),
    ).toBe(true);
    // Holds a class: a person's work.
    expect(
      isDuplicateStandardLocation(
        res(core.classes.ontology, {
          ...base,
          [core.properties.classes]: ['c'],
        }),
      ),
    ).toBe(false);
    // User-made ontology.
    expect(
      isDuplicateStandardLocation(
        res(core.classes.ontology, {
          [core.properties.description]: 'Mine',
        }),
      ),
    ).toBe(false);
  });

  it('keeps folders named like system folders', () => {
    expect(
      isDuplicateStandardLocation(
        res(dataBrowser.classes.folder, { [core.properties.name]: 'Trash' }),
      ),
    ).toBe(false);
  });
});

describe('isDuplicateStandardLocation, standard-named folders', () => {
  const folder = (name: string) =>
    ({
      hasClasses: (c: string) => c === dataBrowser.classes.folder,
      get: (p: string) => (p === core.properties.name ? name : undefined),
    }) as unknown as Resource;

  it('hides an empty duplicate Trash, AI Chats and Comments', () => {
    for (const name of ['Trash', 'AI Chats', 'Comments']) {
      expect(isDuplicateStandardLocation(folder(name), 0)).toBe(true);
    }
  });

  it('keeps a duplicate Trash that holds items', () => {
    expect(isDuplicateStandardLocation(folder('Trash'), 3)).toBe(false);
  });

  it('keeps a Trash whose count is unknown (loading)', () => {
    expect(isDuplicateStandardLocation(folder('Trash'))).toBe(false);
  });

  it('hides an empty copy of the Contacts table, not a table of your own', () => {
    const table = (name: string) =>
      res(dataBrowser.classes.table, {
        [core.properties.name]: name,
        [core.properties.classtype]: contacts.classes.contact,
      });

    expect(isDuplicateStandardLocation(table('Contacts'), 0)).toBe(true);
    expect(isDuplicateStandardLocation(table('Contacts'), 1)).toBe(false);
    expect(isDuplicateStandardLocation(table('Leads'), 0)).toBe(false);
  });

  it('keeps an empty folder with another name', () => {
    expect(isDuplicateStandardLocation(folder('Notes'), 0)).toBe(false);
  });
});

describe('releasePackageFiles', () => {
  const resource = (classes: string[], props: Record<string, unknown>) =>
    ({
      getClasses: () => classes,
      get: (prop: string) => props[prop],
    }) as unknown as Resource;

  it('collects the package File of each Release, by canonical subject', () => {
    const files = releasePackageFiles([
      resource([server.classes.release], {
        [server.properties.package]: 'did:ad:abc',
      }),
      resource([dataBrowser.classes.folder], {
        [server.properties.package]:
          'http://localhost:9883/files/not-a-release',
      }),
    ]);

    expect([...files]).toEqual(['atomic:abc']);
  });
});
