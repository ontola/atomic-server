import type { TemplateDefinition } from './model';
import { eventStarter } from './starters/event';
import { freelancerStarter } from './starters/freelancer';
import { householdStarter } from './starters/household';
import { studentStarter } from './starters/student';
import { teamStarter } from './starters/team';

/** What an empty drive offers, in the language the app is in right now. */
export const starterTemplates = (): TemplateDefinition[] => [
  studentStarter(),
  householdStarter(),
  freelancerStarter(),
  teamStarter(),
  eventStarter(),
];
