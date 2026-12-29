import { createRoute, useRouter } from '@tanstack/react-router';
import { styled } from 'styled-components';
import { useEffect, useRef, useState, type JSX } from 'react';
import { appRoute } from './RootRoutes';
import { pathNames, paths } from './paths';
import { useSettings } from '../helpers/AppSettings';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import {
  hasPlaceChoice,
  rememberNewDrivePlace,
  type NewDrivePlace,
} from '../helpers/newDrivePlaces';
import {
  NewDrivePlaceField,
  useNewDrivePlaces,
} from '../components/NewDrivePlaceField';
import { Row } from '../components/Row';
import { DriveStayedHereError, useCreateDrive } from '../hooks/useCreateDrive';
import { constructOpenURL } from '../helpers/navigation';
import { Page, Shell, Subtitle, Title } from '../views/getting-started/chrome';
import { Button } from '../components/Button';
import { ErrorBlock } from '../components/ErrorLook';

export const NewDriveRoute = createRoute({
  path: pathNames.newDrive,
  getParentRoute: () => appRoute,
  component: () => <NewDrivePage />,
});

// Reached from the managed portal's dashboard ("+ New drive") and from the
// Flutter app. The drive is created *here* rather than in the portal because
// the portal only ever holds a session cookie, never the agent's private key.
// With one possible place it makes the drive on load; otherwise it asks where
// first. The drive opens empty; its page offers what to put in it.
function NewDrivePage(): JSX.Element {
  const { agent } = useSettings();
  const navigate = useNavigateWithTransition();
  const { history } = useRouter();
  const createDrive = useCreateDrive();
  const options = useNewDrivePlaces();
  const started = useRef(false);
  const [picked, setPicked] = useState<NewDrivePlace>();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<Error>();
  const ask = !!options && hasPlaceChoice(options);
  const place = picked ?? options?.initial;
  const madeHere =
    error instanceof DriveStayedHereError ? error.drive : undefined;

  function create(where: NewDrivePlace) {
    setError(undefined);
    setCreating(true);
    // Going back to this page would make another drive, so the new one takes
    // its place. Someone who already left keeps the page they went to.
    createDrive(where, {
      replace: () => history.location.pathname === paths.newDrive,
    }).then(
      () => {
        if (ask) rememberNewDrivePlace(where);
      },
      e => {
        setCreating(false);
        setError(e instanceof Error ? e : new Error(String(e)));
      },
    );
  }

  useEffect(() => {
    if (!agent) navigate(paths.welcome);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent]);

  useEffect(() => {
    if (!agent || !options || ask || started.current) return;
    started.current = true;
    create(options.initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, options, ask]);

  if (!agent) return <Shell />;

  return (
    <Shell>
      <Page>
        <Title>New drive</Title>
        {(ask || !options) && !madeHere && (
          <NewDrivePlaceField
            options={options}
            value={place}
            onChange={setPicked}
            disabled={creating}
          />
        )}
        {madeHere ? (
          // Not an ErrorBlock: that one says that loading failed.
          <Notice role='alert'>{error?.message}</Notice>
        ) : (
          error && <ErrorBlock error={error} />
        )}
        {madeHere ? (
          <Row>
            <Button
              onClick={() =>
                navigate({
                  to: constructOpenURL(madeHere.subject),
                  replace: true,
                })
              }
            >
              Open drive
            </Button>
          </Row>
        ) : ask || !options || error ? (
          <Row>
            <Button
              onClick={() => place && create(place)}
              disabled={creating || !place}
              loading={creating ? 'Creating' : undefined}
            >
              {options && !ask ? 'Try again' : 'Create'}
            </Button>
          </Row>
        ) : (
          <Subtitle>Creating your drive…</Subtitle>
        )}
      </Page>
    </Shell>
  );
}

const Notice = styled.p`
  color: ${p => p.theme.colors.alert};
  text-wrap: pretty;
`;
