// SharedWorker feature detection — handshake-based, not `typeof`.
//
// Decides whether this browser/tab can run the shared bus. The three
// signals the plan calls out:
//
//   1. `typeof SharedWorker` — API presence. Safari < 16.4, some
//      enterprise policy variants.
//   2. `new SharedWorker(...)` — construction. CSP throws here when
//      `SharedWorkerAllowed=false` is set.
//   3. Live handshake — the worker ships a `hello-ack` within 1 s of
//      receiving a `hello`. Silence means the worker didn't actually
//      load (404, MIME mismatch, iOS PWA quirks) OR is on the wrong
//      version. Handshake success is the only proof shared mode
//      works; all three signals must agree.
//
// The factory in client.svelte.ts falls back to the per-tab client on
// either a null result or an exception during import or initialization.
//
// Companion:
//   * `shared-worker-bridge.svelte.ts` — what we construct on success.
//   * `docs/plan/message-bus-via-shared-worker.md § Gate 2`

import log from 'loglevel';

import { SharedWorkerBridge } from './shared-worker-bridge.svelte';

const busLog = log.getLogger('oxi:message-bus');

const HANDSHAKE_TIMEOUT_MS = 1_000;

/**
 * Return a bridge only after the worker acknowledges this tab.
 *
 * `workerFactory` constructs the SharedWorker. The caller supplies
 * the function (rather than a URL string) because Vite only
 * recognises `new SharedWorker(new URL('./worker.ts', import.meta.url),
 * { type: 'module' })` as a worker-import at the literal construction
 * site; passing the URL through this file as a string would collapse
 * the pattern Vite rewrites and the worker bundle would ship as
 * raw .ts source.
 */
export async function trySharedWorker(
	workerFactory: () => SharedWorker
): Promise<SharedWorkerBridge | null> {
	// (1) API presence.
	if (typeof SharedWorker === 'undefined') {
		busLog.info('SharedWorker not available — falling back to per-tab bus', {
			reason: 'typeof_undefined'
		});
		return null;
	}

	// (2) Construction. Browser-level CSP (`SharedWorkerAllowed=false`
	// via enterprise policy, sandboxed iframe without
	// `allow-same-origin`) throws synchronously here.
	let worker: SharedWorker;
	try {
		worker = workerFactory();
	} catch (err) {
		busLog.info('SharedWorker construction threw — falling back to per-tab bus', {
			reason: 'construct_threw',
			err
		});
		return null;
	}

	// `onerror` on a SharedWorker fires if the worker script failed to
	// load (404, MIME mismatch, parse error) — browser-dependent, so
	// treat this as a signal, not a guarantee. Hook it so we can log
	// WHY the handshake timed out when it does.
	let scriptLoadErrored: unknown = undefined;
	worker.onerror = (e) => {
		scriptLoadErrored = e;
	};

	// (3) Handshake. Build the bridge, race its handshake against a 1-
	// second deadline. The bridge's constructor fires `hello`; the
	// worker's response is what resolves `whenHandshakeComplete()`.
	const port = worker.port;
	let bridge: SharedWorkerBridge | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let connected = false;
	try {
		bridge = new SharedWorkerBridge(port);
		const timeout = new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), HANDSHAKE_TIMEOUT_MS);
		});
		connected = await Promise.race([bridge.whenHandshakeComplete().then(() => true), timeout]);
		if (connected) {
			busLog.info('SharedWorker handshake complete — shared bus is live', {
				workerVersion: bridge.workerVersion
			});
			return bridge;
		}
		busLog.info('SharedWorker handshake timed out — falling back to per-tab bus', {
			reason: 'handshake_timeout',
			timeoutMs: HANDSHAKE_TIMEOUT_MS,
			scriptLoadErrored
		});
		return null;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		// A blocked port.start() throws before the bridge is assigned.
		if (!connected) {
			if (bridge) bridge.close();
			else port.close();
		}
	}
}
