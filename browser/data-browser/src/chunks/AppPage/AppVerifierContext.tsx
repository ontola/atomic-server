// @wc-ignore-file
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { styled } from 'styled-components';
import { useStore, type Store } from '@tomic/react';
import type { AppCheck, AppVerdict } from './appCheck';

// The sandboxed app host is only needed while a check runs, so it loads then.
const AppFrame = lazy(() =>
  import('./AppFrame').then(m => ({ default: m.AppFrame })),
);

interface AppVerifierValue {
  /** Opens an app out of sight and reports how it went. */
  verifyApp: (app: string, drive: string) => Promise<AppVerdict>;
}

const AppVerifierContext = createContext<AppVerifierValue>({
  verifyApp: async () => ({
    verdict: 'unknown',
    message: 'No verifier is mounted.',
  }),
});

export const useAppVerifier = () => useContext(AppVerifierContext);

/**
 * Runs an app once, off-screen, uses it, and says whether it worked.
 *
 * This exists because a model that has just written an app has no way to look
 * at it. It can read back what it saved, but not whether the code runs — and
 * the failures that matter most (a typo, a property that does not exist, a
 * view that renders nothing, a button that throws) are all invisible until
 * something executes it.
 *
 * The code is real and so is its sandbox, but it runs without data: nobody has
 * read this code yet. It gets definitions (`readCheckedApp`) and a store that
 * is gone when the check is (`checkBridge.ts`). What it cannot do for that
 * reason is reported as "could not tell", not as broken.
 */
export function AppVerifierProvider({
  children,
}: PropsWithChildren): React.JSX.Element {
  const store = useStore();
  const [running, setRunning] = useState<{
    app: string;
    drive: string;
    check: AppCheck;
  }>();
  const busy = useRef(false);

  const verifyApp = useCallback(
    async (app: string, drive: string): Promise<AppVerdict> => {
      // One at a time. The alternative is a frame per call, and a model that
      // creates three apps would run three at once for no benefit.
      if (busy.current) {
        return {
          verdict: 'unknown',
          message: 'Another app is being checked.',
        };
      }

      busy.current = true;

      return prepare(store, app, drive)
        .then(
          newCheck =>
            new Promise<AppVerdict>(resolve => {
              setRunning({ app, drive, check: newCheck(resolve) });
            }),
        )
        .finally(() => {
          busy.current = false;
          setRunning(undefined);
        });
    },
    [store],
  );

  return (
    <AppVerifierContext.Provider value={{ verifyApp }}>
      {children}
      {running && (
        // Off-screen rather than `display: none`: a hidden frame is allowed to
        // skip layout entirely, and an app that measures anything would see
        // zeroes and take a path nobody will ever take in real use.
        // Inert, so that it does not take the focus from who is typing.
        <OffScreen aria-hidden inert>
          <Suspense fallback={null}>
            <AppFrame
              key={`${running.app}-${running.drive}`}
              app={running.app}
              drive={running.drive}
              check={running.check}
            />
          </Suspense>
        </OffScreen>
      )}
    </AppVerifierContext.Provider>
  );
}

/** Reads what the check may know before there is a frame to know it. */
async function prepare(store: Store, app: string, drive: string) {
  const [{ AppCheck }, { readCheckedApp }] = await Promise.all([
    import('./appCheck'),
    import('./readCheckedApp'),
  ]);
  const known = await readCheckedApp(store, app, drive).catch(() => ({
    app,
    resources: {},
  }));

  return (settle: (verdict: AppVerdict) => void) => new AppCheck(known, settle);
}

const OffScreen = styled.div`
  position: fixed;
  left: -10000px;
  top: 0;
  width: 800px;
  height: 600px;
  pointer-events: none;
`;
