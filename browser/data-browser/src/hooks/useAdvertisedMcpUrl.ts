import { useEffect, useState } from 'react';
import { fetchManagedInfo } from '../helpers/managedServer';

/**
 * The MCP address a server advertises on `/server` (a gateway that serves its
 * `/mcp` under another origin), `null` when it advertises none, `undefined`
 * while asking. The server decides: the app never guesses a provider's
 * address.
 */
export function useAdvertisedMcpUrl(
  serverUrl: string | undefined,
): string | null | undefined {
  const [answer, setAnswer] = useState<{
    server: string;
    mcpUrl: string | null;
  }>();

  useEffect(() => {
    if (!serverUrl) {
      return;
    }

    let current = true;

    fetchManagedInfo(serverUrl)
      .then(info => info.mcpUrl ?? null)
      .catch(() => null)
      .then(mcpUrl => {
        if (current) {
          setAnswer({ server: serverUrl, mcpUrl });
        }
      });

    return () => {
      current = false;
    };
  }, [serverUrl]);

  if (!serverUrl) {
    return null;
  }

  return answer?.server === serverUrl ? answer.mcpUrl : undefined;
}
