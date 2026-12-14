import {logError} from '../utils/logger.js';
import {parseContent} from '../utils/parse-content.js';
import {state} from './server.js';

// 6-hour refresh window
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
// After a failed refresh the cached docs keep being served; retry at most this often
const RETRY_INTERVAL_MS = 5 * 60 * 1000;
// Upper bound for one download, so a hanging docs host cannot stall callers indefinitely
const FETCH_TIMEOUT_MS = 60 * 1000;
let configuredSourceUrl: string | undefined;
let inFlightLoad: Promise<void> | null = null;
let nextRetryAt = 0;

export function setSourceUrl(url: string): void {
    configuredSourceUrl = url;
}

export async function fetchSource(): Promise<{url: string; content: string}> {
    const sourceUrl = configuredSourceUrl ?? process.env.SOURCE_URL;

    if (!sourceUrl) {
        throw new Error(
            'Source URL not provided. Set SOURCE_URL or pass --source-url=...',
        );
    }

    const response = await fetch(sourceUrl, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }).catch((error: unknown) => {
        throw new Error(
            `Network error fetching documentation source: ${error instanceof Error ? error.message : String(error)}`,
        );
    });

    if (!response.ok) {
        throw new Error(
            `Failed to fetch documentation (HTTP ${response.status} ${response.statusText}) from ${sourceUrl}`,
        );
    }

    const content = await response.text();

    if (!content.trim()) {
        throw new Error(`Fetched documentation from ${sourceUrl} is empty.`);
    }

    return {url: sourceUrl, content};
}

/**
 * Downloads and parses the docs. Concurrent callers share a single in-flight
 * download instead of each fetching (and parsing) the whole file.
 */
async function loadSource(): Promise<void> {
    inFlightLoad ??= fetchSource()
        .then(({url, content}) => {
            parseContent(content, url);
            state.lastLoadedAt = Date.now();
        })
        .finally(() => {
            inFlightLoad = null;
        });

    return inFlightLoad;
}

export async function ensureSourceLoaded(): Promise<void> {
    if (!state.sections.length) {
        // Nothing cached yet: callers have to wait for the docs (and see the error if loading fails).
        return loadSource();
    }

    const now = Date.now();

    const isContentStale =
        !state.lastLoadedAt || now - state.lastLoadedAt > REFRESH_INTERVAL_MS;

    if (isContentStale && !inFlightLoad && now >= nextRetryAt) {
        // Answer from the cache and refresh in the background: a slow or unavailable
        // docs host must neither fail nor delay tool calls while cached docs exist.
        loadSource().catch((error: unknown) => {
            nextRetryAt = Date.now() + RETRY_INTERVAL_MS;
            logError('Documentation refresh failed, serving cached docs', error);
        });
    }
}
