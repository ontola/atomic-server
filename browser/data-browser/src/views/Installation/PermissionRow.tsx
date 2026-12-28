import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import {
  core,
  useArray,
  useMemberFromCollection,
  type Collection,
} from '@tomic/react';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
interface PermissionRowProps {
  collection: Collection;
  index: number;
  pluginAgent: string;
  onReadUpdate: () => void;
}

export const PermissionRow = ({
  collection,
  index,
  pluginAgent,
  onReadUpdate,
}: PermissionRowProps) => {
  const resource = useMemberFromCollection(collection, index);
  const [reads] = useArray(resource, core.properties.read);
  const [writes] = useArray(resource, core.properties.write);

  const isRead = reads.includes(pluginAgent);
  const isWrite = writes.includes(pluginAgent);

  /** From the resource, as `loadRights` may just have brought others. */
  const agentsWith = (right: string) => resource.getSubjects(right);

  const removeFrom = (right: string) =>
    resource.set(
      right,
      agentsWith(right).filter(agent => agent !== pluginAgent),
    );

  const changeRead = async (checked: boolean) => {
    await resource.loadRights();

    if (checked) {
      resource.push(core.properties.read, [pluginAgent], true);
    } else {
      await removeFrom(core.properties.read);

      if (agentsWith(core.properties.write).includes(pluginAgent)) {
        await removeFrom(core.properties.write);
      }
    }

    await resource.save();
    onReadUpdate();
  };

  const changeWrite = async (checked: boolean) => {
    await resource.loadRights();

    if (checked) {
      resource.push(core.properties.read, [pluginAgent], true);
      resource.push(core.properties.write, [pluginAgent], true);
    } else {
      await removeFrom(core.properties.write);
    }

    await resource.save();
  };

  return (
    <tr>
      <td>
        <ResourceInline subject={resource.subject} />
      </td>
      <td>
        <Checkbox onChange={changeRead} checked={isRead} />
      </td>
      <td>
        <Checkbox onChange={changeWrite} checked={isWrite} />
      </td>
    </tr>
  );
};
