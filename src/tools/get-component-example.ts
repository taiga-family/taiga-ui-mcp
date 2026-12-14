import {type McpServer} from '@modelcontextprotocol/server';
import {z} from 'zod';

import {ensureSourceLoaded} from '../server/fetch.js';
import {buildQueryResults} from '../utils/query-results.js';
import {toolSchema} from './tool-schema.js';

// Every match returns a whole documentation section: bound the work and the response per call
const MAX_NAMES = 20;
const MAX_NAME_LENGTH = 100;

export function registerGetComponentExampleTool(server: McpServer): void {
    server.registerTool(
        'get_component_example',
        {
            title: 'Get Component Example',
            description: `Return section-related content snippets (formerly examples) for specified documentation section name(s). The presence of id indicates a successful match. Accepts up to ${MAX_NAMES} names per call.`,
            inputSchema: toolSchema({
                names: z
                    .array(z.string().min(2).max(MAX_NAME_LENGTH))
                    .min(1)
                    .max(MAX_NAMES),
            }),
            outputSchema: toolSchema({
                results: z.array(
                    z.object({
                        query: z.string(),
                        id: z.string().optional(),
                        package: z.string().nullable().optional(),
                        type: z.string().nullable().optional(),
                        version: z.string().nullable().optional(),
                        suggestions: z.array(z.string()).optional(),
                        content: z.array(z.string()).optional(),
                    }),
                ),
                matched: z.number(),
            }),
        },
        async ({names}: {names: string[]}) => {
            if (!names.length) {
                const output = {error: 'Provide at least one name in names array.'};

                return {
                    content: [{type: 'text', text: JSON.stringify(output, null, 2)}],
                    structuredContent: output,
                };
            }

            await ensureSourceLoaded();

            const {results, matches} = buildQueryResults(names);
            const output = {results, matched: matches};

            return {
                content: [{type: 'text', text: JSON.stringify(output, null, 2)}],
                structuredContent: output,
            };
        },
    );
}
