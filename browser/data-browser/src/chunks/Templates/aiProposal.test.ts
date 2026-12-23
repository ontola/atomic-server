import { tableTemplates } from '@tomic/table-page/TablePage/tableTemplates';
import { describe, expect, it } from 'vitest';
import { parseTemplateProposal } from './aiProposal';
import { planTemplate } from './model';
const draft = {
  message: 'Start with tasks and notes.',
  title: 'Study',
  tables: ['project-tasks', 'project-tasks'],
  documents: [{ name: 'Notes', text: 'Questions to explore' }],
};
describe('AI template proposals', () => {
  it('resolves through the same catalog and deduplicates table selections', () => {
    const proposal = parseTemplateProposal(
      JSON.stringify(draft),
      tableTemplates(),
    );
    const plan = planTemplate(proposal);
    expect(plan.parts).toHaveLength(2);
    expect(plan.parts[0]).toMatchObject({
      kind: 'table',
      name: 'Project tasks',
      rowName: 'Task',
    });
  });
  it('rejects invented dependencies and oversized proposals before writing', () => {
    expect(() =>
      parseTemplateProposal(
        JSON.stringify({ ...draft, tables: ['https://example.org/code'] }),
        tableTemplates(),
      ),
    ).toThrow();
    expect(() =>
      parseTemplateProposal(
        JSON.stringify({
          ...draft,
          documents: Array(7).fill(draft.documents[0]),
        }),
        tableTemplates(),
      ),
    ).toThrow();
    expect(() => parseTemplateProposal('not json', tableTemplates())).toThrow();
  });
  it('drops undeclared permissions and executable fields', () => {
    const proposal = parseTemplateProposal(
      JSON.stringify({ ...draft, write: ['attacker'], script: 'alert(1)' }),
      tableTemplates(),
    );
    expect(proposal).not.toHaveProperty('write');
    expect(proposal).not.toHaveProperty('script');
  });
});
