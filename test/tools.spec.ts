import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {after, before, describe, it} from 'node:test';

import {
    freePort,
    listen,
    rpc,
    type RunningServer,
    startHttpServer,
    waitForProbe,
} from './http-harness.js';

// Minimal docs without a Migration Guide section
const DOCS = [
    '# Taiga UI',
    '',
    '# components/Button',
    '',
    'Button docs',
    '',
    '# components/Input',
    '',
    'Input docs',
    '',
].join('\n');

const docs = createServer((_req, res) => {
    res.end(DOCS);
});

async function callTool(
    server: RunningServer,
    name: string,
    args: Record<string, unknown>,
): Promise<{isError: boolean; text: string}> {
    const {message} = await rpc(server.port, 'tools/call', {name, arguments: args});

    return {
        isError: message.result?.isError === true,
        text: message.result?.content?.[0]?.text ?? '',
    };
}

describe('tools over HTTP', () => {
    let server: RunningServer;

    before(async () => {
        const docsPort = await listen(docs);

        server = startHttpServer(
            await freePort(),
            `http://127.0.0.1:${docsPort}/llms-full.txt`,
        );

        await waitForProbe(server.port, '/ready');
    });

    after(() => {
        server.child.kill('SIGKILL');
        docs.close();
    });

    it('publishes tool schemas without a `$schema` dialect declaration', async () => {
        const {text, message} = await rpc(server.port, 'tools/list');

        assert.equal(message.result?.tools?.length, 4);
        assert.doesNotMatch(text, /\$schema/);
    });

    it('answers up to 20 names per call', async () => {
        const {isError, text} = await callTool(server, 'get_component_example', {
            names: Array.from({length: 20}, () => 'Button'),
        });

        assert.equal(isError, false);
        assert.match(text, /"matched": 20/);
    });

    it('rejects more than 20 names', async () => {
        const {isError, text} = await callTool(server, 'get_component_example', {
            names: Array.from({length: 21}, () => 'Button'),
        });

        assert.equal(isError, true);
        assert.match(text, /Input validation error/);
    });

    it('rejects overly long names and queries', async () => {
        const name = await callTool(server, 'get_component_example', {
            names: ['B'.repeat(101)],
        });

        const query = await callTool(server, 'get_list_components', {
            query: 'q'.repeat(101),
        });

        assert.equal(name.isError, true);
        assert.equal(query.isError, true);
    });

    it('reports a missing Migration Guide as a tool error', async () => {
        const {isError, text} = await callTool(server, 'get_migration_guide', {});

        assert.equal(isError, true);
        assert.match(text, /Migration Guide is not available/);
    });
});
