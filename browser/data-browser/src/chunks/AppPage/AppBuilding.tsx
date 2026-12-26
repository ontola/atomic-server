import { describeApp } from '@tomic/lib';
import { useResource, useStore, useTitle } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { useEffect, useState } from 'react';
import { BuildingScreen } from './BuildingScreen';

interface AppBuildingProps {
  app: string;
  drive: string;
  /** Nobody is working on it any more. */
  stopped: boolean;
  onOpenAnyway: () => void;
}

/** What an app shows until its code has run without breaking. */
export function AppBuilding({
  app,
  drive,
  stopped,
  onOpenAnyway,
}: AppBuildingProps): React.JSX.Element {
  const store = useStore();
  const resource = useResource(app);
  const [title] = useTitle(resource);
  const [hasCode, setHasCode] = useState(false);

  useEffect(() => {
    if (!stopped) return;
    let live = true;

    void describeApp(store, drive, app)
      .then(({ source }) => live && setHasCode(!!source))
      .catch(() => undefined);

    return () => {
      live = false;
    };
  }, [store, app, drive, stopped]);

  return (
    <BuildingScreen
      resource={resource}
      stopped={stopped}
      finishPrompt={
        /* @wc-ignore */ `The app "${title}" is not finished. Read what is there, then finish it with update_app.`
      }
      actions={
        hasCode && (
          <Button subtle onClick={onOpenAnyway}>
            Open it anyway
          </Button>
        )
      }
    >
      {stopped
        ? 'Building this app seems to have stopped before it was done.'
        : 'This app is still being built. It opens here once it works.'}
    </BuildingScreen>
  );
}
