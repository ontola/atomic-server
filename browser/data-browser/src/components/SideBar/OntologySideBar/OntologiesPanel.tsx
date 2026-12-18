import { styled } from 'styled-components';
import {
  core,
  removeCachedSearchResults,
  unknownSubject,
  useResource,
  useStore,
  useTitle,
} from '@tomic/react';
import { SideBarMenuRow } from '../SideBarMenuItem';
import { Row } from '@tomic/ui/components/Row';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { getIconForClass } from '../../../helpers/iconMap';
import { ErrorLook } from '../../ErrorLook';
import { useCallback, useEffect, useState, type JSX } from 'react';
import { useSettings } from '../../../helpers/AppSettings';

export function useOntologies() {
  const store = useStore();
  const [ontologies, setOntologies] = useState<string[]>();
  const { drive } = useSettings();

  const search = useCallback(async () => {
    removeCachedSearchResults(store);

    const result = await store.search('', {
      filters: {
        [core.properties.isA]: core.classes.ontology,
      },
      parents: drive,
    });

    return result;
  }, [store, drive]);

  useEffect(() => {
    let cancelled = false;

    const load = () => {
      void search()
        .then(subjects => {
          if (!cancelled) setOntologies(subjects);
        })
        .catch(error => {
          if (!cancelled) store.notifyError(error as Error);
        });
    };

    load();
    // A freshly created drive's ontology can still be indexing.
    const retry = window.setTimeout(load, 5000);

    return () => {
      cancelled = true;
      window.clearTimeout(retry);
    };
  }, [store, search]);

  return ontologies;
}

export function OntologiesPanel(): JSX.Element | null {
  const ontologies = useOntologies();

  return (
    <Wrapper>
      {ontologies?.map(subject => (
        <Item key={subject} subject={subject} />
      ))}
    </Wrapper>
  );
}

const Wrapper = styled.div`
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding-top: 0;
`;

interface ItemProps {
  subject: string;
}

function Item({ subject }: ItemProps): JSX.Element {
  const resource = useResource(subject);
  // Reactive title — see SidebarItemTitle for the same fix rationale.
  // `resource.title` is a non-reactive getter; renames wouldn't show up
  // until something else forced a re-render.
  const [title] = useTitle(resource);

  const Icon = getIconForClass(core.classes.ontology);
  const { showSidebarIcons } = useSettings();

  if (resource.loading) {
    return <div>loading</div>;
  }

  if (resource.error || resource.subject === unknownSubject) {
    return (
      <SideBarMenuRow>
        <ErrorLook>Invalid Resource</ErrorLook>
      </SideBarMenuRow>
    );
  }

  return (
    <StyledLink subject={subject} clean>
      <SideBarMenuRow>
        <OntologyItemRow gap='1ch' center>
          {showSidebarIcons && <Icon />}
          <OntologyTitle>{title}</OntologyTitle>
        </OntologyItemRow>
      </SideBarMenuRow>
    </StyledLink>
  );
}

const StyledLink = styled(AtomicLink)`
  display: block;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  overflow: hidden;
  white-space: nowrap;
`;

const OntologyItemRow = styled(Row)`
  flex: 1;
  min-width: 0;
  width: 100%;
`;

const OntologyTitle = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;
