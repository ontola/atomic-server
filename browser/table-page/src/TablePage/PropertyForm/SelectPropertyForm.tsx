import {
  Datatype,
  Resource,
  core,
  dataBrowser,
  useArray,
  useEffectiveConstraint,
  useResource,
  useStore,
} from '@tomic/react';
import { useContext, useEffect, useState, type JSX } from 'react';
import { Row } from '@tomic/ui/components/Row';
import { PropertyCategoryFormProps } from './PropertyCategoryFormProps.js';
import {
  CreateTagRow,
  EditableTag,
} from '@tomic/resource-ui/components/Tag/index';
import { TablePageContext } from '../tablePageContext.js';
import { optionSubjects } from '../useColumnConstraint.js';
import {
  editColumnOptions,
  insertOption,
  isFixedOption,
  optionParent,
} from '../columnOptions.js';
import { DeleteOptionDialog } from '../DeleteOptionDialog.js';

const valueOpts = {
  commit: false,
  validate: false,
};

/**
 * The options of a select column. While the column is being created the
 * options only live on the draft (they become Tags and a class `enum` on
 * confirm). For an existing column they are the table class's `enum`, and
 * every change is saved to the class straight away, like the Tags themselves.
 */
export function SelectPropertyForm({
  resource,
  existingProperty,
}: PropertyCategoryFormProps): JSX.Element {
  const isDraft = !existingProperty;
  const store = useStore();
  const { tableSubject, tableClassSubject } = useContext(TablePageContext);
  const table = useResource(tableSubject);
  const tableClass = useResource(tableClassSubject);

  const [draftOptions, setDraftOptions] = useArray(
    resource,
    core.properties.allowsOnly,
    valueOpts,
  );
  const constraint = useEffectiveConstraint(
    [tableClassSubject],
    isDraft ? undefined : resource.subject,
  );
  const options = isDraft ? draftOptions : optionSubjects(constraint);

  // Where a new tag goes. The row class until we know the property is ours: a
  // shared property never gets tags of one table.
  const [parent, setParent] = useState(
    isDraft ? resource.subject : tableClassSubject,
  );
  const [deleting, setDeleting] = useState<string>();

  useEffect(() => {
    if (isDraft) return;

    let active = true;
    void optionParent(store, tableClass.stable, resource.subject).then(
      subject => active && setParent(subject),
    );

    return () => {
      active = false;
    };
  }, [store, isDraft, tableClass.stable, resource.subject]);

  // The list as it is when a handler runs. A closure over the rendered list
  // makes several tags added in a row each start from the same stale one.
  const editDraft = (edit: (options: string[]) => string[]) =>
    setDraftOptions(
      edit((resource.get(core.properties.allowsOnly) ?? []) as string[]),
    );

  const handleNewTag = async (tag: Resource) => {
    // On a draft (new column) the tags are only seeds: the property does not
    // exist yet, and its tags are created under its final ID on confirm.
    if (isDraft) {
      await editDraft(current => insertOption(current, tag.subject));

      return;
    }

    try {
      await tag.save();
      await editColumnOptions(store, tableClass, resource.subject, current =>
        insertOption(current, tag.subject),
      );
    } catch (error) {
      store.notifyError(error as Error);
    }
  };

  const handleDeleteTag = (subject: string) => {
    if (isDraft) {
      void editDraft(current => current.filter(option => option !== subject));
    } else {
      setDeleting(subject);
    }
  };

  useEffect(() => {
    // An existing select column already is one, and its Property is immutable.
    if (!isDraft) {
      return;
    }

    resource.addClasses(dataBrowser.classes.selectProperty);

    resource.set(core.properties.datatype, Datatype.RESOURCEARRAY);
    resource.set(core.properties.classtype, dataBrowser.classes.tag);
  }, []);

  return (
    <>
      <Row wrapItems>
        {options.map(tag => (
          <EditableTag
            subject={tag}
            key={tag}
            onDelete={
              !isDraft && isFixedOption(resource.subject, tag)
                ? undefined
                : handleDeleteTag
            }
          />
        ))}
      </Row>
      <CreateTagRow parent={parent} onNewTag={handleNewTag} />
      {deleting && (
        <DeleteOptionDialog
          target={{
            table,
            tableClass,
            property: resource.subject,
            option: deleting,
          }}
          onClose={() => setDeleting(undefined)}
        />
      )}
    </>
  );
}
