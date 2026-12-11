// @wc-ignore-file
import { Datatype, type PropertySpec } from '@tomic/lib';

export const collectionViewProperty = {
  shortname: 'syncable-collection-view',
  name: 'Syncable collection view',
  description: 'Declarative columns and navigation for saved collection rows.',
  datatype: Datatype.JSON,
} satisfies PropertySpec;

export const sourceConfigProperty = {
  shortname: 'syncable-source-config',
  name: 'Syncable source configuration',
  description: 'Non-secret source bindings and selected collection parameters.',
  datatype: Datatype.JSON,
} satisfies PropertySpec;
