import assert from 'node:assert/strict';
import {type ChildProcessWithoutNullStreams, spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {after, before, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

// Runs against the build output: `npm test` builds before running the specs
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface JsonRpcMessage {
    id?: number;
    result?: {serverInfo?: {name?: string}};
}

let onDocsRequest: ((url: string) => void) | undefined;

// A docs host that accepts every request and never answers it
const docs = createServer((req) => {
    onDocsRequest?.(req.url ?? '');
});

async function nextDocsRequest(): Promise<string> {
    return new Promise((resolve) => {
        onDocsRequest = resolve;
    });
}

function docsUrl(path: string): string {
    const address = docs.address();

    assert.ok(address && typeof address === 'object');

    return `http://127.0.0.1:${address.port}${path}`;
}

function startServer(sourceUrl: string): ChildProcessWithoutNullStreams {
    return spawn(process.execPath, [ENTRY, `--source-url=${sourceUrl}`]);
}

async function initialize(
    child: ChildProcessWithoutNullStreams,
): Promise<JsonRpcMessage> {
    return new Promise((resolve, reject) => {
        let buffer = '';

        child.stdout.on('data', (chunk: Buffer) => {
            buffer += chunk.toString();

            const lines = buffer.split('\n');

            buffer = lines.pop() ?? '';

            for (const line of lines) {
                const message = JSON.parse(line) as JsonRpcMessage;

                if (message.id === 1) {
                    resolve(message);
                }
            }
        });

        child.once('exit', (code) => reject(new Error(`Server exited with ${code}`)));

        child.stdin.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-06-18',
                    capabilities: {},
                    clientInfo: {name: 'test', version: '0.0.0'},
                },
            })}\n`,
        );
    });
}

describe('server startup (stdio)', () => {
    before(async () => {
        await new Promise<void>((resolve) => {
            docs.listen(0, '127.0.0.1', resolve);
        });
    });

    after(() => {
        docs.closeAllConnections();
        docs.close();
    });

    it(
        'answers initialize while the docs are still downloading',
        {timeout: 20_000},
        async () => {
            const docsRequested = nextDocsRequest();
            const child = startServer(docsUrl('/llms-full.txt'));

            try {
                const response = await initialize(child);

                assert.equal(response.result?.serverInfo?.name, 'taiga-ui-mcp');
                // The download really started and is still hanging
                assert.equal(await docsRequested, '/llms-full.txt');
            } finally {
                child.kill('SIGKILL');
            }
        },
    );

    it(
        'requests the docs with the exact --source-url, query string included',
        {timeout: 20_000},
        async () => {
            const docsRequested = nextDocsRequest();
            const child = startServer(docsUrl('/llms-full.txt?v=1&lang=en'));

            try {
                assert.equal(await docsRequested, '/llms-full.txt?v=1&lang=en');
            } finally {
                child.kill('SIGKILL');
            }
        },
    );
});
