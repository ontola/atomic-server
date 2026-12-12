import { useState, type ComponentType, type PropsWithChildren } from 'react';
import {
  Client,
  type Resource,
  useResourceSnapshot,
  useTitle,
} from '@tomic/react';
import { Title } from '@tomic/resource-ui/components/Title';
import { Button } from '@tomic/ui/components/Button';
import { Input } from '@tomic/ui/components/forms/InputStyles';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { FaArrowLeft } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { ContainerNarrow } from '../components/Containers';
import { ErrorLook } from '../components/ErrorLook';
import { Main } from '../components/Main';
import { Spinner } from '../components/Spinner';
import { constructOpenURL, constructURL } from '../helpers/navigation';
import { useCurrentSubject } from '../helpers/useCurrentSubject';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { paths } from './paths';

export interface ResourceActionProps {
  resource: Resource;
  goBack: () => void;
}

interface PageProps {
  action: 'edit' | 'data' | 'share' | 'history';
  Content: ComponentType<ResourceActionProps>;
  Layout?: ComponentType<PropsWithChildren>;
}

/** One way into and out of an action, even when opened without a resource. */
export function ResourceActionPage({
  action,
  Content,
  Layout = Narrow,
}: PageProps) {
  const [subject] = useCurrentSubject();
  const navigate = useNavigateWithTransition();
  const { resource, loading, error } = useResourceSnapshot(subject);
  const [title] = useTitle(resource);
  const titles = {
    edit: ['Edit a resource', 'Edit'],
    data: ['View resource data', 'Data for'],
    share: ['View permissions', 'Permissions for'],
    history: ['View history', 'History of'],
  };
  const [label, prefix] = titles[action];
  const goBack = () => navigate(constructOpenURL(resource.subject));

  return (
    <Main subject={subject}>
      {!subject || error ? (
        <Narrow>
          <h1>{label}</h1>
          {error && <ErrorLook role='alert'>{error.message}</ErrorLook>}
          <AddressForm key={subject} initial={subject} path={paths[action]} />
        </Narrow>
      ) : loading ? (
        <Spinner centered />
      ) : (
        <Layout key={subject}>
          <Header center gap='1ch'>
            <IconButton
              title={`Back to ${title}`}
              size='1.4em'
              edgeAlign='start'
              onClick={goBack}
            >
              <FaArrowLeft />
            </IconButton>
            <Title resource={resource} prefix={prefix} link />
          </Header>
          <Content resource={resource} goBack={goBack} />
        </Layout>
      )}
    </Main>
  );
}

function Narrow({ children }: PropsWithChildren) {
  return (
    <ContainerNarrow>
      <Column>{children}</Column>
    </ContainerNarrow>
  );
}

function AddressForm({
  path,
  initial = '',
}: {
  path: string;
  initial?: string;
}) {
  const [value, setValue] = useState(initial);
  const navigate = useNavigateWithTransition();
  const address = value.trim();
  // People often paste a link copied from the address bar.
  const url = URL.canParse(address) ? new URL(address) : undefined;
  const subject =
    url?.pathname === paths.show
      ? (url.searchParams.get('subject') ?? '')
      : address;
  const valid = subject.length > 0 && Client.isValidSubject(subject);

  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        if (valid) navigate(constructURL(path, { subject }));
      }}
    >
      <Column gap='0.5rem'>
        <label htmlFor='resource-address'>Resource URL or ID</label>
        <Row wrapItems gap='0.5rem'>
          <Input
            id='resource-address'
            value={value}
            aria-invalid={!!address && !valid}
            $invalid={!!address && !valid}
            autoComplete='off'
            spellCheck={false}
            required
            onChange={event => setValue(event.target.value)}
          />
          <Button type='submit' disabled={!valid}>
            Open
          </Button>
        </Row>
      </Column>
    </form>
  );
}

const Header = styled(Row)`
  min-width: 0;
  overflow-wrap: anywhere;
`;
