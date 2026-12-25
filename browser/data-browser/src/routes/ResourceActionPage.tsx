import { type ComponentType, type PropsWithChildren } from 'react';
import { type Resource, useResourceSnapshot, useTitle } from '@tomic/react';
import { Title } from '@tomic/resource-ui/components/Title';
import { OpenAddressForm } from '../components/forms/OpenAddressForm';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { FaArrowLeft } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { ContainerNarrow } from '../components/Containers';
import { ErrorLook } from '../components/ErrorLook';
import { Main } from '../components/Main';
import { Spinner } from '../components/Spinner';
import { constructOpenURL, constructURL } from '../helpers/navigation';
import { hasEmbedBack } from '../helpers/embedMode';
import { useCurrentSubject } from '../helpers/useCurrentSubject';
import { useQueryTitle } from '@tomic/resource-ui/hooks/useQueryTitle';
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
  const [name] = useTitle(resource);
  const title = useQueryTitle(resource) ?? name;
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
          <OpenAddressForm
            kind='resource'
            key={subject}
            initial={subject}
            onOpen={address =>
              navigate(constructURL(paths[action], { subject: address }))
            }
          />
        </Narrow>
      ) : loading ? (
        <Spinner centered />
      ) : (
        <Layout key={subject}>
          <Header center gap='1ch'>
            {!hasEmbedBack() && (
              <IconButton
                title={`Back to ${title}`}
                size='1.4em'
                edgeAlign='start'
                onClick={goBack}
              >
                <FaArrowLeft />
              </IconButton>
            )}
            <Title
              resource={resource}
              prefix={prefix}
              alternateTitle={title}
              link
            />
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

const Header = styled(Row)`
  min-width: 0;
  overflow-wrap: anywhere;
`;
