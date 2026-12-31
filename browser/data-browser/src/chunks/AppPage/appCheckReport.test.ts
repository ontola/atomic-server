import { describe, expect, it } from 'vitest';
import { appCheckReport } from './appCheckReport';

const renders = {
  verdict: 'renders' as const,
  children: 3,
  shows: '',
  pressed: 0,
  left: 0,
  unsure: [],
  said: [],
  hidden: [],
  disabled: [],
};

/**
 * What the model is told after its app has been run once.
 *
 * The wording is the feature. A model handed a neutral status field will
 * cheerfully report "your app is ready" next to it, so anything short of
 * working has to read as an instruction to keep going.
 */
describe('appCheckReport', () => {
  it('says no more than what was seen when the app worked', () => {
    const report = appCheckReport({
      ...renders,
      shows: 'Schaak Opslaan',
      pressed: 2,
    });

    expect(report.ran).toBe('ok');
    expect(report.shows).toBe('Schaak Opslaan');
    expect(report.checked).toContain('pressing 2 buttons once threw nothing');
    expect(report.checked).toContain('with try_app');
    expect(report.mustFix).toBeUndefined();
  });

  it('does not count what the check could not do against the app', () => {
    const report = appCheckReport({ ...renders, unsure: ['Pressing "Kaart"'] });

    expect(report.ran).toBe('ok');
    expect(report.couldNotTell).toContain('Pressing "Kaart"');
    expect(report.mustFix).toBeUndefined();
  });

  it('says that rows were made up, and what was not saved, as notes', () => {
    const report = appCheckReport({
      ...renders,
      madeUp: ['Mijn planten'],
      asksFor: ['Mijn planten'],
      unsaved: ['"Basis" of "Soep"'],
    });

    expect(report.ran).toBe('ok');
    expect(report.madeUp).toContain('rows of "Mijn planten" are made up');
    expect(report.asksUser).toContain('Writes to "Mijn planten"');
    expect(report.notSaved).toContain('not saved: "Basis" of "Soep"');
    expect(report.mustFix).toBeUndefined();
    expect(
      appCheckReport({ verdict: 'broken', message: 'x', madeUp: ['P'] }).madeUp,
    ).toBeTruthy();
  });

  it('passes on why the app may look bare, as a note', () => {
    const report = appCheckReport({ ...renders, style: 'No class is set.' });

    expect(report.ran).toBe('ok');
    expect(report.style).toBe('No class is set.');
    expect(report.mustFix).toBeUndefined();
  });

  it('names buttons that could not be pressed, as a note', () => {
    const report = appCheckReport({
      ...renders,
      hidden: ['"Bewaar partij"'],
      disabled: ['"Opslaan"', '"Terug"'],
    });

    expect(report.ran).toBe('ok');
    expect(report.mustFix).toBeUndefined();
    expect(report.notPressed).toMatch(
      /^Never shown: "Bewaar partij"\. Always disabled: "Opslaan", "Terug"\. That may be right: use try_app/,
    );
    expect(appCheckReport(renders).notPressed).toBeUndefined();
  });

  it('says which button broke, and asks for a small fix', () => {
    const report = appCheckReport({
      ...renders,
      verdict: 'broken',
      message: 'Pressing "Opslaan" threw: x is not defined',
    });

    expect(report.ran).toBe('failed');
    expect(report.error).toContain('Pressing "Opslaan" threw');
    expect(report.mustFix).toContain('when it was used');
    expect(report.mustFix).toContain('`edits`');
  });

  it('treats an app that drew nothing as unfinished', () => {
    // Not an error: view() resolved. But the user opens it to an empty panel,
    // which is the same experience as a crash and reads as "nothing happened".
    const report = appCheckReport({ ...renders, children: 0 });

    expect(report.ran).toBe('blank');
    expect(report.mustFix).toContain('update_app');
  });

  it('hands back the error and says not to report success', () => {
    const report = appCheckReport({
      verdict: 'broken',
      message: 'store.getDta is not a function',
      stack: 'at view (app.js:12)',
    });

    expect(report.ran).toBe('failed');
    expect(report.error).toContain('getDta');
    expect(report.stack).toContain('app.js:12');
    expect(report.mustFix).toContain('Do not tell the user');
  });

  it('does not call a slow app broken', () => {
    // A timeout means we could not tell. Calling that a failure would send a
    // model rewriting code that works, and the rewrite could be worse.
    const report = appCheckReport({
      verdict: 'unknown',
      message: 'still rendering after 8 seconds',
    });

    expect(report.ran).toBe('unknown');
    expect(report.mustFix).toBeUndefined();
  });
});
