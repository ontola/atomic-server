import {
  core,
  dataBrowser,
  isAtomicIdentifier,
  type Resource,
  type Store,
} from '@tomic/react';
import { randomItem } from '../../helpers/randomItem.js';
import { shortnameOf } from '../../helpers/stringToSlug.js';
import { tagColours } from './tagColours.js';

/** A new Tag with a random colour from the palette. Does not save it. */
export async function createTag(
  store: Store,
  parent: string,
  name: string,
  emoji?: string,
): Promise<Resource> {
  // When the parent is a DID, subjects are derived from the genesis commit
  // signature and must not have a path appended. Only pre-compute a path-based
  // subject for HTTP parents.
  const subject = isAtomicIdentifier(parent)
    ? undefined
    : await store.buildUniqueSubjectFromParts(
        ['tag', shortnameOf(name)],
        parent,
      );

  const tag = await store.newResource({
    subject,
    parent,
    isA: dataBrowser.classes.tag,
    propVals: {
      // `shortname` is the slug the Tag class requires; `name` keeps the
      // text as typed, since labels like "Strongly agree — daily" do not
      // survive slugification. `useTitle` prefers `name`, so tags render
      // as written.
      [core.properties.shortname]: shortnameOf(name),
      [core.properties.name]: name,
      [dataBrowser.properties.color]: randomItem(tagColours),
    },
  });

  if (emoji) {
    await tag.set(dataBrowser.properties.emoji, emoji);
  }

  return tag;
}
