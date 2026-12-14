import {
  core,
  getEffectiveConstraint,
  type Property,
  type Resource,
  type Store,
} from '@tomic/react';
import { withConstraint } from '@tomic/resource-ui/helpers/withConstraint';

/** All class columns in schema order, before view-specific ordering and hiding. */
export async function loadTableColumns(store: Store, tableClass: Resource) {
  const subjects = [
    core.properties.requires,
    core.properties.recommends,
  ].flatMap(key => {
    const fields = tableClass.get(key);

    return Array.isArray(fields)
      ? fields.filter(field => typeof field === 'string')
      : [];
  });

  // A property may be unavailable or missing required metadata. Keep the
  // other columns usable, and let the table report the missing ones.
  const results = await Promise.allSettled(
    subjects.map(subject => store.getProperty(subject)),
  );
  const properties: Property[] = [];
  const failed: string[] = [];

  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      failed.push(`${subjects[index]}: ${result.reason}`);

      return;
    }

    const property = result.value;
    properties.push(
      withConstraint(
        property,
        getEffectiveConstraint(store, [tableClass.subject], property.subject),
      ),
    );
  });

  return { properties, failed };
}
