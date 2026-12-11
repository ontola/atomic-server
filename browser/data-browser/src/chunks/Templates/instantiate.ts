// @wc-ignore-file
import {
  canvas,
  core,
  dataBrowser,
  enableLoro,
  type Store,
  type Resource,
} from '@tomic/react';
import { TABLE_TEMPLATES } from '@tomic/table-page/TablePage/tableTemplates';
import { instantiateTableTemplate } from './instantiateTable';
import { addToOntology, driveOntology } from '../../hooks/useAddToOntology';

import type { TemplatePlan } from './model';

export interface TemplateInstance {
  release: TemplatePlan['release'];
  root: string;
  subjects: Record<string, string>;
}
type Json = { type: string; [k: string]: unknown };

/**
 * Document text is one block per line: `# ` heading, `- ` bullet,
 * `- [ ] ` / `- [x] ` task (unchecked / checked), else a paragraph. Inside a line `**bold**` and `{{key}}` (a chip linking to the
 * part with that key) work.
 */
export function textToBlocks(
  text: string,
  subjects: Record<string, string>,
): Json[] {
  const inline = (line: string): Json[] =>
    line
      .split(/(\*\*[^*]+\*\*|\{\{[\w/-]+\}\})/)
      .filter(Boolean)
      .map(piece => {
        const key = piece.match(/^\{\{([\w/-]+)\}\}$/)?.[1];
        if (key && subjects[key])
          return {
            type: 'atomic-data-resource-inline',
            attrs: { subject: subjects[key] },
          };
        if (/^\*\*.+\*\*$/.test(piece))
          return {
            type: 'text',
            text: piece.slice(2, -2),
            marks: [{ type: 'bold' }],
          };

        return { type: 'text', text: piece };
      });
  const blocks: Json[] = [];

  for (const line of text.split('\n')) {
    const task = line.match(/^- \[([ x])\] /);
    const item = line.startsWith('- ');
    const heading = line.startsWith('# ');
    const content = inline(
      task ? line.slice(6) : item || heading ? line.slice(2) : line,
    );

    if (item) {
      const li = task
        ? {
            type: 'taskItem',
            attrs: { checked: task[1] === 'x' },
            content: [{ type: 'paragraph', content }],
          }
        : { type: 'listItem', content: [{ type: 'paragraph', content }] };
      const listType = task ? 'taskList' : 'bulletList';
      const last = blocks[blocks.length - 1];
      if (last?.type === listType) (last.content as Json[]).push(li);
      else blocks.push({ type: listType, content: [li] });
    } else if (heading) {
      blocks.push({ type: 'heading', attrs: { level: 2 }, content });
    } else {
      blocks.push({ type: 'paragraph', content });
    }
  }

  return blocks;
}

/** Uses the same table and document writers as ordinary authoring. No HTTP import. */
export async function instantiateTemplate(
  store: Store,
  plan: TemplatePlan,
  target: { parent: string; drive: string },
): Promise<TemplateInstance> {
  // Reject unsupported plans before any writes, including missing catalog entries.
  for (const part of plan.parts) {
    if (
      part.kind === 'table' &&
      !TABLE_TEMPLATES.some(t => t.id === part.catalogId && t.spec)
    ) {
      throw new Error(`Unknown table template: ${part.catalogId}`);
    }
  }

  await enableLoro();
  const subjects: Record<string, string> = {};
  const documents: Array<{ resource: Resource; text: string }> = [];
  const canvases: Resource[] = [];

  for (const part of plan.parts) {
    if (part.kind === 'table') {
      const result = await instantiateTableTemplate(
        store,
        part.catalogId,
        part.name,
        undefined,
        {
          parent: target.parent,
          driveSubject: target.drive,
          addToOntology: async (resource, saveOptions) =>
            addToOntology(
              store,
              target.drive,
              await driveOntology(store, target.drive),
              resource,
              saveOptions,
            ),
        },
        plan.examples,
      );
      subjects[part.key] = result.tableSubject;
    } else if (part.kind === 'canvas') {
      const resource = await store.newResource({
        parent: target.parent,
        isA: canvas.classes.canvas,
        propVals: { [core.properties.name]: part.name },
      });
      canvases.push(resource);
      subjects[part.key] = resource.subject;
    } else if (part.kind === 'document') {
      const resource = await store.newResource({
        parent: target.parent,
        isA: dataBrowser.classes.documentV2,
        // Its ID exists now for links, but the first commit can include the body.
        deferGenesis: true,
        propVals: { [core.properties.name]: part.name },
      });
      documents.push({
        resource,
        text: part.text,
      });
      subjects[part.key] = resource.subject;
    }
  }

  // Every linked canvas and table must be saved before the documents.
  const saveOptions = { localFirst: true };
  await store.saveResources(canvases, saveOptions);

  for (const { resource, text } of documents) {
    if (text) {
      const { applyPatchedJsonToLoroDocCollaborative } =
        await import('../RTE/applyPatchedJsonToLoroDocCollaborative');
      const loroDoc = resource.getLoroDoc();
      if (!loroDoc) throw new Error('Document storage is not ready.');
      await applyPatchedJsonToLoroDocCollaborative({
        store,
        subject: resource.subject,
        loroDoc,
        patchedJson: { type: 'doc', content: textToBlocks(text, subjects) },
      });
    }
  }

  await store.saveResources(
    documents.map(({ resource }) => resource),
    saveOptions,
  );

  return { release: plan.release, root: target.parent, subjects };
}
