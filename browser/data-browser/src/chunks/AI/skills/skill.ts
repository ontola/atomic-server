// @wc-ignore-file
import { tool } from 'ai';
import { z } from 'zod';
import { setLocalStorageValue } from '@tomic/resource-ui/hooks/useLocalStorage';
import { agentSettingKey, useAgentSetting } from '@helpers/agentSettings';

import { TOOL_NAMES } from '../useAtomicTools';
import tablesSkillContent from './tables/SKILL.md?raw';
import creatingTablesContent from './tables/references/creating-tables.md?raw';
import tableFormulasContent from './table-formulas/SKILL.md?raw';
import skillCreationContent from './skill-creation/SKILL.md?raw';
import pluginsSkillContent from './plugins/SKILL.md?raw';
import ontologiesSkillContent from './ontologies/SKILL.md?raw';

import { stringToSlug } from '@tomic/resource-ui/helpers/stringToSlug';

export interface AgentSkillMeta {
  id: string;
  name: string;
  description: string;
  disabled?: boolean;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string[];
}

export interface AgentSkillReference {
  path: string;
  content: string;
}

export interface AgentSkill {
  meta: AgentSkillMeta;
  content: string;
  references: AgentSkillReference[];
}

const SKILLS_SETTING = 'atomic.ai.user-skills';

/** For the tools, which run outside React. */
const skillsKey = () =>
  agentSettingKey(SKILLS_SETTING, window.store?.getAgent()?.subject);

export const atomicSkills: AgentSkill[] = [
  {
    meta: {
      id: 'atomic.skills.tables',
      name: 'table-resources',
      description:
        'Use this when you need to create or modify a [table](https://atomicdata.dev/classes/Table) resource or add/remove data from a table.',
    },
    content: tablesSkillContent,
    references: [
      {
        path: '/creating-tables',
        content: creatingTablesContent,
      },
    ],
  },
  {
    meta: {
      id: 'atomic.skills.table-formulas',
      name: 'table-formulas',
      description:
        'Use this when someone asks for a computed column on a table: a duration, days since, an amount, a next-due date, or a yes/no flag like "birthday within two weeks". It documents the formula language.',
    },
    content: tableFormulasContent,
    references: [],
  },
  {
    meta: {
      id: 'atomic.skills.plugins',
      name: 'plugins',
      description:
        'Read this before you write or change a plugin or an automation: how its code works, secrets, integrations and what the user has to approve.',
    },
    content: pluginsSkillContent,
    references: [],
  },
  {
    meta: {
      id: 'atomic.skills.skill-creation',
      name: 'skill-creation',
      description:
        'Use this the user asks you to create a new skill. This is not needed to use other skills.',
    },
    content: skillCreationContent,
    references: [],
  },
  {
    meta: {
      id: 'atomic.skills.ontologies',
      name: 'ontology-resources',
      description:
        'Use this skill when you need to build schemas, it contains instructions on how ontologies work and what steps are needed to create them.',
    },
    content: ontologiesSkillContent,
    references: [],
  },
];

function formatSkillsMeta(skills: AgentSkill[]): string {
  return skills
    .map(skill => `- ${skill.meta.name}: ${skill.meta.description}`)
    .join('\n');
}

export const getSkillsSystemPromptPart = () => {
  const allSkills = getAllEnabledSkills();

  return `
Skills, which \`read_skill\` reads by their name:
${formatSkillsMeta(allSkills)}
`;
};

function getUserSkills(): AgentSkill[] {
  try {
    const data = localStorage.getItem(skillsKey());

    if (data) {
      return JSON.parse(data);
    }
  } catch (e) {
    console.error('Failed to parse user skills from localStorage', e);
  }

  return [];
}

export function getAllEnabledSkills(): AgentSkill[] {
  return [...atomicSkills, ...getUserSkills()].filter(s => !s.meta.disabled);
}

export function getAllSkills(): AgentSkill[] {
  return [...getUserSkills(), ...atomicSkills];
}

export function findSkillByName(name: string): AgentSkill | undefined {
  const trimmed = name.trim();

  return getAllEnabledSkills().find(s => s.meta.name === trimmed);
}

function isBundledSkillName(normalizedName: string): boolean {
  return atomicSkills.some(s => s.meta.name === normalizedName);
}

function generateUserSkillId(): string {
  return `user-skill.${crypto.randomUUID()}`;
}

function persistUserSkills(skills: AgentSkill[]): void {
  setLocalStorageValue(skillsKey(), skills);
}

export const useSkillsConfig = () => {
  const [userSkills, setUserSkills] = useAgentSetting<AgentSkill[]>(
    SKILLS_SETTING,
    [],
  );

  const saveUserSkills = (newSkills: AgentSkill[]) => {
    setUserSkills(newSkills);
  };

  return {
    userSkills,
    saveUserSkills,
  };
};

/** Normalize reference paths for matching (slashes, trim, leading ./). */
function normalizeSkillReferencePath(path: string): string {
  return path
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/** Tools for reading bundled skills and their references */
export const skillTools = {
  [TOOL_NAMES.READ_SKILL]: tool({
    description: 'Read a skill from the list of skills.',
    inputSchema: z.object({
      name: z.string().min(1).describe('Its name, as in the list.'),
    }),
    execute: async ({ name }: { name: string }) => {
      const found = findSkillByName(name);

      if (!found) {
        return {
          error: `No skill named "${name.trim()}". Use a name from the skills list.`,
        };
      }

      return {
        name: found.meta.name,
        content: found.content,
      };
    },
    strict: true,
  }),
  [TOOL_NAMES.READ_SKILL_REFERENCE]: tool({
    description:
      'Read an extra file of a skill. The skill itself, which you read first, names its files.',
    inputSchema: z.object({
      skillName: z.string().min(1).describe('Its name, as in the list.'),
      path: z
        .string()
        .min(1)
        .describe('Its path, as the skill gives it, e.g. /example.json.'),
    }),
    execute: async ({ skillName, path }) => {
      const found = findSkillByName(skillName);

      if (!found) {
        return {
          error: `No skill named "${skillName.trim()}". Use a name from the skills list.`,
        };
      }

      const normalized = normalizeSkillReferencePath(path);
      const ref = found.references.find(
        r => normalizeSkillReferencePath(r.path) === normalized,
      );

      if (!ref) {
        const available = found.references.map(r => r.path);

        return {
          error:
            available.length === 0
              ? `Skill "${found.meta.name}" has no bundled references.`
              : `No reference path "${path.trim()}" for skill "${found.meta.name}". Available paths: ${available.join(', ')}`,
        };
      }

      return {
        skillName: found.meta.name,
        path: ref.path,
        content: ref.content,
      };
    },
    strict: true,
  }),
  [TOOL_NAMES.CREATE_SKILL]: tool({
    description:
      'Create a skill, or change one of the user. Only when the user asks for a skill.',
    inputSchema: z.object({
      name: z.string().nonempty().describe('What the user and you know it by.'),
      description: z.string().nonempty().describe('In short, when to use it.'),
      content: z.string().nonempty().describe('The instructions, in Markdown.'),
      references: z
        .array(
          z.object({
            path: z.string(),
            content: z.string(),
          }),
        )
        .optional()
        .describe('Extra files, which the content names by their path.'),
      override: z
        .boolean()
        .optional()
        .describe(
          'Replace the skill of the user with this name. Without it, the name has to be free.',
        ),
    }),
    execute: async ({ name, description, content, references, override }) => {
      const normalizedName = stringToSlug(name);

      if (!normalizedName) {
        return { error: 'Skill name cannot be empty.' };
      }

      const userSkills = getUserSkills();
      const userIndex = userSkills.findIndex(
        s => s.meta.name === normalizedName,
      );

      if (override === true) {
        if (isBundledSkillName(normalizedName)) {
          return {
            error: `Cannot override bundled skill "${normalizedName}".`,
          };
        }

        if (userIndex === -1) {
          return {
            error: `No user skill named "${normalizedName}" to update. Omit override to create a new skill.`,
          };
        }

        const prev = userSkills[userIndex];
        const updated: AgentSkill = {
          meta: {
            ...prev.meta,
            name: normalizedName,
            description: description.trim(),
          },
          content,
          references: references ?? [],
        };
        const next = [...userSkills];
        next[userIndex] = updated;
        persistUserSkills(next);

        return {
          id: updated.meta.id,
          name: updated.meta.name,
          message: `Skill "${updated.meta.name}" was updated and saved.`,
        };
      }

      if (findSkillByName(normalizedName)) {
        return {
          error: `A skill named "${normalizedName}" already exists. Pass override: true to replace a user skill, or choose a different name.`,
        };
      }

      const newSkill: AgentSkill = {
        meta: {
          id: generateUserSkillId(),
          name: normalizedName,
          description: description.trim(),
        },
        content,
        references: references ?? [],
      };

      const next = [...userSkills, newSkill];
      persistUserSkills(next);

      return {
        id: newSkill.meta.id,
        name: newSkill.meta.name,
        message: `Skill "${newSkill.meta.name}" was created and saved.`,
      };
    },
    strict: true,
  }),
};
