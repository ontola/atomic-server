// @wc-ignore-file

/** After this many a model is only pressing the same buttons again. */
const MOST_OF_SAME_CODE = 5;
/** After this many it is repairing the wrong place. */
const MOST_OF_SAME_STEP = 3;

interface Failures {
  /** Since the code last changed. */
  ofCode: number;
  /** The step that failed, and how often in a row, whatever the code. */
  step?: string;
  ofStep: number;
}

/** Says when a model tries the same thing again and again. */
export class FailedTries {
  private apps = new Map<string, Failures>();

  /** The code is new: the same steps may do something else now. */
  public changed(app: string): void {
    const failures = this.apps.get(app);
    if (failures) failures.ofCode = 0;
  }

  public passed(app: string): void {
    this.apps.delete(app);
  }

  /** What to add to the report of a try that failed. `steps`: of the report. */
  public failed(app: string, steps: string[]): Record<string, string> {
    const {
      ofCode,
      step: last,
      ofStep,
    } = this.apps.get(app) ?? {
      ofCode: 0,
      ofStep: 0,
    };
    const step = failedStep(steps);

    const now: Failures = {
      ofCode: ofCode + 1,
      step,
      ofStep: step !== undefined && step === last ? ofStep + 1 : 1,
    };
    this.apps.set(app, now);

    return {
      ...(now.ofStep >= MOST_OF_SAME_STEP
        ? {
            stuck: `\`${step}\` failed ${now.ofStep} times in a row. Look somewhere else than so far: put console.log at the start of each function that leads to it and try again. The result shows what is logged, so also which code never runs.`,
          }
        : {}),
      ...(now.ofCode >= MOST_OF_SAME_CODE
        ? {
            next: `This is failed try ${now.ofCode} of the same code. Trying again will not change that. Change the app with update_app, or stop and tell the user what does not work.`,
          }
        : {}),
    };
  }
}

/** The first step that did not do or show what it should, without its number:
 *  a step can come before it. */
const failedStep = (steps: string[]): string | undefined =>
  steps
    .map(line => /^\d+\. (.+?): (?:NOT there|not done)/.exec(line)?.[1])
    .find(Boolean);
