import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { ensureLens, type LensStore } from './lens-ensure.js';
import type { Datatype } from './datatypes.js';
import type { JSONValue } from './value.js';
import { canonicalizeScheme } from './subject.js';
import {
  planOntology,
  readConstraintsValue,
  sortedJson,
  type OntologyInput,
  type OntologyPlan,
} from './ontology-input.js';

/**
 * Creates a plugin's classes and properties as ordinary Atomic resources in the
 * drive's ontology, from a spec written in code.
 *
 * Code-first rather than baked into the core ontology: the shape of a plugin
 * run will keep moving while triggers, preview and cron are built, and churn in
 * the core ontology is paid for by every server. These live in the drive that
 * uses them, and can graduate later once the shape settles.
 */

export interface PropertySpec {
  /** Reuse this vocabulary term without editing or copying it. */
  subject?: string;
  /** Stable within the spec; also the resource's shortname. */
  shortname: string;
  name: string;
  description: string;
  datatype: Datatype;
  /**
   * Datatypes an earlier version of this spec gave the property. A Property's
   * datatype is part of its identity and cannot be edited, so a drive that
   * holds one is migrated: a new property of {@link datatype} replaces it in
   * the ontology, and a `rename` lens carries the values stored under the old
   * one. When that cannot be written (no rights, or a store that cannot apply
   * lenses) the legacy property is reused as it is.
   */
  legacyDatatypes?: Datatype[];
  classtype?: string;
}

export interface ClassSpec {
  /** Reuse this class without editing or copying it. */
  subject?: string;
  shortname: string;
  name: string;
  description: string;
  /** Shortnames of properties in the same spec. */
  requires?: string[];
  recommends?: string[];
}

export interface SchemaSpec {
  properties: PropertySpec[];
  classes: ClassSpec[];
}

export interface EnsuredSchema {
  /** Shortname to subject. */
  properties: Record<string, string>;
  classes: Record<string, string>;
}

export interface SchemaResource {
  subject: string;
  get(property: string): unknown;
  set(property: string, value: JSONValue): Promise<void>;
  save(): Promise<unknown>;
  pushListItem?(property: string, value: JSONValue): void;
  getPropVals?(): Record<string, unknown>;
}

export interface SchemaStore {
  /** Authoritative lookup must include saved terms not yet linked to the ontology. */
  findByLocalId(
    drive: string,
    parent: string,
    localId: string,
  ): Promise<SchemaResource | undefined>;
  getResource(subject: string): Promise<SchemaResource>;
  newResource(opts: {
    parent: string;
    isA: string[];
    propVals: Record<string, JSONValue>;
    /** Derive the subject from parent, shortname and datatype. */
    contentAddressedProperty?: boolean;
    contentAddressedLens?: boolean;
  }): Promise<SchemaResource>;
  /**
   * Makes a lens apply in this session. A real `Store` has it; a store without
   * it cannot carry values across a retyped property, so it never migrates one.
   */
  activateLens?(lens: never): Promise<void>;
}

/** Carry source/session revocation down to individual schema writes, including
 * Resource.set's validation await, rather than checking only a whole operation. */
export function guardSchemaStore(
  store: SchemaStore,
  check: () => void,
): SchemaStore {
  const wrap = (resource: SchemaResource): SchemaResource => ({
    get subject() {
      return resource.subject;
    },
    get: resource.get.bind(resource),
    getPropVals: resource.getPropVals?.bind(resource),
    set: async (property, value) => {
      check();
      const guarded = resource as SchemaResource & {
        set(
          property: string,
          value: JSONValue,
          validate: boolean,
          datatype: undefined,
          guard: () => void,
        ): Promise<void>;
      };
      await guarded.set(property, value, true, undefined, check);
      check();
    },
    save: async () => {
      check();
      const result = await resource.save();
      check();

      return result;
    },
    ...(resource.pushListItem
      ? {
          pushListItem: (property: string, value: JSONValue) => {
            check();
            resource.pushListItem!(property, value);
          },
        }
      : {}),
  });

  return {
    getResource: async subject => {
      check();
      const result = await store.getResource(subject);
      check();

      return wrap(result);
    },
    findByLocalId: async (...args) => {
      check();
      const result = await store.findByLocalId(...args);
      check();

      return result ? wrap(result) : undefined;
    },
    newResource: async options => {
      check();
      const result = await store.newResource(options);
      check();

      return wrap(result);
    },
  };
}

/**
 * Makes a spec real in a drive, reusing anything already there.
 *
 * @deprecated Describe the ontology with {@link ensureOntology}, which also
 * creates the ontology and sets class constraints. This is the same engine
 * pointed at the drive's default ontology.
 *
 * Idempotent by shortname: a second call finds what the first created rather
 * than making a parallel set, which matters because a plugin's first run and
 * its hundredth take the same path.
 *
 * Native localIds recover saved terms even when the ontology-link write was
 * interrupted. Concurrent duplicate creates on one server reuse its winner;
 * ambiguous shortnames are errors, never arbitrary bindings.
 */
export async function ensureSchema(
  store: SchemaStore,
  drive: string,
  spec: SchemaSpec,
): Promise<EnsuredSchema> {
  return ensureTerms(store, drive, await findOntology(store, drive), spec);
}

const DRIVE_PROPERTY = 'https://atomicdata.dev/properties/drive';
const sameSubject = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  canonicalizeScheme(a) === canonicalizeScheme(b);

export interface EnsureOntologyOptions {
  /** The drive `parent` lives in. Defaults to the parent's own `drive`, or the parent. */
  drive?: string;
  /** Explicit migration source: this drive's former default ontology. Existing
   * terms keep their identities and parents; the new ontology references them. */
  legacyOntology?: string;
}

export interface EnsuredOntology extends EnsuredSchema {
  /** Subject of the Ontology resource. */
  ontology: string;
}

/**
 * Makes an ontology real under `parent`: the Ontology resource, its
 * content-addressed Properties, and its Classes with `requires`, `recommends`
 * and `constraints`. Returns shortname to subject for classes and properties.
 *
 * Idempotent: the Ontology is found again by its shortname under `parent`, a
 * Property by its `atomic:prop:` subject (the same ontology, shortname and
 * datatype always give the same one), a Class by its shortname in the
 * ontology. A second run with the same input writes nothing.
 *
 * What is brought back in line on a class that already exists: `requires`,
 * `recommends` and, when the input has `constraints`, the constraints. Names
 * and descriptions are left alone, as someone may have edited them. Properties
 * are immutable, so an existing one is reused as it is. The exception is a
 * datatype the spec lists as `legacyDatatypes`: that property is replaced by a
 * new one, with a lens between them (see {@link PropertySpec.legacyDatatypes}).
 *
 * Throws before writing anything when the input is inconsistent (see
 * {@link planOntology}) or an existing shortname is ambiguous.
 */
export async function ensureOntology(
  store: SchemaStore,
  parent: string,
  input: OntologyInput,
  options: EnsureOntologyOptions = {},
): Promise<EnsuredOntology> {
  const plan = planOntology(input);
  const parentResource = await store.getResource(parent);
  const drive =
    options.drive ??
    (typeof parentResource.get(DRIVE_PROPERTY) === 'string'
      ? (parentResource.get(DRIVE_PROPERTY) as string)
      : parent);

  const spec = { properties: plan.properties, classes: plan.classes };
  const legacy = await legacyOntologyTerms(store, drive, spec, options);

  const ontology = await ensureOntologyResource(store, drive, parent, input);
  const terms = await ensureTerms(store, drive, ontology, spec, legacy);

  await ensureConstraints(store, plan, terms);

  return { ontology, ...terms };
}

/** Read an App's ontology (and explicit legacy bindings) without writing it. */
export async function findOntologyTerms(
  store: SchemaStore,
  parent: string,
  input: OntologyInput,
  options: EnsureOntologyOptions = {},
): Promise<Partial<EnsuredOntology>> {
  const plan = planOntology(input);
  const root = await store.getResource(parent);
  const drive =
    options.drive ??
    (typeof root.get(DRIVE_PROPERTY) === 'string'
      ? (root.get(DRIVE_PROPERTY) as string)
      : parent);
  const spec = { properties: plan.properties, classes: plan.classes };
  const legacy = await legacyOntologyTerms(store, drive, spec, options);
  const ontology = await store.findByLocalId(
    drive,
    parent,
    ontologyLocalId(input.shortname),
  );
  if (!ontology) return legacy;
  assertOntologyResource(ontology, parent, input.shortname);
  const own = await readOntologyTerms(store, drive, ontology.subject, spec, {
    references: legacy,
  });

  return {
    ontology: ontology.subject,
    properties: { ...legacy.properties, ...own.properties },
    classes: { ...legacy.classes, ...own.classes },
  };
}

async function legacyOntologyTerms(
  store: SchemaStore,
  drive: string,
  spec: SchemaSpec,
  options: EnsureOntologyOptions,
): Promise<EnsuredSchema> {
  if (!options.legacyOntology) return { properties: {}, classes: {} };
  const root = await store.getResource(drive);
  if (
    !sameSubject(
      root.get(server.properties.defaultOntology),
      options.legacyOntology,
    )
  )
    throw new Error("Legacy ontology is not this drive's default ontology");

  return readOntologyTerms(store, drive, options.legacyOntology, spec);
}

/** Validates listed terms and, by default, recovers interrupted list-link writes. */
async function readOntologyTerms(
  store: SchemaStore,
  drive: string,
  ontologySubject: string,
  spec: SchemaSpec,
  {
    references = { properties: {}, classes: {} },
    recoverUnlinked = true,
  }: { references?: EnsuredSchema; recoverUnlinked?: boolean } = {},
): Promise<EnsuredSchema> {
  const ontology = await store.getResource(ontologySubject);

  const read = async (
    kind: 'property' | 'class',
    specs: Array<PropertySpec | ClassSpec>,
  ) => {
    const list =
      kind === 'property'
        ? core.properties.properties
        : core.properties.classes;
    const found = await byShortname(
      store,
      asList(ontology.get(list)),
      new Set(specs.map(s => s.shortname)),
    );
    const entries = await inParallel(specs, async term => {
      if (term.subject) return [term.shortname, term.subject] as const;
      const orphan = recoverUnlinked
        ? await store.findByLocalId(
            drive,
            ontologySubject,
            localIdFor(list, term.shortname),
          )
        : undefined;
      const linked = found.get(term.shortname);
      if (linked && orphan && !sameSubject(linked, orphan.subject))
        throw new Error(`ambiguous schema shortname: ${term.shortname}`);
      const subject = linked ?? orphan?.subject;
      if (!subject) return undefined;
      const resource = await store.getResource(subject);
      const adopted = sameSubject(
        (kind === 'property' ? references.properties : references.classes)[
          term.shortname
        ],
        subject,
      );
      if (
        (!adopted &&
          !sameSubject(
            resource.get(core.properties.parent),
            ontologySubject,
          )) ||
        !asList(resource.get(core.properties.isA)).includes(
          kind === 'property' ? core.classes.property : core.classes.class,
        )
      )
        throw new Error(`incompatible schema binding: ${subject}`);
      if (
        'datatype' in term &&
        resource.get(core.properties.datatype) !== term.datatype
      )
        throw new Error(
          `incompatible recovered schema datatype: ${term.shortname}`,
        );

      return [term.shortname, subject] as const;
    });

    return Object.fromEntries(
      entries.filter(
        (entry): entry is readonly [string, string] => entry !== undefined,
      ),
    );
  };

  return {
    properties: await read('property', spec.properties),
    classes: await read('class', spec.classes),
  };
}

const ontologyLocalId = (shortname: string): string =>
  `schema:ontology:${shortname}`;

function assertOntologyResource(
  resource: SchemaResource,
  parent: string,
  shortname: string,
): void {
  if (
    !sameSubject(resource.get(core.properties.parent), parent) ||
    !asList(resource.get(core.properties.isA)).includes(
      core.classes.ontology,
    ) ||
    resource.get(core.properties.localId) !== ontologyLocalId(shortname)
  )
    throw new Error('Incompatible App ontology binding');
}

async function ensureOntologyResource(
  store: SchemaStore,
  drive: string,
  parent: string,
  input: OntologyInput,
): Promise<string> {
  const localId = ontologyLocalId(input.shortname);
  const existing = await store.findByLocalId(drive, parent, localId);

  if (existing) {
    assertOntologyResource(existing, parent, input.shortname);

    return existing.subject;
  }

  const name = input.name ?? input.shortname;
  const created = await store.newResource({
    parent,
    isA: [core.classes.ontology],
    propVals: {
      [core.properties.shortname]: input.shortname,
      [core.properties.name]: name,
      [core.properties.description]: input.description ?? name,
      [core.properties.localId]: localId,
    },
  });

  try {
    await created.save();
  } catch (error) {
    const winner = await store.findByLocalId(drive, parent, localId);

    if (!winner) throw error;

    assertOntologyResource(winner, parent, input.shortname);

    return winner.subject;
  }

  return created.subject;
}

/**
 * Writes `constraints` after the classes exist, as a `class` keyword needs the
 * subject of another class. Skipped when the stored map already says the same.
 */
async function ensureConstraints(
  store: SchemaStore,
  plan: OntologyPlan,
  terms: EnsuredSchema,
): Promise<void> {
  for (const [classShortname, own] of Object.entries(plan.constraints)) {
    if (own === undefined) continue;

    const desired: Record<string, JSONValue> = {};

    for (const [property, keywords] of Object.entries(own)) {
      const subject = canonicalizeScheme(terms.properties[property]);
      const resolved: Record<string, JSONValue> = { ...keywords };
      const target = keywords.class;

      if (typeof target === 'string' && !target.includes(':')) {
        resolved.class = canonicalizeScheme(terms.classes[target]);
      }

      desired[subject] = resolved;
    }

    const klass = await store.getResource(terms.classes[classShortname]);
    const current = readConstraintsValue(
      klass.get(core.properties.constraints),
    );
    const same =
      current === undefined
        ? Object.keys(desired).length === 0
        : sortedJson(current) === sortedJson(desired);

    if (same) continue;

    await klass.set(core.properties.constraints, desired);
    await klass.save();
  }
}

/** Creates or finds the properties and classes of a spec in an ontology. */
async function ensureTerms(
  store: SchemaStore,
  drive: string,
  ontologySubject: string,
  spec: SchemaSpec,
  legacy: EnsuredSchema = { properties: {}, classes: {} },
): Promise<EnsuredSchema> {
  const ontology = await store.getResource(ontologySubject);

  const properties = await ensureAll(
    store,
    ontology,
    drive,
    core.properties.properties,
    spec.properties,
    property => ({
      isA: [core.classes.property],
      propVals: {
        [core.properties.shortname]: property.shortname,
        [core.properties.name]: property.name,
        [core.properties.description]: property.description,
        [core.properties.datatype]: property.datatype,
        ...(property.classtype
          ? { [core.properties.classtype]: property.classtype }
          : {}),
      },
    }),
    legacy.properties,
  );

  const classes = await ensureAll(
    store,
    ontology,
    drive,
    core.properties.classes,
    spec.classes,
    klass => ({
      isA: [core.classes.class],
      propVals: {
        [core.properties.shortname]: klass.shortname,
        [core.properties.name]: klass.name,
        [core.properties.description]: klass.description,
        [core.properties.requires]: (klass.requires ?? []).map(
          name => properties[name],
        ),
        [core.properties.recommends]: (klass.recommends ?? []).map(
          name => properties[name],
        ),
      },
    }),
    legacy.classes,
  );

  return { properties, classes };
}

/**
 * Looks a spec up without creating anything.
 *
 * Menus and other read paths need to know whether a drive has plugin classes;
 * they must not bring them into existence as a side effect of being rendered.
 * Returns only what is actually there.
 */
export async function findSchema(
  store: SchemaStore,
  drive: string,
  spec: SchemaSpec,
  options: {
    recoverUnlinked?: boolean;
    /** Check the type, parent and datatype of listed terms. */
    validateLinked?: boolean;
  } = {},
): Promise<Partial<EnsuredSchema>> {
  const driveResource = await store.getResource(drive);
  const ontologySubject = driveResource.get(server.properties.defaultOntology);

  if (typeof ontologySubject !== 'string' || ontologySubject.length === 0) {
    return {};
  }

  if (options.recoverUnlinked || options.validateLinked)
    return readOntologyTerms(store, drive, ontologySubject, spec, {
      recoverUnlinked: options.recoverUnlinked ?? false,
    });

  const ontology = await store.getResource(ontologySubject);

  const [properties, classes] = await Promise.all([
    pick(
      store,
      asList(ontology.get(core.properties.properties)),
      spec.properties,
    ),
    pick(store, asList(ontology.get(core.properties.classes)), spec.classes),
  ]);

  return { properties, classes };
}

async function pick(
  store: SchemaStore,
  subjects: string[],
  specs: Array<{ shortname: string; subject?: string }>,
): Promise<Record<string, string>> {
  const found = await byShortname(
    store,
    subjects,
    new Set(specs.map(spec => spec.shortname)),
  );

  return Object.fromEntries(
    specs
      .map(
        spec =>
          [spec.shortname, spec.subject ?? found.get(spec.shortname)] as const,
      )
      .filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/**
 * Brings an existing class or property back in line with the spec.
 *
 * Without this a drive keeps whatever shape the schema had the day it was
 * first used, and a fix to the spec never reaches anyone who already ran the
 * old one — which is the worst case, because their data is the data that
 * already exists.
 *
 * Only `requires` and `recommends` are reconciled. Names and descriptions are
 * left alone: someone may have edited them, and overwriting a person's words
 * on every boot is not a migration.
 */
async function reconcile(
  store: SchemaStore,
  subject: string,
  desired: Record<string, JSONValue>,
): Promise<void> {
  const resource = await store.getResource(subject);
  let changed = false;

  for (const property of [
    core.properties.requires,
    core.properties.recommends,
  ]) {
    const wanted = desired[property];

    if (!Array.isArray(wanted)) continue;

    const current = resource.get(property);
    const same =
      Array.isArray(current) &&
      current.length === wanted.length &&
      wanted.every(value => current.includes(value));

    if (same) continue;

    await resource.set(property, wanted);
    changed = true;
  }

  if (changed) await resource.save();
}

/** The native identity a schema term is saved under, so an interrupted
 * ontology-link write can still be recovered by its own id. */
function localIdFor(listProperty: string, shortname: string): string {
  return `schema:${listProperty === core.properties.properties ? 'property' : 'class'}:${shortname}`;
}

async function ensureAll<T extends { shortname: string; subject?: string }>(
  store: SchemaStore,
  ontology: SchemaResource,
  drive: string,
  listProperty: string,
  specs: T[],
  build: (spec: T) => { isA: string[]; propVals: Record<string, JSONValue> },
  legacy: Record<string, string> = {},
): Promise<Record<string, string>> {
  const existing = asList(ontology.get(listProperty));
  const found = await byShortname(
    store,
    existing,
    new Set(specs.map(spec => spec.shortname)),
  );
  for (const [key, subject] of Object.entries(legacy))
    if (!found.has(key)) found.set(key, subject);

  // Every term is checked before any is written. A shared or recovered term
  // bound to the wrong class or datatype refuses the whole schema, and it must
  // do so before its siblings exist: a refusal that lands after half the terms
  // were created leaves orphans in the drive's ontology that no list points
  // at. The checks are independent reads, so they run together.
  const bindings = await inParallel(specs, spec =>
    bindOne(store, ontology, drive, listProperty, spec, found, build),
  );

  // Then the writes. Each new term is a save of its own and on a drive with no
  // schema every term needs one; in series that was most of the wait between
  // asking for a plugin and seeing its page. They write different resources
  // and none reads another's subject, so the order they land in does not
  // matter.
  const resolved = await inParallel(bindings, binding =>
    writeOne(store, ontology, drive, binding),
  );

  const result: Record<string, string> = {};
  const added: string[] = [];

  // Migrated properties replace their legacy ones in the list; what failed to
  // swap stays what the drive used before.
  const migrated = new Map<string, string>();

  for (const [index, binding] of bindings.entries()) {
    if (binding.kind === 'migrate' && resolved[index] !== binding.subject)
      migrated.set(binding.subject, resolved[index]);
  }

  const swapped = await swapMigrated(ontology, listProperty, migrated);

  for (const [index, binding] of bindings.entries()) {
    if (binding.kind === 'migrate' && !swapped.has(binding.subject))
      resolved[index] = binding.subject;
  }

  // Assembled in spec order, so what lands in the ontology does not depend on
  // which create happened to finish first.
  for (const [index, spec] of specs.entries()) {
    const subject = resolved[index];
    result[spec.shortname] = subject;

    if (!existing.includes(subject) && !added.includes(subject))
      added.push(subject);
  }

  if (added.length > 0) {
    const current = asList(ontology.get(listProperty));
    const missing = [...new Set(added)].filter(
      subject => !current.includes(subject),
    );

    if (ontology.pushListItem) {
      for (const subject of missing)
        ontology.pushListItem(listProperty, subject);
    } else {
      await ontology.set(listProperty, [...current, ...missing]);
    }

    await ontology.save();
  }

  return result;
}

/** What {@link bindOne} decided for a spec, before anything is written. */
type Binding =
  /** A shared term, used as is. */
  | { kind: 'shared'; subject: string }
  /** An existing term of this schema's, brought in line with the spec. */
  | { kind: 'recovered'; subject: string; propVals: Record<string, JSONValue> }
  /**
   * An existing property whose datatype an earlier spec chose and has since
   * been replaced. A datatype is part of a property's identity, so it is not
   * edited: a new property takes its place and a lens carries the values.
   */
  | {
      kind: 'migrate';
      /** The legacy property, still what the drive uses if migrating fails. */
      subject: string;
      localId: string;
      isA: string[];
      propVals: Record<string, JSONValue>;
    }
  /** A term that does not exist yet. */
  | {
      kind: 'create';
      /** A Property: created under its content-addressed ID. */
      contentAddressed: boolean;
      localId: string;
      isA: string[];
      propVals: Record<string, JSONValue>;
    };

/**
 * Decides how one spec is bound — shared term, recovered term, or a new one —
 * and checks the binding is compatible. Reads only: a refusal here leaves the
 * drive as it was.
 */
async function bindOne<T extends { shortname: string; subject?: string }>(
  store: SchemaStore,
  ontology: SchemaResource,
  drive: string,
  listProperty: string,
  spec: T,
  /** Resolved once for the whole spec by {@link ensureAll}. */
  found: Map<string, string>,
  build: (spec: T) => { isA: string[]; propVals: Record<string, JSONValue> },
): Promise<Binding> {
  const desired = build(spec);
  const datatype = desired.propVals[core.properties.datatype];

  if (spec.subject) {
    const shared = await store.getResource(spec.subject);
    const classes = asList(shared.get(core.properties.isA));

    if (!desired.isA.every(klass => classes.includes(klass))) {
      throw new Error(`incompatible schema binding: ${spec.subject}`);
    }

    if (datatype && shared.get(core.properties.datatype) !== datatype) {
      throw new Error(`incompatible property datatype: ${spec.subject}`);
    }

    return { kind: 'shared', subject: spec.subject };
  }

  const localId = localIdFor(listProperty, spec.shortname);
  const orphan = found.has(spec.shortname)
    ? undefined
    : await store.findByLocalId(drive, ontology.subject, localId);
  const hit = found.get(spec.shortname) ?? orphan?.subject;

  if (hit) {
    const resource = await store.getResource(hit);

    const stored = resource.get(core.properties.datatype);
    const legacy = (spec as Partial<PropertySpec>).legacyDatatypes;

    if (datatype && stored !== datatype) {
      if (!(typeof stored === 'string' && legacy?.includes(stored as Datatype)))
        throw new Error(
          `incompatible recovered schema datatype: ${spec.shortname}`,
        );

      // Only a store that can apply a lens can carry the old values across.
      if (store.activateLens) {
        return {
          kind: 'migrate',
          subject: hit,
          // Distinct from the legacy term's, so recovering by localId never
          // finds two.
          localId: `${localId}:${String(datatype).split('/').pop()}`,
          ...desired,
        };
      }
    }

    return { kind: 'recovered', subject: hit, propVals: desired.propVals };
  }

  return {
    kind: 'create',
    // New properties get content-addressed IDs; lookup above still finds the
    // legacy ones by shortname / localId.
    contentAddressed: listProperty === core.properties.properties,
    localId,
    ...desired,
  };
}

/** Carries out a {@link Binding}, returning the term's subject. */
async function writeOne(
  store: SchemaStore,
  ontology: SchemaResource,
  drive: string,
  binding: Binding,
): Promise<string> {
  if (binding.kind === 'shared') return binding.subject;

  if (binding.kind === 'migrate') return migrateOne(store, ontology, binding);

  if (binding.kind === 'recovered') {
    await reconcile(store, binding.subject, binding.propVals);

    return binding.subject;
  }

  const { localId, isA, propVals, contentAddressed } = binding;
  const created = await store.newResource({
    parent: ontology.subject,
    isA,
    propVals: { ...propVals, [core.properties.localId]: localId },
    ...(contentAddressed ? { contentAddressedProperty: true } : {}),
  });

  try {
    await created.save();
  } catch (error) {
    const recovered = await store.findByLocalId(
      drive,
      ontology.subject,
      localId,
    );

    if (!recovered) throw error;

    return recovered.subject;
  }

  return created.subject;
}

/**
 * Replaces a legacy-typed property with a new one and a lens between them.
 *
 * Returns the new property's subject, or the legacy one when anything fails
 * (most likely the agent may not write to the ontology): the drive then keeps
 * working as it did, and the next run tries again. The new property is
 * content-addressed, so a retry after a partial run finds it rather than
 * making a second.
 *
 * A lens rather than copying values: it covers every plugin resource at once,
 * including ones on devices that have not synced yet and old clients that still
 * write the legacy property, and it changes no signed document. A lens never
 * rewrites data, so a plugin written under the old property still reads under
 * the new one, and the reverse. See `docs/src/schema/lenses.md`.
 */
async function migrateOne(
  store: SchemaStore,
  ontology: SchemaResource,
  binding: Extract<Binding, { kind: 'migrate' }>,
): Promise<string> {
  try {
    const created = await store.newResource({
      parent: ontology.subject,
      isA: binding.isA,
      propVals: {
        ...binding.propVals,
        [core.properties.localId]: binding.localId,
      },
      contentAddressedProperty: true,
    });

    await created.save();
    await ensureLens(store as unknown as LensStore, {
      from: binding.subject,
      to: created.subject,
      transform: { op: 'rename' },
    });

    return created.subject;
  } catch {
    return binding.subject;
  }
}

/**
 * Puts migrated properties in the ontology's list in place of the legacy ones,
 * so the drive has one property per shortname. Returns the subjects that were
 * kept after all: a failed write leaves the legacy list as it was.
 */
async function swapMigrated(
  ontology: SchemaResource,
  listProperty: string,
  swaps: Map<string, string>,
): Promise<Map<string, string>> {
  if (swaps.size === 0) return swaps;

  const before = asList(ontology.get(listProperty));
  const after = [
    ...new Set(before.map(subject => swaps.get(subject) ?? subject)),
  ];

  try {
    await ontology.set(listProperty, after);
    await ontology.save();

    return swaps;
  } catch {
    await ontology.set(listProperty, before).catch(() => undefined);

    return new Map();
  }
}

/**
 * Maps with at most `limit` in flight, preserving input order.
 *
 * A schema is a handful of terms, but a drive's own ontology can hold far more
 * than a browser should have in flight at once — and a plugin plan can touch
 * thousands of rows. If `work` rejects, the returned promise rejects with it;
 * work already started is not cancelled.
 */
export async function inParallel<In, Out>(
  items: In[],
  work: (item: In) => Promise<Out>,
  limit = 8,
): Promise<Out[]> {
  const results = new Array<Out>(items.length);
  let next = 0;

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    },
  );

  await Promise.all(workers);

  return results;
}

/**
 * Resolves shortnames to subjects among an ontology's existing properties or
 * classes.
 *
 * `interesting` scopes ambiguity checking to the shortnames the caller
 * actually asked about. A drive's ontology accumulates entries from every
 * table and plugin that ever ran on it, so two unrelated columns landing on
 * the same shortname (two different "Status" select columns, say) is real but
 * none of this call's business — it must not fail a lookup for a shortname it
 * was never asked about.
 */
async function byShortname(
  store: SchemaStore,
  subjects: string[],
  interesting: Set<string>,
): Promise<Map<string, string>> {
  const entries = await Promise.all(
    subjects.map(async subject => {
      const resource = await store.getResource(subject);
      const shortname = resource.get(core.properties.shortname);

      return [typeof shortname === 'string' ? shortname : '', subject] as const;
    }),
  );

  const result = new Map<string, string>();

  for (const [shortname, subject] of entries) {
    if (!shortname || !interesting.has(shortname)) continue;
    if (result.has(shortname) && !sameSubject(result.get(shortname), subject))
      throw new Error(`ambiguous schema shortname: ${shortname}`);
    if (!result.has(shortname)) result.set(shortname, subject);
  }

  return result;
}

async function findOntology(
  store: SchemaStore,
  drive: string,
): Promise<string> {
  const resource = await store.getResource(drive);
  const ontology = resource.get(server.properties.defaultOntology);

  if (typeof ontology !== 'string' || ontology.length === 0) {
    throw new Error(
      `drive ${drive} has no default ontology, so there is nowhere to put plugin classes`,
    );
  }

  return ontology;
}

function asList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];
}
