# Table formulas

**Status: in progress.** Steps 1 (paths) and 2 (chaining, #1992) shipped;
steps 3 to 6 are open. User docs: `docs/src/app/tables.md#formulas`.

## Goal

Close most of the gap with Grist (formulas through references, rollups, text,
chaining, linked widgets) without scripting in cells. A formula must give the
same answer in browser WASM, on the server and in Flutter, offline, and be safe
to sync, so it stays a small expression language evaluated by `atomic_lib`.

## Main idea

Extend what a *variable* may bind to, not the language. Bindings are property
URLs, so a formula survives a column rename and means the same in another
drive. A binding is a property (today), a path of properties through
references (step 1), another formula (step 2), and later a rollup: a
`QueryFilter` plus an `Aggregate` over the rows that point at this one (step 4).

## Engine

Keep `evalexpr` (about 170 KB of WASM, measured in #2293). CEL (about 2.5 MB,
measured) only later if list macros are really needed, and then lazily loaded.
Rhai, JSONata and Excel-style engines were not chosen (not spiked).

## Steps

- [x] **1. Paths through references.** A `vars` value is a string (one
  property, as before) or `{"path": [p1, p2, ..]}`; a one-element path is
  written as the plain string, so stored views roundtrip unchanged
  (`expression::Binding`). The formula writes a path as a dotted name,
  `project.client.rate`: evalexpr's tokenizer already takes `.` as part of an
  identifier, so no rewriting is needed anywhere. `expression::follow` reads a
  path: every hop but the last must be one reference (`AtomicUrl`, a nested
  subject, or a URL string); a list, a missing value, a resource the store
  lacks or the reader may not read makes it empty. At most 4 properties
  (`MAX_PATH_LEN`, three references), checked in `validate`.
  - *Store (filters, totals, group_by, dashboard stats):* `Db::evaluate_following`
    loads hops with `get_resource_shallow` and checks read rights (cached per
    query) after the sync evaluation; when a hop is refused it evaluates again
    without it. No network fetch.
  - *Cells:* JS follows the path in the JS store (`readPath` in
    `derivedColumns.ts`, the same rules as `follow`) and hands the final value to
    `evaluateFormula`, keyed by the property subjects joined by a space
    (`Binding::path_key`). The cell subscribes to every resource the path passed
    through, so it re-renders when the referenced row changes, and shows empty
    until a referenced row has loaded. The evaluator stays one implementation.
  - *Dialog:* lists `reference.property` one hop deep for reference columns
    whose class is known (`getEffectiveConstraint(..).class`); names further
    hops bind too (`formulaNames`). The assistant gets the same names
    (`pathFormulaNames`).
  - *Known gap:* a store-side filter or total over a path formula re-runs when
    the row or the query membership changes, not when only the referenced
    resource changes. Making it do so needs reverse-reference invalidation of
    query results; follow-up, not cheap.
- [x] **2. Chaining computed columns (#1992).** A view stores a binding
  `{"column": "<id>"}` for another computed column, named in the formula by
  the slug of its label (`_2` suffix rules as for stored columns, stored
  columns first). `toExpression` resolves it into a nested formula binding
  (`Binding::Formula`), so the store evaluates a tree and knows nothing about
  views; Rust caps nesting at `MAX_NESTING`. Self-reference and loops are
  found while resolving (`chainProblem`) and shown in the dialog; the
  assistant tool throws with the same message.
- [ ] **3. Text.** Spike evalexpr's string support (concatenation, comparisons)
  before anything else; results are numbers today.
- [ ] **4. Rollups over incoming references**, as a binding *and* as a column
  kind of its own. Needs #2159. One grouped query per column, with a perf
  budget, not one query per row.
- [ ] **5. Decide on CEL**, only if list macros turn out to be needed.
- [ ] **6. Linked widgets in dashboards.**

## Decisions (Joep, 8 Dec 2026)

- Paths are same-drive only at first; no cross-drive machinery.
- No CEL now.
- Rollups also as their own column kind.
- No Python or other scripting in cells.

## Costs to design in

- Invalidation when a referenced resource changes (cells done, store queries
  open, see step 1).
- Partial data on lazily loaded or unhosted drives: a path reads only what the
  local store has, so a value can be empty until the referenced rows sync.
- Fan-out: a rollup or a deep path multiplies reads per row.
- Determinism: all evaluation lives in `atomic_lib`, one clock per pass.
- The stored format stays additive: older views keep deserializing.
