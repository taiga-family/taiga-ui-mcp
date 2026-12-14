import {z} from 'zod';

/**
 * `z.object()` for tool input/output schemas, published without the root `$schema` keyword.
 *
 * The SDK converts schemas to JSON Schema 2020-12 and declares that dialect via `$schema`.
 * Clients that compile tool schemas with a draft-07 validator (for example Gemini CLI before
 * 0.28) cannot resolve the 2020-12 meta-schema and reject every call. These schemas use no
 * 2020-12-only keywords, so leaving the dialect undeclared keeps them valid for every client.
 */
export function toolSchema<Shape extends z.ZodRawShape>(
    shape: Shape,
): z.ZodObject<Shape> {
    return z.object(shape).meta({$schema: undefined});
}
