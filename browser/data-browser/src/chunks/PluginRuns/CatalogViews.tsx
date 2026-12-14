import { dataBrowser, useStore } from '@tomic/react';
import { useEffect, useState } from 'react';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import Field from '@tomic/resource-ui/components/forms/Field';
import { ResourceSelector } from '@tomic/resource-ui/components/forms/ResourceSelector/index';
import type { ViewManifest } from '@tomic/table-page/TablePage/viewCatalog';
import { Button } from '@tomic/ui/components/Button';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { useViewCatalogUrl } from '@helpers/viewCatalogUrl';
import {
  catalogViews,
  compatibleViews,
  viewReviewUrl,
} from '@helpers/catalogViews';

/** An unavailable or built-in-only catalog leaves the other Apps sections alone. */
export function useCatalogViews(query: string) {
  const url = useViewCatalogUrl();
  const [catalog, setCatalog] = useState<{
    url: string;
    views: ViewManifest[];
  }>();

  useEffect(() => {
    let active = true;
    void catalogViews(url).then(
      views => {
        if (active) setCatalog({ url, views });
      },
      () => {
        if (active) setCatalog({ url, views: [] });
      },
    );

    return () => {
      active = false;
    };
  }, [url]);

  if (catalog?.url !== url) return undefined;

  return catalog.views.filter(({ name, description, id }) =>
    [name, description, id].join(' ').toLocaleLowerCase().includes(query),
  );
}

export function CatalogView({ view }: { view: ViewManifest }) {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const [table, setTable] = useState<string>();
  const [match, setMatch] = useState<{ subject: string; fits: boolean }>();
  const [dialog, show, close] = useDialog({
    onSuccess: () => {
      if (table) navigate(viewReviewUrl(table, view));
    },
  });

  useEffect(() => {
    if (!table) return;
    let active = true;

    const done = (fits: boolean) => {
      if (active) setMatch({ subject: table, fits });
    };

    void compatibleViews(store, table, [view]).then(
      matches => done(matches.length > 0),
      () => done(false),
    );

    return () => {
      active = false;
    };
  }, [store, table, view]);

  const fits = match?.subject === table ? match?.fits : undefined;

  return (
    <Card>
      <Row center justify='space-between' gap='1rem' wrapItems>
        <div>
          <h3>{view.name}</h3>
          {view.description && <p>{view.description}</p>}
        </div>
        <Button onClick={show}>Choose table</Button>
      </Row>
      <Dialog {...dialog}>
        <Dialog.Title>
          <h2>{view.name}</h2>
        </Dialog.Title>
        <Dialog.Content>
          <Column gap='1rem'>
            <Field label='Table'>
              <ResourceSelector
                autoFocus
                isA={dataBrowser.classes.table}
                value={table}
                setSubject={setTable}
                hideCreateOption
              />
            </Field>
            {table && fits === false && (
              <p role='status'>
                This table has no matching columns. Choose another table.
              </p>
            )}
          </Column>
        </Dialog.Content>
        <Dialog.Actions>
          <Button subtle onClick={() => close()}>
            Cancel
          </Button>
          <Button disabled={!fits} onClick={() => close(true)}>
            Review view
          </Button>
        </Dialog.Actions>
      </Dialog>
    </Card>
  );
}
