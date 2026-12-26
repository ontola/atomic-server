import { Link as TiptapLink } from '@tiptap/extension-link';
import { registerCustomProtocol, reset } from 'linkifyjs';
import { isAtomicIdentifier } from '@tomic/react';

// Linkify's parser is shared by every editor. Configure it once when this
// module loads, before parsing links, rather than registering on each editor
// mount and resetting it when any one editor closes. Reset also makes HMR safe.
reset();
registerCustomProtocol('tel', true);

export const Link = TiptapLink.extend({
  onCreate() {},
  onDestroy() {},
}).configure({
  protocols: [{ scheme: 'tel', optionalSlashes: true }],
  // A link to another resource names it by its subject (`atomic:…`,
  // `did:ad:…`). TipTap only allows the schemes it knows, so it refused
  // those links, and dropped the target of one it read from a page.
  isAllowedUri: (url, { defaultValidate }) =>
    defaultValidate(url) || isAtomicIdentifier(url),
});
