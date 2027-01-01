// @wc-ignore-file
import { asSchema, tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { brief, leanSchemas } from './briefSchema';

const schema = z.object({
  table: z.string().describe('Which table.'),
  views: z
    .array(
      z.object({
        name: z.string().describe('What it is called.'),
        description: z.string().optional().describe('A line about it.'),
        rows: z.number().int().optional(),
      }),
    )
    .optional(),
  options: z.object({ min: z.number().describe('The lowest.') }).optional(),
});

const json = async (of: Parameters<typeof asSchema>[0]) =>
  // oxlint-disable-next-line typescript/no-explicit-any
  (await asSchema(of).jsonSchema) as Record<string, any>;

describe('brief', () => {
  it('leaves the fields of a parameter without their descriptions', async () => {
    const { properties } = await json(
      brief(schema, { bare: { views: 'As in the other tool.' } }),
    );

    expect(properties.views.description).toBe('As in the other tool.');
    expect(Object.keys(properties.views.items.properties)).toEqual([
      'name',
      'description',
      'rows',
    ]);
    expect(properties.views.items.properties.name).toEqual({ type: 'string' });
    expect(properties.table.description).toBe('Which table.');
  });

  it('reaches a parameter in a list', async () => {
    const { properties } = await json(
      brief(schema, { bare: { 'views.name': 'Its name.' } }),
    );

    expect(properties.views.items.properties.name.description).toBe(
      'Its name.',
    );
  });

  it('can leave only where the parameter is explained', async () => {
    const { properties } = await json(
      brief(schema, { sameAs: { options: 'As in make.', views: 'Those.' } }),
    );

    expect(properties.options).toEqual({
      type: 'object',
      additionalProperties: {},
      description: 'As in make.',
    });
    expect(properties.views).toEqual({
      type: 'array',
      items: { type: 'object', additionalProperties: {} },
      description: 'Those.',
    });
  });

  it('still checks what a model gives against the whole schema', async () => {
    const { validate } = asSchema(
      brief(schema, { sameAs: { options: 'As in make.' } }),
    );

    expect(await validate!({ table: 't', options: { min: 1 } })).toMatchObject({
      success: true,
    });
    const wrong = await validate!({ table: 't', options: { min: 'low' } });
    expect(wrong.success).toBe(false);
    expect(String((wrong as { error: Error }).error)).toContain('min');
  });

  it('refuses a parameter that is not there', () => {
    expect(
      () => asSchema(brief(schema, { bare: { colums: 'x' } })).jsonSchema,
    ).toThrow('colums');
  });
});

describe('leanSchemas', () => {
  it('leaves out what a model has no use for, and nothing else', async () => {
    const tools = leanSchemas({
      make: tool({ description: 'Makes.', inputSchema: schema }),
      named: tool({
        inputSchema: z.object({
          propertyNames: z.string(),
          any: z.record(z.string(), z.unknown()),
        }),
      }),
    });
    const made = await json(tools.make.inputSchema);
    const text = JSON.stringify(made);

    expect(tools.make.description).toBe('Makes.');
    expect(text).not.toMatch(/\$schema|additionalProperties|9007199254740991/);
    expect(made.required).toEqual(['table']);
    expect(made.properties.views.items.properties.rows.type).toBe('integer');
    // A parameter may have the name of a keyword.
    expect(
      (await json(tools.named.inputSchema)).properties.propertyNames,
    ).toEqual({ type: 'string' });
    expect(
      (await asSchema(tools.make.inputSchema).validate!({ views: [] })).success,
    ).toBe(false);
  });
});
