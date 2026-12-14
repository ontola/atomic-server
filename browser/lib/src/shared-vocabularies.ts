/**
 * Experimental shared vocabularies v1 for table templates. Embedded in
 * AtomicServer defaults (`lib/defaults/vocabularies.json`), like the task
 * vocabulary in `task-schema.ts`.
 *
 * A property's identity is a hash of its namespace, shortname and datatype, so
 * a template that creates its properties in each drive's own ontology gives
 * every drive different property IDs. These properties live in a fixed, shared
 * namespace instead: the same subject on every drive and every server. A table
 * template binds its columns to them (`propertySubject`), while the table's row
 * class stays in the drive's own ontology and points at them. Constraints such
 * as select options live on that class, so the shared definitions never change
 * per table.
 */
const work = 'https://atomicdata.dev/work/v1/';
const contact = 'https://atomicdata.dev/contact/v1/';
const pipeline = 'https://atomicdata.dev/pipeline/v1/';
const money = 'https://atomicdata.dev/money/v1/';
const preferences = 'https://atomicdata.dev/preferences/v1/';
const website = 'https://atomicdata.dev/website/v1/';

export const workSchema = {
  properties: {
    start: `${work}start`,
    end: `${work}end`,
    project: `${work}project`,
    person: `${work}person`,
    billable: `${work}billable`,
    sourceId: `${work}source-id`,
  },
} as const;

export const contactSchema = {
  properties: {
    email: `${contact}email`,
    company: `${contact}company`,
  },
} as const;

export const pipelineSchema = {
  properties: {
    stage: `${pipeline}stage`,
  },
} as const;

export const moneySchema = {
  properties: {
    amount: `${money}amount`,
  },
} as const;

/** A person's own settings, written on their private drive. */
export const preferencesSchema = {
  properties: {
    showApiPlugins: `${preferences}show-api-plugins`,
    showExperimentalPlugins: `${preferences}show-experimental-plugins`,
    /** Is the Getting started panel unfolded. */
    onboardingPanelOpen: `${preferences}onboarding-panel-open`,
    /** The drive the app made at first start. */
    welcomeDrive: `${preferences}welcome-drive`,
    /** The Get the desktop app step was clicked. */
    desktopDownloadOpened: `${preferences}desktop-download-opened`,
  },
} as const;

/**
 * Websites authored in Atomic Assistant and their frozen exports. Websites
 * created before this vocabulary used per-drive terms; see `websiteModel.ts`.
 */
export const websiteSchema = {
  properties: {
    design: `${website}website-design`,
    release: `${website}website-release`,
    artifact: `${website}website-artifact`,
  },
  classes: {
    project: `${website}website-project`,
    export: `${website}website-export`,
  },
} as const;

/** Shared integration metadata; legacy drive-local bindings remain readable. */
export const syncablesSchema = {
  properties: {
    'builtin-app': 'https://atomicdata.dev/syncables/v1/properties/builtin-app',
    'syncable-legacy-accounts':
      'https://atomicdata.dev/syncables/v1/properties/syncable-legacy-accounts',
    'syncable-api-document':
      'https://atomicdata.dev/syncables/v1/properties/syncable-api-document',
    'syncable-api-selection':
      'https://atomicdata.dev/syncables/v1/properties/syncable-api-selection',
    'syncable-platform-setup':
      'https://atomicdata.dev/syncables/v1/properties/syncable-platform-setup',
    'syncable-principal-app-index':
      'https://atomicdata.dev/syncables/v1/properties/syncable-principal-app-index',
    'syncable-principal-app-key':
      'https://atomicdata.dev/syncables/v1/properties/syncable-principal-app-key',
    'syncable-principal-app-ready':
      'https://atomicdata.dev/syncables/v1/properties/syncable-principal-app-ready',
    'syncable-principal-app-target':
      'https://atomicdata.dev/syncables/v1/properties/syncable-principal-app-target',
    'syncable-platform-index':
      'https://atomicdata.dev/syncables/v1/properties/syncable-platform-index',
    'syncable-platform-id':
      'https://atomicdata.dev/syncables/v1/properties/syncable-platform-id',
    'syncable-proxy-origin':
      'https://atomicdata.dev/syncables/v1/properties/syncable-proxy-origin',
    'syncable-reference-diagnostics':
      'https://atomicdata.dev/syncables/v1/properties/syncable-reference-diagnostics',
    'syncable-reference-evidence':
      'https://atomicdata.dev/syncables/v1/properties/syncable-reference-evidence',
    'syncable-entity-table':
      'https://atomicdata.dev/syncables/v1/properties/syncable-entity-table',
    'syncable-rule-memberships':
      'https://atomicdata.dev/syncables/v1/properties/syncable-rule-memberships',
    'syncable-navigation-intents':
      'https://atomicdata.dev/syncables/v1/properties/syncable-navigation-intents',
    'syncable-observation':
      'https://atomicdata.dev/syncables/v1/properties/syncable-observation',
    'syncable-sync-run':
      'https://atomicdata.dev/syncables/v1/properties/syncable-sync-run',
    'syncable-collection-view':
      'https://atomicdata.dev/syncables/v1/properties/syncable-collection-view',
    'syncable-open-target':
      'https://atomicdata.dev/syncables/v1/properties/syncable-open-target',
    'syncable-mirror-status':
      'https://atomicdata.dev/syncables/v1/properties/syncable-mirror-status',
    'syncable-source-config':
      'https://atomicdata.dev/syncables/v1/properties/syncable-source-config',
    'syncable-resource-index':
      'https://atomicdata.dev/syncables/v1/properties/syncable-resource-index',
    'syncable-source-key':
      'https://atomicdata.dev/syncables/v1/properties/syncable-source-key',
    'syncable-node-kind':
      'https://atomicdata.dev/syncables/v1/properties/syncable-node-kind',
  },
  classes: {
    'syncable-principal-app-registration':
      'https://atomicdata.dev/syncables/v1/classes/syncable-principal-app-registration',
    'syncable-account':
      'https://atomicdata.dev/syncables/v1/classes/syncable-account',
    'syncable-reference':
      'https://atomicdata.dev/syncables/v1/classes/syncable-reference',
    'syncable-observation':
      'https://atomicdata.dev/syncables/v1/classes/syncable-observation',
    'syncable-sync-run':
      'https://atomicdata.dev/syncables/v1/classes/syncable-sync-run',
    'syncable-principal':
      'https://atomicdata.dev/syncables/v1/classes/syncable-principal',
    'syncable-record':
      'https://atomicdata.dev/syncables/v1/classes/syncable-record',
  },
} as const;

/** Ontology subjects of the shared vocabularies. */
export const sharedVocabularyOntologies = [
  'https://atomicdata.dev/work/v1',
  'https://atomicdata.dev/contact/v1',
  'https://atomicdata.dev/pipeline/v1',
  'https://atomicdata.dev/money/v1',
  'https://atomicdata.dev/preferences/v1',
  'https://atomicdata.dev/website/v1',
  'https://atomicdata.dev/syncables/v1',
] as const;

/** Every property of the shared vocabularies. */
export const sharedVocabularyProperties: readonly string[] = [
  ...Object.values(workSchema.properties),
  ...Object.values(contactSchema.properties),
  ...Object.values(pipelineSchema.properties),
  ...Object.values(moneySchema.properties),
  ...Object.values(preferencesSchema.properties),
  ...Object.values(websiteSchema.properties),
  ...Object.values(syncablesSchema.properties),
];

/** Every class of the shared vocabularies. */
export const sharedVocabularyClasses: readonly string[] = [
  ...Object.values(websiteSchema.classes),
  ...Object.values(syncablesSchema.classes),
];
