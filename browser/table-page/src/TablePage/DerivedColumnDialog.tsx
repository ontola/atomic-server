import { useContext, useEffect, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import {
  Datatype,
  unknownSubject,
  useResource,
  useStore,
  useTitle,
  type Property,
} from '@tomic/react';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { Button } from '@tomic/ui/components/Button';
import { ErrorChip } from '@tomic/resource-ui/components/forms/ErrorChip';
import { useDialogSave } from './helpers/useDialogSave.js';
import Field from '@tomic/resource-ui/components/forms/Field';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import {
  bindFormula,
  chainProblem,
  columnSlugs,
  formulaNames,
  inferValueKind,
  isFormulaProperty,
  toExpression,
  type DerivedColumnSpec,
  type DerivedValueKind,
  type FormulaNames,
} from './derivedColumns.js';
import { useFormulaReady, validateFormula } from './formulaEngine.js';
import { TablePageContext } from './tablePageContext.js';
import { resourceTheme } from '@tomic/resource-ui/theme';

/** The user docs on formulas, linked from the dialog. */
const FORMULA_DOCS = 'https://docs.atomicdata.dev/app/tables.html#formulas';

interface DerivedColumnDialogProps {
  open: boolean;
  bindShow: React.Dispatch<boolean>;
  /** Every property of the row class — the columns a formula can read. */
  classProperties: Property[];
  /** The spec being edited. Absent = creating a new column. */
  editing?: DerivedColumnSpec;
  onSave: (spec: DerivedColumnSpec) => void | Promise<void>;
}

/**
 * Create or edit a computed column: a name and one formula. Columns are named in
 * the formula by the slug of their name (`Last watered` is `last_watered`).
 */
export function DerivedColumnDialog({
  open,
  bindShow,
  classProperties,
  editing,
  onSave,
}: DerivedColumnDialogProps): JSX.Element {
  const [label, setLabel] = useState('');
  const [formula, setFormula] = useState('');
  const [valueKind, setValueKind] = useState<DerivedValueKind>();
  const [dialogProps, show, hide] = useDialog({ bindShow });
  const { busy, error, clearError, submit, cancel } = useDialogSave(hide);
  const [draftId, setDraftId] = useState('');
  const ready = useFormulaReady();
  /** Clicking one fills in the name and the formula; the column names are placeholders to edit. */
  const examples: Array<{
    title: string;
    formula: string;
    valueKind?: DerivedValueKind;
  }> = [
    {
      title: 'Live duration',
      formula: 'coalesce(end, now()) - start',
      valueKind: 'duration',
    },
    { title: 'Time between', formula: 'end - start', valueKind: 'duration' },
    {
      title: 'Days since',
      formula: 'days(now() - last_contact)',
      valueKind: 'days',
    },
    { title: 'Total', formula: 'quantity * price' },
    {
      title: 'Next due',
      formula: 'addDays(last_done, every_days)',
      valueKind: 'date',
    },
    {
      title: 'Days until next birthday',
      formula: 'daysUntilAnniversary(birthday)',
    },
    {
      title: 'Birthday soon',
      formula: 'daysUntilAnniversary(birthday) <= 14',
      valueKind: 'boolean',
    },
  ];

  const store = useStore();
  const { tableClassSubject, derivedColumns } = useContext(TablePageContext);
  const others = derivedColumns.filter(spec => spec.id !== draftId);
  const othersKey = others.map(spec => `${spec.id}:${spec.label}`).join('\n');
  // Without the names reached through references and the other computed
  // columns (loading, or no table around this dialog), the row's own columns.
  const [named, setNamed] = useState<FormulaNames>();

  useEffect(() => {
    if (!open || tableClassSubject === unknownSubject) {
      return;
    }

    let current = true;

    formulaNames(store, tableClassSubject, classProperties, others).then(
      result => current && setNamed(result),
      () => undefined,
    );

    return () => {
      current = false;
    };
  }, [open, store, tableClassSubject, classProperties, othersKey]);

  // The column itself is a name too, last, so using it reads as a loop rather
  // than as an unknown column.
  const slugs = columnSlugs([
    ...Object.entries(
      named?.names ??
        columnSlugs(
          classProperties
            .filter(isFormulaProperty)
            .map(property => [property.shortname, property.subject]),
        ),
    ),
    [label.trim() || 'column', { column: draftId }],
  ]);

  // Reset to the spec being edited (or a fresh one) every time it opens, so a
  // cancelled edit doesn't leak into the next one.
  useEffect(() => {
    if (!open) {
      return;
    }

    setDraftId(editing?.id ?? crypto.randomUUID());
    clearError();
    setLabel(editing?.label ?? '');
    // A column stored with generated names (`v0`) is shown by its columns' slugs.
    const slugOf = Object.fromEntries(
      Object.entries(slugs).flatMap(([slug, binding]) =>
        typeof binding === 'string' ? [[binding, slug]] : [],
      ),
    );
    setFormula(
      (editing?.formula ?? '').replace(/\b[A-Za-z_]\w*\b/g, name => {
        const binding = editing?.vars[name];

        return (typeof binding === 'string' && slugOf[binding]) || name;
      }),
    );
    setValueKind(editing?.valueKind);
    show();
  }, [open]);

  // The hint: the row's columns, those one link away, and the other computed
  // columns. Deeper paths bind too, but would make the list unreadable.
  const usable = Object.entries(slugs)
    .filter(
      ([name, binding]) =>
        (!name.includes('.') || named?.reachable.includes(name)) &&
        !(
          typeof binding === 'object' &&
          'column' in binding &&
          binding.column === draftId
        ),
    )
    .map(([name]) => name)
    .join(', ');
  const { vars, unknown } = bindFormula(formula, slugs);
  const [[missing, suggestion] = []] = unknown;
  const readsInstants = Object.values(vars).every(
    binding =>
      typeof binding === 'string' &&
      [Datatype.TIMESTAMP, Datatype.DATE].includes(
        classProperties.find(p => p.subject === binding)?.datatype as Datatype,
      ),
  );
  const shownAs =
    inferValueKind(formula, readsInstants && Object.keys(vars).length > 0) ??
    valueKind;

  // The spec this dialog would save, with the view's other computed columns,
  // so a chain is checked the way the store will evaluate it.
  const draft: DerivedColumnSpec = {
    id: draftId,
    label: label.trim(),
    formula,
    vars,
  };
  const expression = toExpression(draft, others);
  const problem = missing
    ? `There is no column "${missing}".${suggestion ? ` Did you mean "${suggestion}"?` : ''}`
    : (chainProblem(draft, others) ??
      (ready && expression && validateFormula(expression)));
  const valid =
    ready && formula.trim() !== '' && label.trim() !== '' && problem === null;

  // Nothing in the DOM while closed. Every derived column's heading mounts one
  // of these, and each renders a form — so a closed one must not be there at
  // all. `open` only flips false once the close animation has finished
  // (`bindShow`), so this doesn't cut it short.
  if (!open) {
    return <></>;
  }

  return (
    <Dialog
      {...dialogProps}
      aria-busy={busy}
      disableLightDismiss={busy}
      onClose={cancel}
    >
      <DialogTitle>
        <h1>{editing ? 'Edit computed column' : 'New computed column'}</h1>
      </DialogTitle>
      <DialogContent inert={busy}>
        <Field label='Name'>
          <InputWrapper>
            <InputStyled
              value={label}
              data-testid='derived-label'
              placeholder='Duration'
              onChange={e => setLabel(e.currentTarget.value)}
            />
          </InputWrapper>
        </Field>
        <Field
          label='Formula'
          helper={`Combine columns with + - * / and functions: now(), coalesce(a, b), days(ms), addDays(date, n), daysUntilAnniversary(date), min, max, if(test, a, b). Dates are milliseconds, a missing value leaves the cell empty, and 1/2 is 0 (write 1.0/2). Columns you can use: ${
            usable || 'none yet'
          }.`}
          helperAlwaysVisible
          error={problem ? new Error(problem) : undefined}
        >
          <InputWrapper>
            <InputStyled
              value={formula}
              data-testid='derived-formula'
              placeholder='coalesce(end, now()) - start'
              spellCheck={false}
              onChange={e => setFormula(e.currentTarget.value)}
            />
          </InputWrapper>
        </Field>
        <Help>
          Read a column through a link with a dot, like{' '}
          <code>project.rate</code>, or use another computed column by its name.
          <HelpLink href={FORMULA_DOCS} target='_blank' rel='noreferrer'>
            How formulas work
          </HelpLink>
        </Help>
        <Examples>
          {examples.map(example => (
            <Button
              key={example.title}
              subtle
              type='button'
              data-testid='derived-example'
              onClick={() => {
                setFormula(example.formula);
                setValueKind(example.valueKind);
                setLabel(current => current || example.title);
              }}
            >
              {example.title}
            </Button>
          ))}
        </Examples>
        {error && <ErrorChip role='alert'>{error}</ErrorChip>}
      </DialogContent>
      <DialogActions>
        <Button subtle disabled={busy} onClick={cancel}>
          Cancel
        </Button>
        <Button
          disabled={busy || !valid}
          data-testid='derived-save'
          onClick={() =>
            submit(() =>
              onSave({
                // An edited column keeps its id, so its stored width and position
                // survive.
                id: draftId,
                label: label.trim(),
                formula,
                vars,
                ...(editing?.width ? { width: editing.width } : {}),
                ...(shownAs ? { valueKind: shownAs } : {}),
              }),
            )
          }
        >
          {editing ? 'Save' : 'Add column'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** Labels a column by its human title, the way the column menus do. */
export function PropertyOption({
  property,
}: {
  property: Property;
}): JSX.Element {
  const resource = useResource(property.subject);
  const [title] = useTitle(resource);

  return (
    <option value={property.subject}>{title || property.shortname}</option>
  );
}

const Help = styled.p`
  margin: 0 0 0.5rem;
  font-size: 0.9em;
  color: ${p => resourceTheme(p.theme).colors.textLight};
`;

const HelpLink = styled.a`
  margin-inline-start: 0.5ch;
`;

const Examples = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
`;
