import { resourceTheme } from '../../theme.js';
import Markdown from '../../components/datatypes/Markdown.js';
import { createMarkdownDiff } from '../../components/datatypes/markdown/MarkdownDiff.js';
import { JsonDiff } from '../../components/datatypes/json/JsonDiff.js';
import { Column, Row } from '@tomic/ui/components/Row';
import {
  dataBrowser,
  Datatype,
  isJSONObject,
  useProperty,
  type AtomicValue,
  type Property,
  type Resource,
} from '@tomic/react';
import { ResourceInline } from '../../views/ResourceInline/index.js';
import { FaArrowRight } from 'react-icons/fa6';
import { styled } from 'styled-components';
import ValueComp from '../../components/ValueComp.js';
import type { AtomicDiff } from '../../components/ResourceDiff/resourceDiffUtils.js';
import { LoroDocMarkdownDiff } from './LoroDocMarkdownDiff.js';
import {
  calendarDateToLocalDate,
  formatCalendarDate,
} from '@tomic/ui/helpers/dates/calendarDate';

export interface ResourceDiffProps {
  diff: AtomicDiff;
  className?: string;
}

export const ResourceDiff: React.FC<ResourceDiffProps> = ({
  diff,
  className,
}) => {
  const { oldResource, newResource, changedProps } = diff;

  return (
    <Column className={className}>
      {changedProps.map(prop => (
        <PropertyLine
          key={prop}
          prop={prop}
          oldResource={oldResource}
          newResource={newResource}
        />
      ))}
    </Column>
  );
};

const basicTypes = [
  Datatype.STRING,
  Datatype.SLUG,
  Datatype.INTEGER,
  Datatype.FLOAT,
  Datatype.BOOLEAN,
  Datatype.URI,
  Datatype.DATE,
];

interface PropertyLineProps {
  prop: string;
  oldResource?: Resource;
  newResource: Resource;
}

const PropertyLine = ({
  prop,
  oldResource,
  newResource,
}: PropertyLineProps) => {
  const property = useProperty(prop);

  const hasOld = oldResource?.get(prop) !== undefined;
  const hasNew = newResource.get(prop) !== undefined;

  let type: 'added' | 'removed' | 'changed' = 'changed';

  if (!hasOld) {
    type = 'added';
  } else if (!hasNew) {
    type = 'removed';
  }

  return (
    <PropLineWrapper>
      <Row center gap='1ch'>
        <DiffTag type={type}>{type}</DiffTag>
        <Title>
          <ResourceInline subject={prop} />
        </Title>
      </Row>
      <ChangeSwitcher
        property={property}
        oldResource={oldResource}
        newResource={newResource}
      />
    </PropLineWrapper>
  );
};

export interface ChangeSwitcherProps {
  property: Property;
  oldResource?: Resource;
  newResource: Resource;
  showFullValue?: boolean;
}

export const ChangeSwitcher: React.FC<ChangeSwitcherProps> = ({
  property,
  oldResource,
  newResource,
  showFullValue = false,
}) => {
  if (!oldResource) {
    return (
      <div>
        <ValueComp
          datatype={property.datatype}
          value={newResource.get(property.subject)}
        />
      </div>
    );
  }

  if (basicTypes.includes(property.datatype)) {
    return (
      <BasicChange
        oldValue={oldResource.get(property.subject)}
        newValue={newResource.get(property.subject)}
      />
    );
  }

  if (
    property.datatype === Datatype.DATE ||
    property.datatype === Datatype.TIMESTAMP
  ) {
    return (
      <DateTimeChange
        datatype={property.datatype}
        oldValue={oldResource.get(property.subject)}
        newValue={newResource.get(property.subject)}
      />
    );
  }

  if (property.datatype === Datatype.MARKDOWN) {
    return (
      <MarkdownChange
        oldValue={oldResource.get(property.subject)}
        newValue={newResource.get(property.subject)}
        showFullValue={showFullValue}
      />
    );
  }

  if (property.datatype === Datatype.ATOMIC_URL) {
    return (
      <AtomicUrlChange
        oldValue={oldResource.get(property.subject)}
        newValue={newResource.get(property.subject)}
      />
    );
  }

  const valOld = oldResource.get(property.subject);
  const valNew = newResource.get(property.subject);

  // TODO: Document content is not stored on this property anymore, we should update this code.
  if (property.subject === dataBrowser.properties.documentContent) {
    return (
      <LoroDocMarkdownDiff
        oldResource={oldResource}
        newResource={newResource}
        propertySubject={property.subject}
        showFullValue={showFullValue}
      />
    );
  }

  if (
    property.datatype === Datatype.JSON ||
    isJSONObject(valOld) ||
    isJSONObject(valNew) ||
    Array.isArray(valOld) ||
    Array.isArray(valNew)
  ) {
    return <JsonChange oldValue={valOld} newValue={valNew} />;
  }

  return null;
};

const JsonChange = ({
  oldValue = {},
  newValue = {},
}: {
  oldValue?: AtomicValue;
  newValue?: AtomicValue;
}) => {
  return <JsonDiff oldValue={oldValue} newValue={newValue} />;
};

const BasicChange = ({
  oldValue,
  newValue,
}: {
  oldValue?: string | number | boolean;
  newValue?: string | number | boolean;
}) => {
  if (oldValue === undefined) {
    return <span>{newValue?.toString() ?? <Empty>unset</Empty>}</span>;
  }

  return (
    <DiffRow center wrapItems>
      <OldDiffValue>
        {oldValue?.toString() ?? <Empty>unset</Empty>}
      </OldDiffValue>
      <DiffArrow />
      <span>{newValue?.toString() ?? <Empty>unset</Empty>}</span>
    </DiffRow>
  );
};

const MarkdownChange = ({
  oldValue = '',
  newValue = '',
  showFullValue = false,
}: {
  oldValue?: string;
  newValue?: string;
  showFullValue?: boolean;
}) => {
  const diff = createMarkdownDiff(oldValue, newValue, showFullValue);

  return (
    <Markdown
      preserveLineBreaks
      remoteImages='link'
      plainMentions
      text={diff}
    />
  );
};

/** A date or timestamp as the diff shows it, or undefined when it is unset. */
export function formatDiffDate(
  val: string | number | undefined,
  datatype: Datatype,
): string | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }

  // A civil date has no time, and `new Date()` would put it in UTC.
  if (datatype === Datatype.DATE && calendarDateToLocalDate(val)) {
    return formatCalendarDate(val, { dateStyle: 'medium' });
  }

  const formatter = new Intl.DateTimeFormat('default', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const date = new Date(val as string | number);

  if (isNaN(date.getTime())) {
    return val.toString();
  }

  return formatter.format(date);
}

const DateTimeChange = ({
  datatype,
  oldValue,
  newValue,
}: {
  datatype: Datatype;
  oldValue?: number;
  newValue?: number;
}) => {
  const format = (val?: number) =>
    formatDiffDate(val, datatype) ?? <Empty>unset</Empty>;

  if (oldValue === undefined) {
    return <span>{format(newValue)}</span>;
  }

  return (
    <Row center>
      <OldDiffValue>{format(oldValue)}</OldDiffValue>
      <DiffArrow />
      <span>{format(newValue)}</span>
    </Row>
  );
};

const AtomicUrlChange = ({
  oldValue,
  newValue,
}: {
  oldValue?: string;
  newValue?: string;
}) => {
  if (oldValue === undefined && newValue !== undefined) {
    return <ResourceInline subject={newValue} />;
  }

  return (
    <DiffRow center wrapItems>
      {oldValue ? <ResourceInline subject={oldValue} /> : <Empty>unset</Empty>}
      <DiffArrow />
      {newValue ? <ResourceInline subject={newValue} /> : <Empty>unset</Empty>}
    </DiffRow>
  );
};

const Title = styled.h3`
  margin: 0;
`;

const DiffTag = styled.span<{ type: 'added' | 'removed' | 'changed' }>`
  --tag-color: ${p => {
    switch (p.type) {
      case 'added':
        return '#3cad3c';
      case 'removed':
        return resourceTheme(p.theme).colors.alert;
      case 'changed':
        return resourceTheme(p.theme).colors.main;
    }
  }};
  padding: 0 5px;
  border-radius: ${p => resourceTheme(p.theme).radius};
  font-size: 0.55rem;
  font-weight: bold;
  text-transform: uppercase;
  color: var(--tag-color);
  border: 1px solid var(--tag-color);
  display: inline-flex;
  align-items: center;
  height: fit-content;
  align-self: center;
`;

const PropLineWrapper = styled(Column)`
  &:not(:last-child) {
    border-bottom: 1px solid ${p => resourceTheme(p.theme).colors.bg2};
    padding-bottom: ${p => resourceTheme(p.theme).size()};
  }
`;

const Empty = styled.span`
  color: ${p => resourceTheme(p.theme).colors.textLight};
  font-style: italic;
`;

const OldDiffValue = styled.span`
  color: ${p => resourceTheme(p.theme).colors.textLight};
`;

const DiffArrow = styled(FaArrowRight)`
  color: ${p => resourceTheme(p.theme).colors.main};
`;

const DiffRow = styled(Row)`
  & svg {
    min-width: 1rem;
    flex-basis: content;
  }
`;
