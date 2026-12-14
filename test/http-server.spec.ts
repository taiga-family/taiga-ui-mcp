import assert from 'node:assert/strict';
import {type ChildProcessWithoutNullStreams, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer, type IncomingMessage, request} from 'node:http';
import {createServer as createNetServer, type Server as NetServer} from 'node:net';
import {after, before, describe, it} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

// Runs against the build output: `npm test` builds before running the specs
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const DOCS = ['# Taiga UI', '', '# components/Button', '', 'Button docs', ''].join('\n');

const docs = createServer((_req, res) => {
    res.end(DOCS);
});

interface RunningServer {
    child: ChildProcessWithoutNullStreams;
    output(): string;
}

async function listen(
    server: NetServer | ReturnType<typeof createServer>,
): Promise<number> {
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();

    assert.ok(address && typeof address === 'object');

    return address.port;
}

async function freePort(): Promise<number> {
    const probe = createNetServer();
    const port = await listen(probe);

    await new Promise((resolve) => {
        probe.close(resolve);
    });

    return port;
}

function startServer(port: number, docsPort: number): RunningServer {
    const child = spawn(process.execPath, [
        ENTRY,
        '--transport',
        'http',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        `--source-url=http://127.0.0.1:${docsPort}/llms-full.txt`,
    ]);

    let output = '';

    child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
    });

    return {child, output: () => output};
}

async function waitForHealth(port: number): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/health`);

            if (response.ok) {
                return;
            }
        } catch {
            // not listening yet
        }

        await sleep(100);
    }

    assert.fail('server did not become healthy');
}

async function readBody(response: IncomingMessage): Promise<string> {
    let body = '';

    for await (const chunk of response) {
        body += String(chunk);
    }

    return body;
}

describe('HTTP server lifecycle', () => {
    let docsPort = 0;

    before(async () => {
        docsPort = await listen(docs);
    });

    after(() => {
        docs.close();
    });

    it('exits with a clear error when the port is taken', {timeout: 20_000}, async () => {
        const blocker = createNetServer();
        const port = await listen(blocker);
        const {child, output} = startServer(port, docsPort);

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
        'lets an in-flight request finish on SIGTERM, then exits with 0',
        {timeout: 20_000},
        async () => {
            const port = await freePort();
            const {child} = startServer(port, docsPort);

            try {
                await waitForHealth(port);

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
