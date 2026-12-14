#!/usr/bin/env node
import {createServer} from 'node:http';

import {toNodeHandler} from '@modelcontextprotocol/node';
import {createMcpHandler} from '@modelcontextprotocol/server';
import {serveStdio} from '@modelcontextprotocol/server/stdio';

import {isSourceLoaded, preloadSource, setSourceUrl} from './server/fetch.js';
import {buildServer} from './server/server.js';
import {logError} from './utils/logger.js';

// How long in-flight HTTP requests may take to finish on SIGTERM/SIGINT
const SHUTDOWN_GRACE_MS = 5_000;
// Longer than the idle timeout of the proxies in front (gateway, ingress, load balancer):
// the proxy must close idle connections first, or it may reuse one being closed and answer 502
const KEEP_ALIVE_TIMEOUT_MS = 65_000;

type Transport = 'http' | 'stdio';

interface CliConfig {
    transport: Transport;
    sourceUrl?: string;
    port: number;
    host: string;
    endpoint: string;
}

function parsePort(raw: string | undefined): number {
    const port = Number(raw);

    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 8080;
}

function normalizeEndpoint(path: string): string {
    return path.startsWith('/') ? path : `/${path}`;
}

function parseCliArgs(): CliConfig {
    const args = process.argv.slice(2);

    const config: CliConfig = {
        transport: 'stdio',
        port: parsePort(process.env.PORT),
        host: process.env.HOST || '0.0.0.0',
        endpoint: normalizeEndpoint(process.env.MCP_ENDPOINT || '/mcp'),
    };

    const takeValue = (index: number): string | undefined => args[index];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg === '--transport') {
            const value = takeValue(i + 1);

            if (value === 'stdio' || value === 'http') {
                config.transport = value;
            } else {
                console.error(
                    `Error: unsupported transport "${value}". Expected "stdio" or "http".`,
                );
                process.exit(1);
            }

            i++;
        } else if (arg === '--source-url') {
            const value = takeValue(i + 1);

            if (value) {
                config.sourceUrl = value;
            }

            i++;
        } else if (arg?.startsWith('--source-url=')) {
            config.sourceUrl = arg.slice('--source-url='.length);
        } else if (arg === '--port') {
            const value = takeValue(i + 1);

            if (value) {
                config.port = parsePort(value);
            }

            i++;
        } else if (arg === '--host') {
            const value = takeValue(i + 1);

            if (value) {
                config.host = value;
            }

            i++;
        } else if (arg === '--endpoint') {
            const value = takeValue(i + 1);

            if (value) {
                config.endpoint = normalizeEndpoint(value);
            }

            i++;
        } else if (arg === '--help' || arg === '-h') {
            printHelp();
            process.exit(0);
        }
    }

    return config;
}

function printHelp(): void {
    process.stdout.write(
        `
Taiga UI MCP Server

Usage:
  taiga-ui-mcp [options]

Options:
  --transport <stdio|http>   Transport mode (default: stdio)
  --source-url <url>         Documentation source URL (or --source-url=<url>)
  --port <number>            HTTP port (default: $PORT or 8080)
  --host <host>              HTTP bind host (default: 0.0.0.0)
  --endpoint <path>          HTTP MCP endpoint path (default: /mcp)
  -h, --help                 Show this help

Environment:
  SOURCE_URL                 Documentation source URL (alternative to --source-url)
  PORT, HOST, MCP_ENDPOINT   Override HTTP defaults
`,
    );
}

async function main(): Promise<void> {
    if (process.argv[2] === 'init') {
        const {runInit} = await import('./cli/init.js');

        try {
            await runInit(process.argv.slice(3));
        } catch (error) {
            process.stderr.write(
                `init failed: ${error instanceof Error ? error.message : String(error)}\n`,
            );
            process.exit(1);
        }

        return;
    }

    if (process.argv[2] === 'remove') {
        const {runRemove} = await import('./cli/remove.js');

        try {
            await runRemove(process.argv.slice(3));
        } catch (error) {
            process.stderr.write(
                `remove failed: ${error instanceof Error ? error.message : String(error)}\n`,
            );
            process.exit(1);
        }

        return;
    }

    const config = parseCliArgs();
    const sourceUrl = config.sourceUrl ?? process.env.SOURCE_URL;

    if (!sourceUrl) {
        logError(
            'Source URL not provided',
            new Error('Set SOURCE_URL or pass --source-url=...'),
        );
        process.exit(1);
    }

    setSourceUrl(sourceUrl);

    // Warm the docs cache without blocking startup: the transport is up at once
    // (HTTP health probes pass even when the docs host is slow), and the first
    // tool call awaits the same in-flight download. The HTTP server keeps
    // retrying a failed load, so /ready recovers without traffic.
    preloadSource({retry: config.transport === 'http'});

    const onerror = (error: Error): void => {
        logError('MCP request failed', error);
    };

    if (config.transport === 'http') {
        // Stateless per-request handler: a fresh server instance per request,
        // no session affinity needed — required for AI Tools Hub (SEP-2575).
        const handler = createMcpHandler(() => buildServer(sourceUrl), {onerror});
        const nodeHandler = toNodeHandler(handler, {onerror});

        const server = createServer((req, res) => {
            const path = (req.url ?? '/').split('?')[0];

            if (path === '/health') {
                res.writeHead(200, {'Content-Type': 'text/plain'});
                res.end('ok');

                return;
            }

            if (path === '/ready') {
                // Not ready until the docs are loaded: tool calls would only fail
                const ready = isSourceLoaded();

                res.writeHead(ready ? 200 : 503, {'Content-Type': 'text/plain'});
                res.end(ready ? 'ok' : 'documentation not loaded');

                return;
            }

            if (path === config.endpoint) {
                nodeHandler(req, res).catch((error: unknown) => {
                    console.error('MCP request failed:', error);
                });

                return;
            }

            res.writeHead(404);
            res.end('Not Found');
        });

        server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
        server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 1_000;

        server.on('error', (error) => {
            console.error(`HTTP server error: ${error.message}`);
            process.exit(1);
        });

        server.listen(config.port, config.host, () => {
            console.warn(
                `MCP server listening on http://${config.host}:${config.port}${config.endpoint}`,
            );
        });

        let shuttingDown = false;

        const shutdown = (): void => {
            if (shuttingDown) {
                // A second signal (e.g. Ctrl+C twice) skips the grace period
                process.exit(1);
            }

            shuttingDown = true;

            // Stop accepting connections and let in-flight requests finish first:
            // a closed MCP handler rejects every request, so it is closed last.
            const drained = new Promise<void>((resolve) => {
                server.close(() => resolve());
            });

            // Connections that were busy when closing started become idle after their
            // response: drop them right away instead of waiting for the keep-alive timeout
            setInterval(() => server.closeIdleConnections(), 50).unref();

            const gracePeriod = new Promise<void>((resolve) => {
                setTimeout(resolve, SHUTDOWN_GRACE_MS).unref();
            });

            Promise.race([drained, gracePeriod])
                .then(async () => handler.close())
                .then(() => process.exit(0))
                .catch((error: unknown) => {
                    console.error('Shutdown failed:', error);
                    process.exit(1);
                });
        };

        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
    } else {
        serveStdio(() => buildServer(sourceUrl), {onerror});
    }
}

main().catch((error: unknown) => {
    logError('Unhandled startup error', error);
    process.exit(1);
});
