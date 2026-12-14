import {z} from 'zod';

/**
 * `z.object()` published without `$schema`: clients that validate tool schemas as draft-07
 * (e.g. Gemini CLI < 0.28) reject the 2020-12 dialect the SDK declares.
 */
export function toolSchema<Shape extends z.ZodRawShape>(
    shape: Shape,
): z.ZodObject<Shape> {
    return z.object(shape).meta({$schema: undefined});
}
