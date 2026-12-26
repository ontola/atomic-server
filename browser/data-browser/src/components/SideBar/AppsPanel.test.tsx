// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { appPanelSubjects } from '@chunks/AppPage/useDriveApps';

describe('appPanelSubjects', () => {
  it('lists drive apps before installations, once each', () => {
    expect(appPanelSubjects(['a', 'b'], ['c', 'a'])).toEqual(['a', 'b', 'c']);
  });
});
