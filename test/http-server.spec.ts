import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer, get, type IncomingMessage, request} from 'node:http';
import {createServer as createNetServer} from 'node:net';
import {after, before, describe, it} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

import {freePort, listen, startHttpServer, waitForProbe} from './http-harness.js';

const DOCS = ['# Taiga UI', '', '# components/Button', '', 'Button docs', ''].join('\n');

const docs = createServer((_req, res) => {
    res.end(DOCS);
});

const brokenDocs = createServer((_req, res) => {
    res.writeHead(503);
    res.end();
});

async function readBody(response: IncomingMessage): Promise<string> {
    let body = '';

    for await (const chunk of response) {
        body += String(chunk);
    }

    return body;
}

describe('HTTP server lifecycle', () => {
    let docsUrl = '';
    let brokenDocsUrl = '';

    before(async () => {
        docsUrl = `http://127.0.0.1:${await listen(docs)}/llms-full.txt`;
        brokenDocsUrl = `http://127.0.0.1:${await listen(brokenDocs)}/llms-full.txt`;
    });

    after(() => {
        docs.close();
        brokenDocs.close();
    });

    it('exits with a clear error when the port is taken', {timeout: 20_000}, async () => {
        const blocker = createNetServer();
        const port = await listen(blocker);
        const {child, output} = startHttpServer(port, docsUrl);

        try {
            const [code] = await once(child, 'exit');

            assert.equal(code, 1);
            assert.match(output(), /HTTP server error: listen EADDRINUSE/);
            assert.doesNotMatch(output(), /listening on/);
        } finally {
            blocker.close();
        }
    });

    it(
        'is live but not ready while the docs cannot be loaded',
        {timeout: 20_000},
        async () => {
            const {child, port} = startHttpServer(await freePort(), brokenDocsUrl);

            try {
                await waitForProbe(port, '/health');

                const ready = await fetch(`http://127.0.0.1:${port}/ready`);

                assert.equal(ready.status, 503);
            } finally {
                child.kill('SIGKILL');
            }
        },
    );

    it(
        'becomes ready once the docs are loaded and keeps idle connections for 65 s',
        {timeout: 20_000},
        async () => {
            const {child, port} = startHttpServer(await freePort(), docsUrl);

            try {
                await waitForProbe(port, '/ready');

                const [response] = (await once(
                    get(`http://127.0.0.1:${port}/health`),
                    'response',
                )) as [IncomingMessage];

                await readBody(response);

                assert.equal(response.headers['keep-alive'], 'timeout=65');
            } finally {
                child.kill('SIGKILL');
            }
        },
    );

    it('logs rejected MCP requests', {timeout: 20_000}, async () => {
        const {child, port, output} = startHttpServer(await freePort(), docsUrl);

        try {
            await waitForProbe(port, '/health');

            const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'text/plain',
                    Accept: 'application/json, text/event-stream',
                },
                body: '{}',
            });

            assert.equal(response.status, 415);
            await sleep(200);
            assert.match(output(), /MCP request failed: Error: Unsupported Media Type/);
        } finally {
            child.kill('SIGKILL');
        }
    });

    it(
        'lets an in-flight request finish on SIGTERM, then exits with 0',
        {timeout: 20_000},
        async () => {
            const {child, port} = startHttpServer(await freePort(), docsUrl);

            try {
                await waitForProbe(port, '/ready');

                const body = JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: {name: 'get_list_components', arguments: {query: 'button'}},
                });

                const req = request({
                    host: '127.0.0.1',
                    port,
                    path: '/mcp',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json, text/event-stream',
                        'MCP-Protocol-Version': '2025-06-18',
                        'Content-Length': Buffer.byteLength(body),
                    },
                });

                const responded = once(req, 'response');

                // The request is in flight (body still uploading) when the signal arrives
                req.write(body.slice(0, 10));
                await sleep(200);
                child.kill('SIGTERM');
                await sleep(300);
                req.end(body.slice(10));

                const [response] = (await responded) as [IncomingMessage];

                assert.equal(response.statusCode, 200);
                assert.match(await readBody(response), /"items"/);

                const answeredAt = Date.now();
                const [code] = await once(child, 'exit');

                assert.equal(code, 0);
                // Exits right after the last response, not at the end of the grace period
                assert.ok(Date.now() - answeredAt < 3_000);
            } finally {
                child.kill('SIGKILL');
            }
        },
    );
});
