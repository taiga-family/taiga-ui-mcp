import {logError, logInfo} from '../utils/logger.js';
import {parseContent} from '../utils/parse-content.js';
import {state} from './server.js';

// 6-hour refresh window
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
// After a failed refresh the cached docs keep being served; retry at most this often
const RETRY_INTERVAL_MS = 5 * 60 * 1000;
// Until the first load succeeds, `preloadSource({retry: true})` retries this often
const PRELOAD_RETRY_MS = 30 * 1000;
// Upper bound for one download, so a hanging docs host cannot stall callers indefinitely
const FETCH_TIMEOUT_MS = 60 * 1000;
let configuredSourceUrl: string | undefined;
let inFlightLoad: Promise<void> | null = null;
let nextRetryAt = 0;

export function setSourceUrl(url: string): void {
    configuredSourceUrl = url;
}

export function isSourceLoaded(): boolean {
    return state.sections.length > 0;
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
 * download instead of each fetching (and parsing) the whole file, and a failed
 * attempt is logged once rather than by every caller.
 */
async function loadSource(): Promise<void> {
    inFlightLoad ??= fetchSource()
        .then(({url, content}) => {
            parseContent(content, url);
            state.lastLoadedAt = Date.now();
        })
        .catch((error: unknown) => {
            logError('Failed to load documentation', error);

            throw error;
        })
        .finally(() => {
            inFlightLoad = null;
        });

    return inFlightLoad;
}

export async function ensureSourceLoaded(): Promise<void> {
    if (!isSourceLoaded()) {
        // Nothing cached yet: callers have to wait for the docs (and see the error if loading fails).
        return loadSource();
    }

    const now = Date.now();

    const isContentStale =
        !state.lastLoadedAt || now - state.lastLoadedAt > REFRESH_INTERVAL_MS;

    if (isContentStale && !inFlightLoad && now >= nextRetryAt) {
        // Answer from the cache and refresh in the background: a slow or unavailable
        // docs host must neither fail nor delay tool calls while cached docs exist.
        loadSource().catch(() => {
            nextRetryAt = Date.now() + RETRY_INTERVAL_MS;
            logInfo(
                `Serving cached documentation, next refresh attempt in ${RETRY_INTERVAL_MS / 60_000} min`,
            );
        });
    }
}

/**
 * Starts loading the docs without blocking the caller. With `retry`, a failed
 * load is repeated every `retryMs` until it succeeds, so readiness recovers
 * without traffic.
 */
export function preloadSource({
    retry,
    retryMs = PRELOAD_RETRY_MS,
}: {
    retry: boolean;
    retryMs?: number;
}): void {
    ensureSourceLoaded().catch(() => {
        // The failure is already logged by loadSource()
        if (retry) {
            setTimeout(() => preloadSource({retry, retryMs}), retryMs).unref();
        }
    });
}
