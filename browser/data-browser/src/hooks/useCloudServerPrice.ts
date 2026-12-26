import { useEffect, useState } from 'react';
import { getCloudServerPrice } from '../helpers/managed/accountProviders';

/** What the account service asks for a Cloud Server, once it has answered. */
export function useCloudServerPrice(
  service: string | null,
): string | undefined {
  const [price, setPrice] = useState<string>();

  useEffect(() => {
    if (!service) return;

    let live = true;
    void getCloudServerPrice(service).then(p => live && setPrice(p));

    return () => {
      live = false;
    };
  }, [service]);

  return price;
}
