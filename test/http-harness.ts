import assert from 'node:assert/strict';
import {type ChildProcessWithoutNullStreams, spawn} from 'node:child_process';
import {type Server} from 'node:http';
import {createServer as createNetServer, type Server as NetServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

// Runs against the build output: `npm test` builds before running the specs
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

export interface RunningServer {
    child: ChildProcessWithoutNullStreams;
    port: number;
    output(): string;
}

export interface JsonRpcResponse {
    result?: {
        isError?: boolean;
        content?: Array<{text?: string}>;
        structuredContent?: Record<string, unknown>;
        tools?: unknown[];
    };
    error?: {message: string};
}

export async function listen(server: NetServer | Server): Promise<number> {
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();

    assert.ok(address && typeof address === 'object');

    return address.port;
}

export async function freePort(): Promise<number> {
    const probe = createNetServer();
    const port = await listen(probe);

    await new Promise((resolve) => {
        probe.close(resolve);
    });

    return port;
}

export function startHttpServer(port: number, sourceUrl: string): RunningServer {
    const child = spawn(process.execPath, [
        ENTRY,
        '--transport',
        'http',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        `--source-url=${sourceUrl}`,
    ]);

    let output = '';

    child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
    });

    return {child, port, output: () => output};
}

/** Polls a probe until it answers 200. */
export async function waitForProbe(port: number, path: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}${path}`);

            if (response.ok) {
                return;
            }
        } catch {
            // not listening yet
        }

        await sleep(100);
    }

    assert.fail(`${path} did not answer 200`);
}

/** Sends one stateless JSON-RPC request to the MCP endpoint. */
export async function rpc(
    port: number,
    method: string,
    params: Record<string, unknown> = {},
): Promise<{status: number; text: string; message: JsonRpcResponse}> {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-06-18',
        },
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
    });

    const text = await response.text();
    // Responses come either as JSON or as a single SSE `data:` event
    const data = text.split('\n').find((line) => line.startsWith('data:'));

    return {
        status: response.status,
        text,
        message: JSON.parse(data ? data.slice('data:'.length) : text) as JsonRpcResponse,
    };
}
