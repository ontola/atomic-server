import { Button } from '@tomic/ui/components/Button';
import { PopoverContainer } from '@tomic/ui/components/Popover';
import { useWebsitePreviewHtml } from './useWebsitePreviewHtml';
import { lazy, Suspense, useState } from 'react';
import { StyleSheetManager } from 'styled-components';
import { createPortal } from 'react-dom';
import { Editable, EditModeProvider } from '@tomic/edit-mode/react';
import {
  core,
  dataBrowser,
  Datatype,
  useStore,
  type Resource,
} from '@tomic/react';
import { EDIT } from './buildWebsite';
import type { WebsiteArtifact } from './websiteExport';
import { commitWebsiteField, type WebsiteField } from './websiteInlineEditing';
import { assertPrivateWebsiteParent } from './websiteModel';

const CollaborativeEditor = lazy(() => import('../RTE/CollaborativeEditor'));
interface DocumentTarget {
  element: Element;
  resource: Resource;
}

interface Target {
  element: Element;
  field: WebsiteField;
}

/** The parent owns React, credentials and writes. No scripts run inside the iframe. */
export function WebsiteInlinePreview({
  artifact,
  pagePath,
}: {
  artifact: WebsiteArtifact;
  pagePath: string;
}) {
  const store = useStore();
  const [targets, setTargets] = useState<Target[]>([]);
  const [documents, setDocuments] = useState<DocumentTarget[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const setup = async (frame: HTMLIFrameElement) => {
    const doc = frame.contentDocument;
    if (!doc) return;
    // Navigation must not load third-party documents into the authorized preview host.
    doc.addEventListener('click', event => {
      if ((event.target as Element).closest('a')) event.preventDefault();
    });
    const style = doc.createElement('style');
    style.textContent =
      '.tomic-editable{display:inline-block;min-width:1ch;outline:1px dashed currentColor;outline-offset:3px;cursor:text}.tomic-editable:focus{outline:2px solid currentColor}';
    doc.head.appendChild(style);
    const next: Target[] = [];

    for (const element of doc.querySelectorAll(
      `[${EDIT.property}]:not(a, img)`,
    )) {
      const binding = {
        subject: element.getAttribute(EDIT.resource)!,
        property: element.getAttribute(EDIT.property)!,
      };
      const resource = await store.getResource(binding.subject);
      const property = await store.getResource(binding.property);
      const agent = store.getAgent();
      if (
        !agent ||
        !(await resource.canWrite(agent.subject)) ||
        ![Datatype.STRING, Datatype.INTEGER, Datatype.FLOAT].includes(
          property.get(core.properties.datatype) as Datatype,
        )
      )
        continue;

      // Shared/public source content cannot become a private draft through an inline edit.
      try {
        await assertPrivateWebsiteParent(store, binding.subject);
      } catch {
        continue;
      }

      const original = resource.get(binding.property) ?? '';
      if (!['string', 'number'].includes(typeof original)) continue;
      next.push({
        element,
        field: { ...binding, original: original as string | number },
      });
    }

    const documentTargets: DocumentTarget[] = [];

    for (const element of doc.querySelectorAll(`[${EDIT.document}]`)) {
      const subject = element.getAttribute(EDIT.document)!;
      const resource = await store.getResource(subject);
      const agent = store.getAgent();
      if (
        !agent ||
        !(await resource.canWrite(agent.subject)) ||
        !resource.getLoroDoc()
      )
        continue;

      try {
        await assertPrivateWebsiteParent(store, subject);
      } catch {
        continue;
      }

      documentTargets.push({ element, resource });
    }

    if (!frame.isConnected || frame.contentDocument !== doc) return;
    next.forEach(target => {
      target.element.textContent = '';
    });
    documentTargets.forEach(target => {
      target.element.textContent = '';
    });
    setDocuments(documentTargets);
    setTargets(next);
  };

  const commit = (target: string, value: string) => {
    const binding = targets[Number(target)];
    if (!binding || saving) return;
    setSaving(true);
    setError('');
    setSaved(false);
    commitWebsiteField(store, binding.field, value)
      .then(parsed => {
        setTargets(current =>
          current.map(item =>
            item === binding
              ? { ...item, field: { ...item.field, original: parsed } }
              : item,
          ),
        );
        setSaved(true);
      })
      .catch(cause => {
        store.notifyError(cause);
      })
      .finally(() => setSaving(false));
  };

  const previewHtml = useWebsitePreviewHtml(artifact, pagePath);

  if (previewHtml.error)
    return (
      <div role='alert'>
        <p>{previewHtml.error}</p>
        <Button subtle onClick={previewHtml.retry}>
          Retry preview
        </Button>
      </div>
    );

  return (
    <>
      <p>
        Click an outlined field to edit its Atomic record. Leave the field to
        save. Documents save automatically as you type.
      </p>
      {error && <p role='alert'>{error}</p>}
      <p role='status'>
        {saving
          ? 'Saving content…'
          : saved
            ? 'Content saved. The existing release is unchanged.'
            : `${targets.length} editable fields and ${documents.length} documents`}
      </p>
      <iframe
        title='Website preview'
        sandbox='allow-same-origin'
        srcDoc={previewHtml.html}
        onLoad={event => {
          void setup(event.currentTarget).catch(cause => {
            setError(String(cause));
            store.notifyError(cause);
          });
        }}
      />
      {documents.map(({ element, resource }) =>
        createPortal(
          <StyleSheetManager target={element.ownerDocument.head}>
            {/* Popovers (link form) must portal into the iframe, not the app document. */}
            <PopoverContainer>
              <Suspense fallback={<p>Loading document editor…</p>}>
                <CollaborativeEditor
                  embedded
                  menuContainer={element.ownerDocument.body}
                  resource={resource}
                  doc={resource.getLoroDoc()!}
                  property={dataBrowser.properties.documentContent}
                />
              </Suspense>
            </PopoverContainer>
          </StyleSheetManager>,
          element,
          resource.subject,
        ),
      )}
      <EditModeProvider active={!saving} commit={commit}>
        {targets.map((target, index) =>
          createPortal(
            <Editable
              target={String(index)}
              multiline={typeof target.field.original === 'string'}
              allowEmpty
            >
              {String(target.field.original)}
            </Editable>,
            target.element,
            String(index),
          ),
        )}
      </EditModeProvider>
    </>
  );
}
