// @wc-ignore-file
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useRef, useState } from 'react';
import { isRunningInTauri } from '../helpers/tauri';
import type { LauncherRequest, LauncherResults } from '../launcherProtocol';

/** Mount the search hooks in the main window only while the panel is shown. */
export function useLauncherRequest() {
  const [request, setRequest] = useState<LauncherRequest>();

  useEffect(() => {
    if (
      !isRunningInTauri() ||
      !window.__TAURI_INTERNALS__ ||
      !('transformCallback' in Object(window.__TAURI_INTERNALS__))
    )
      return;
    const options = { target: 'main' };
    const subscriptions = [
      listen<LauncherRequest>(
        'atomic-launcher-request',
        ({ payload }) => {
          setRequest(previous => {
            if (payload.pick || payload.preview !== undefined) {
              if (
                !previous ||
                previous.pick ||
                (!payload.pick &&
                  (payload.selection ?? 0) <= (previous.selection ?? 0)) ||
                previous.session !== payload.session ||
                previous.revision !== payload.revision ||
                previous.query !== payload.query
              )
                return previous;
            } else if (
              previous?.session === payload.session &&
              previous.revision >= payload.revision
            ) {
              return previous;
            }

            return payload;
          });
        },
        options,
      ),
      listen('atomic-launcher-hidden', () => setRequest(undefined), options),
    ];

    return () => {
      for (const subscription of subscriptions)
        void subscription.then(stop => stop());
    };
  }, []);

  return request;
}

/** Results can arrive in stages. Do not send unchanged rows on every render
 * of the main window or execute a pick twice as subscriptions update. */
export function useLauncherResults(
  request: LauncherRequest,
  results: LauncherResults,
  activate: (id: string) => Promise<void>,
  waiting: boolean,
) {
  const last = useRef<string>('');
  const handled = useRef<LauncherRequest | undefined>(undefined);

  useEffect(() => {
    if (request.pick) {
      if (handled.current === request) return;
      handled.current = request;
      void activate(request.pick).catch(error =>
        invoke('launcher_results', {
          results: { ...results, error: String(error) },
        }),
      );

      return;
    }

    if (waiting) return;
    const serialized = JSON.stringify(results);
    if (last.current === serialized) return;
    last.current = serialized;
    void invoke('launcher_results', { results });
  }, [request, results, activate, waiting]);
}
