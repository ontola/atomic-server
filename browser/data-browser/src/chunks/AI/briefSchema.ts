// @wc-ignore-file
import { asSchema, jsonSchema, type Schema, type ToolSet } from 'ai';
import type { z } from 'zod';

type Json = Record<string, unknown>;

/** What a tool takes where another tool already explains it, by the path of
 *  the parameter: `blocks.button`, through lists as well. */
interface Explained {
  /** Its fields stay, without their descriptions. The text says where those are. */
  bare?: Record<string, string>;
  /** The text is all that is left: which tool has the same parameter. */
  sameAs?: Record<string, string>;
}

/**
 * A schema that a model reads without the parts that another tool explains.
 * Every tool goes along with every request, so one explanation is enough. What
 * is accepted, and what is said about a mistake, is that of the whole schema.
 */
export function brief<T extends z.ZodType>(
  schema: T,
  { bare = {}, sameAs = {} }: Explained,
): Schema<z.output<T>> {
  const whole = asSchema(schema);

  return jsonSchema<z.output<T>>(
    () => {
      const json = structuredClone(whole.jsonSchema) as Json;

      for (const [path, description] of Object.entries(bare)) {
        const { of, name } = parameterAt(json, path);
        of[name] = { ...(withoutDescriptions(of[name]) as Json), description };
      }

      for (const [path, description] of Object.entries(sameAs)) {
        const { of, name } = parameterAt(json, path);
        const { type, items } = of[name] as Json;
        const anything = { type: 'object', additionalProperties: {} };
        of[name] = {
          ...(type === 'array' && items ? { type, items: anything } : anything),
          description,
        };
      }

      return json as never;
    },
    { validate: whole.validate as Schema<z.output<T>>['validate'] },
  );
}

function parameterAt(json: Json, path: string): { of: Json; name: string } {
  const names = path.split('.');
  const name = names.pop()!;
  const inside = names.reduce((at, each) => {
    const found = (at.properties as Json)[each] as Json;

    return (found.items as Json | undefined) ?? found;
  }, json);
  const of = inside.properties as Json;
  if (!of?.[name]) throw new Error(`No parameter ${path}`);

  return { of, name };
}

/** Not of a parameter that is called `description`. */
function withoutDescriptions(value: unknown, areNames = false): unknown {
  if (Array.isArray(value)) return value.map(each => withoutDescriptions(each));
  if (typeof value !== 'object' || value === null) return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => areNames || key !== 'description')
      .map(([key, own]) => [
        key,
        withoutDescriptions(own, !areNames && key === 'properties'),
      ]),
  );
}

/**
 * The same tools with schemas that say only what a model can use. Which draft
 * of JSON Schema this is, and that a tool takes nothing else, is for providers
 * that hold a model to the schema. Ollama does not, and a local model reads
 * every character of it.
 */
export function leanSchemas(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => {
      const { jsonSchema: whole, validate } = asSchema(tool.inputSchema);

      return [
        name,
        {
          ...tool,
          inputSchema: jsonSchema(
            async () => {
              const { $schema: _, ...json } = (await whole) as Json;

              return lean(json) as never;
            },
            { validate },
          ),
        },
      ];
    }),
  ) as ToolSet;
}

function lean(value: unknown, areNames = false): unknown {
  if (Array.isArray(value)) return value.map(each => lean(each));
  if (typeof value !== 'object' || value === null) return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, own]) =>
          areNames ||
          !(
            (key === 'additionalProperties' &&
              (own === false || JSON.stringify(own) === '{}')) ||
            key === 'propertyNames' ||
            // As far as whole numbers go in JavaScript.
            Math.abs(own as number) === Number.MAX_SAFE_INTEGER
          ),
      )
      .map(([key, own]) => [key, lean(own, !areNames && key === 'properties')]),
  );
}
