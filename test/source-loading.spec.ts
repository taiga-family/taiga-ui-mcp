import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, it, mock} from 'node:test';
import {setImmediate as nextMacrotask, setTimeout as sleep} from 'node:timers/promises';

import {
    ensureSourceLoaded,
    isSourceLoaded,
    preloadSource,
    setSourceUrl,
} from '../src/server/fetch.js';
import {state} from '../src/server/server.js';

const HOUR = 60 * 60 * 1000;
let now = Date.UTC(2026, 0, 1);

function doc(...components: string[]): string {
    return [
        '# Taiga UI',
        '',
        ...components.flatMap((name) => [`# components/${name}`, '', `${name} docs`, '']),
    ].join('\n');
}

/** A `fetch` implementation answering every call with a fresh response. */
function serve(body: string, status = 200): () => Promise<Response> {
    return async () => Promise.resolve(new Response(body, {status}));
}

function deferred<T>(): {promise: Promise<T>; resolve(value: T): void} {
    let settle: ((value: T) => void) | undefined;

    const promise = new Promise<T>((resolve) => {
        settle = resolve;
    });

    return {
        promise,
        resolve(value) {
            settle?.(value);
        },
    };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await nextMacrotask();
    }
}

async function callConcurrently(times: number): Promise<void> {
    await Promise.all(Array.from({length: times}, async () => ensureSourceLoaded()));
}

async function waitUntil(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
        await sleep(5);
    }

    assert.ok(condition(), 'condition was not met in time');
}

describe('ensureSourceLoaded', {timeout: 10_000}, () => {
    beforeEach(() => {
        // Start every test far past any retry window left over by the previous one
        now += 24 * HOUR;
        mock.method(Date, 'now', () => now);
        mock.method(console, 'error', () => {});
        mock.method(console, 'warn', () => {});
        state.sections = [];
        state.lastLoadedAt = undefined;
        setSourceUrl('https://docs.test/llms-full.txt');
    });

    afterEach(() => {
        mock.restoreAll();
    });

    it('downloads the docs once for concurrent callers on a cold start', async () => {
        const fetchMock = mock.method(globalThis, 'fetch', serve(doc('Button', 'Input')));

        assert.equal(isSourceLoaded(), false);

        await callConcurrently(10);

        assert.equal(fetchMock.mock.callCount(), 1);
        assert.equal(state.sections.length, 2);
        assert.equal(isSourceLoaded(), true);
    });

    it('keeps retrying a failed preload until the docs load', async () => {
        const fetchMock = mock.method(globalThis, 'fetch', serve('down', 503));

        preloadSource({retry: true, retryMs: 10});
        await waitUntil(() => fetchMock.mock.callCount() >= 2);

        assert.equal(isSourceLoaded(), false);

        fetchMock.mock.mockImplementation(serve(doc('Button')));
        await waitUntil(isSourceLoaded);

        assert.equal(state.sections.length, 1);
    });

    it('requests the configured source URL verbatim, query string included', async () => {
        const url = 'https://docs.test/llms-full.txt?v=1&token=a=b';
        const fetchMock = mock.method(globalThis, 'fetch', serve(doc('Button')));

        setSourceUrl(url);
        await ensureSourceLoaded();

        assert.equal(fetchMock.mock.calls[0]?.arguments[0], url);
    });

    it('rejects when nothing is cached and the download fails', async () => {
        mock.method(globalThis, 'fetch', serve('down', 503));

        await assert.rejects(ensureSourceLoaded(), /HTTP 503/);
    });

    it('serves cached docs and refreshes them in the background once stale', async () => {
        const fetchMock = mock.method(globalThis, 'fetch', serve(doc('Button', 'Input')));

        await ensureSourceLoaded();

        const refresh = deferred<Response>();

        fetchMock.mock.mockImplementation(async () => refresh.promise);
        fetchMock.mock.resetCalls();
        now += 7 * HOUR;

        await callConcurrently(10);

        assert.equal(fetchMock.mock.callCount(), 1, 'a single background download');
        assert.equal(state.sections.length, 2, 'callers got cached docs without waiting');

        refresh.resolve(new Response(doc('Button', 'Input', 'Select')));
        await flush();

        assert.equal(state.sections.length, 3);
        assert.equal(state.lastLoadedAt, now);
    });

    it('keeps serving cached docs when a refresh fails and retries later', async () => {
        const fetchMock = mock.method(globalThis, 'fetch', serve(doc('Button', 'Input')));

        await ensureSourceLoaded();

        fetchMock.mock.mockImplementation(serve('down', 503));
        fetchMock.mock.resetCalls();
        now += 7 * HOUR;

        await ensureSourceLoaded();
        await flush();

        assert.equal(fetchMock.mock.callCount(), 1);
        assert.equal(state.sections.length, 2);

        await ensureSourceLoaded();
        await flush();

        assert.equal(
            fetchMock.mock.callCount(),
            1,
            'no new attempt inside the retry window',
        );

        now += 6 * 60 * 1000;
        await ensureSourceLoaded();
        await flush();

        assert.equal(fetchMock.mock.callCount(), 2, 'retried once the window passed');
        assert.equal(state.sections.length, 2);
    });
});
