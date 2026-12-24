import { urls, useResourceSnapshot } from '@tomic/react';
import { useId } from 'react';
import { FaGlobe } from 'react-icons/fa6';
import styled from 'styled-components';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { Card } from '../../components/Card';
import { ResourceInline } from '../../views/ResourceInline';
import type { MergedRight, UpdateRights } from './useRights';

interface PermissionsProps {
  title: string;
  rights: MergedRight[];
  inherited?: boolean;
  onChange?: UpdateRights;
}

export function PermissionsTable({
  title,
  rights,
  inherited,
  onChange,
}: PermissionsProps) {
  const id = useId();

  return (
    <Card>
      <Table aria-label={title}>
        <thead>
          <tr>
            <th scope='col'>{title}</th>
            <th scope='col' id={id + '-read'}>
              Read
            </th>
            <th scope='col' id={id + '-write'}>
              Write
            </th>
          </tr>
        </thead>
        <tbody>
          {rights.map(right => (
            <AgentRights
              key={right.agentSubject + right.setIn}
              tableId={id}
              right={right}
              inherited={inherited}
              onChange={onChange}
            />
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

function AgentRights({
  tableId,
  right,
  inherited,
  onChange,
}: {
  tableId: string;
  right: MergedRight;
  inherited?: boolean;
  onChange?: UpdateRights;
}) {
  const id = useId();
  const { agentSubject, setIn } = right;
  const isPublic = agentSubject === urls.instances.publicAgent;
  const { ready } = useResourceSnapshot(agentSubject);

  return (
    <tr data-test={isPublic ? 'right-public' : undefined}>
      <th scope='row' id={id}>
        {isPublic ? (
          <>
            <FaGlobe /> Public (anyone)
          </>
        ) : (
          <ResourceInline subject={agentSubject} />
        )}
        {inherited && setIn && (
          <>
            {' '}
            (via <ResourceInline subject={setIn} />)
          </>
        )}
      </th>
      {(['read', 'write'] as const).map(permission => (
        <td key={permission}>
          <Checkbox
            aria-labelledby={`${tableId}-${permission} ${id}`}
            disabled={!ready || !onChange}
            onChange={checked =>
              onChange?.(agentSubject, permission === 'write', checked)
            }
            checked={right[permission]}
          />
        </td>
      ))}
    </tr>
  );
}

const Table = styled.table`
  width: 100%;
  border-collapse: collapse;

  th,
  td {
    padding-block: 0.6rem;
    text-align: center;
    font-weight: normal;
    vertical-align: middle;
  }

  th:first-child {
    width: 100%;
    text-align: start;
    overflow-wrap: anywhere;
  }

  thead th:first-child {
    font-weight: bold;
  }

  thead th + th {
    padding-inline-start: 0.5rem;
    padding-inline-end: 0.5rem;
  }

  tbody tr {
    border-top: 1px solid ${p => p.theme.colors.bg2};
  }

  input {
    display: block;
    margin-inline: auto;
  }
`;
