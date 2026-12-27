import {randomUUID} from 'node:crypto';

import {prepareAttachments, type PreparedAttachment} from './attachments';
import {BloomsightError} from './error';
import type {
	Batch, BloomsightOptions, MailboxLimits, Send, SendBatchInput, SendMailInput, SyncPage, Unsubscribe, UnsyncedPage,
} from './types';
import {VERSION} from './version';

/**
 * A thin, typed client for sending Bloomsight email from a backend
 * (blooms.ai documentation/bloomsight/backend-sending.md §10).
 *
 * - Every send carries an Idempotency-Key (yours, or one made here), kept the same
 *   across retries, so a retry can never send twice.
 * - Network errors, 429 and 5xx are retried with backoff, honouring Retry-After.
 * - Failures throw `BloomsightError` with a `code`; the key never appears in one.
 * - It refuses to run in a browser, where the key would be exposed.
 * - Attachments are checked against the server's rules before anything is uploaded,
 *   and sent as multipart/form-data with a longer per-attempt timeout (§8.1).
 */

const DEFAULT_BASE = 'https://z.bloomscorp.com';
const KEY_PATTERN = /^blm_(live|test)_[0-9a-f]{64}$/;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

interface RequestOptions {
	method: 'GET' | 'POST' | 'DELETE';
	path: string;
	body?: unknown;
	/** Sent as multipart/form-data instead of `body`, rebuilt for every attempt from the same bytes. */
	multipart?: {fields: Array<[string, string]>; files: PreparedAttachment[]};
	/** Per attempt; the client's `timeoutMs` when not given. */
	timeoutMs?: number;
	idempotencyKey?: string;
	query?: Record<string, string | number | undefined>;
	/** Never wait out a 429 (the sync gates): throw it with retryAfter at once. */
	noWait?: boolean;
}

/** Internal seam for tests: how the client waits between attempts. */
export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class Bloomsight {
	readonly #apiKey: string;
	readonly #base: string;
	readonly #timeoutMs: number;
	readonly #attachmentTimeoutMs: number;
	readonly #maxRetries: number;
	readonly #maxRetryWaitMs: number;
	readonly #fetch: typeof fetch;
	#sleep: Sleep = realSleep;

	constructor(options: BloomsightOptions) {
		if (typeof (globalThis as any).window !== 'undefined' && typeof (globalThis as any).document !== 'undefined') {
			throw new BloomsightError('BROWSER_NOT_ALLOWED',
				'@bloomscorp/bloomsight-node runs on servers only: in a browser your API key would be exposed. Use bloomsight.js for browser forms.');
		}
		const key = String(options?.apiKey ?? '').trim();
		if (!KEY_PATTERN.test(key)) {
			throw new BloomsightError('INVALID_API_KEY',
				'apiKey must be a Bloomsight API key (blm_live_… or blm_test_…). Create one with the bloomsight-email scope in Project Settings → API keys.');
		}
		const f = options.fetch ?? globalThis.fetch;
		if (typeof f !== 'function') {
			throw new BloomsightError('NO_FETCH', 'No fetch is available. Use Node.js 18 or later, or pass `fetch` in the options.');
		}
		this.#apiKey = key;
		this.#base = String(options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
		this.#timeoutMs = options.timeoutMs ?? 15000;
		this.#attachmentTimeoutMs = options.attachmentTimeoutMs ?? 120000;
		this.#maxRetries = Math.max(0, options.maxRetries ?? 3);
		this.#maxRetryWaitMs = options.maxRetryWaitMs ?? 60000;
		this.#fetch = f;
	}

	/** True for a `blm_test_…` key: everything is checked and nothing is sent. */
	get isTestKey(): boolean {
		return this.#apiKey.startsWith('blm_test_');
	}

	// ── Sending ──────────────────────────────────────────────────────────────

	/**
	 * Queue one email. It goes out within about a second when the mailbox has
	 * budget; follow it with `getSend(id)`.
	 *
	 * With `attachments`, it is not queued: blooms.ai sends it while this call waits
	 * (up to `attachmentTimeoutMs` per attempt) and answers `sent`, `failed` or
	 * `unknown` (or `sending`, when a retry met the first attempt still sending).
	 */
	async sendMail(input: SendMailInput): Promise<Send> {
		const {idempotencyKey, attachments, ...body} = input;
		const key = idempotencyKey ?? randomUUID();
		let req: RequestOptions;
		if (attachments === undefined || attachments === null || (Array.isArray(attachments) && attachments.length === 0)) {
			req = {method: 'POST', path: '/send', body, idempotencyKey: key};
		} else {
			// Checked and read once, before anything is uploaded.
			const files = await prepareAttachments(attachments);
			const fields: Array<[string, string]> = [['templateId', String(body.templateId)], ['engineId', String(body.engineId)]];
			if (body.data !== undefined) fields.push(['data', JSON.stringify(body.data)]);
			if (body.priority !== undefined) fields.push(['priority', String(body.priority)]);
			req = {method: 'POST', path: '/send', multipart: {fields, files}, timeoutMs: this.#attachmentTimeoutMs, idempotencyKey: key};
		}
		const {data, headers} = await this.#request<Send>(req);
		return {...data, replayed: headers.get('idempotent-replayed') === 'true'};
	}

	async getSend(id: string): Promise<Send> {
		return (await this.#request<Send>({method: 'GET', path: `/sends/${encodeURIComponent(id)}`})).data;
	}

	/** Send one template to many recipients. Checked whole first; one bad row refuses all. */
	async sendBatch(input: SendBatchInput): Promise<Batch> {
		const {idempotencyKey, ...body} = input;
		const {data, headers} = await this.#request<Batch>({
			method: 'POST', path: '/batches', body, idempotencyKey: idempotencyKey ?? randomUUID(),
		});
		return {...data, replayed: headers.get('idempotent-replayed') === 'true'};
	}

	async getBatch(id: string): Promise<Batch> {
		return (await this.#request<Batch>({method: 'GET', path: `/batches/${encodeURIComponent(id)}`})).data;
	}

	async pauseBatch(id: string): Promise<Batch> {
		return (await this.#request<Batch>({method: 'POST', path: `/batches/${encodeURIComponent(id)}/pause`})).data;
	}

	async resumeBatch(id: string): Promise<Batch> {
		return (await this.#request<Batch>({method: 'POST', path: `/batches/${encodeURIComponent(id)}/resume`})).data;
	}

	/** Stops every email of the batch that has not started. Cannot be undone. */
	async cancelBatch(id: string): Promise<Batch> {
		return (await this.#request<Batch>({method: 'POST', path: `/batches/${encodeURIComponent(id)}/cancel`})).data;
	}

	// ── Budgets and the unsubscribe list ─────────────────────────────────────

	async getLimits(): Promise<MailboxLimits[]> {
		return (await this.#request<MailboxLimits[]>({method: 'GET', path: '/limits'})).data;
	}

	async listUnsubscribes(options: {limit?: number; before?: string} = {}): Promise<Unsubscribe[]> {
		return (await this.#request<Unsubscribe[]>({method: 'GET', path: '/unsubscribes', query: options})).data;
	}

	/** Returns false when the address was already on the list. */
	async addUnsubscribe(address: string): Promise<boolean> {
		return (await this.#request<{added: boolean}>({method: 'POST', path: '/unsubscribes', body: {address}})).data.added;
	}

	/** Only when the person has opted back in. Returns false when it was not on the list. */
	async removeUnsubscribe(address: string): Promise<boolean> {
		try {
			return (await this.#request<{removed: boolean}>({method: 'DELETE', path: `/unsubscribes/${encodeURIComponent(address)}`})).data.removed;
		} catch (err) {
			if (err instanceof BloomsightError && err.code === 'NOT_ON_LIST') return false;
			throw err;
		}
	}

	// ── Sync (forwarding.md §5): needs a key with the bloomsight-email-sync scope ──
	// These never wait out the 5-minute or 12-hour gate: a call that comes too soon
	// throws BloomsightError SYNC_TOO_SOON with `retryAfter` (seconds) and
	// `details.nextAllowedAt`, so the caller schedules the next one.

	/** Submissions that could not be forwarded to you and that you have not confirmed. Oldest first, up to 100. */
	async getUnsynced(options: {templateId?: string} = {}): Promise<UnsyncedPage> {
		return (await this.#request<UnsyncedPage>({method: 'GET', path: '/sync/pending', query: {templateId: options.templateId}, noWait: true})).data;
	}

	/** You saved these: `getUnsynced` stops returning them. 1 to 100 ids. */
	async confirmSynced(ids: string[]): Promise<{confirmed: number; ignored: number}> {
		if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) {
			throw new BloomsightError('INVALID_IDS', 'confirmSynced takes 1 to 100 submission ids');
		}
		return (await this.#request<{confirmed: number; ignored: number}>({method: 'POST', path: '/sync/confirm', body: {ids}})).data;
	}

	/**
	 * Every submission of the forwarded templates, newest first, 1,000 a call.
	 * Keep `next` and pass it as `before` in the next call, 12 hours later.
	 */
	async syncAll(options: {templateId?: string; before?: string | null} = {}): Promise<SyncPage> {
		return (await this.#request<SyncPage>({method: 'GET', path: '/sync/all', query: {templateId: options.templateId, before: options.before ?? undefined}, noWait: true})).data;
	}

	// ── Transport ────────────────────────────────────────────────────────────

	/** @internal test seam */
	_setSleep(sleep: Sleep): void {
		this.#sleep = sleep;
	}

	#redact(text: string): string {
		return String(text).split(this.#apiKey).join('blm_***');
	}

	async #request<T>(req: RequestOptions): Promise<{data: T; headers: Headers}> {
		const url = new URL(`${this.#base}/api/v1/bloomsight/email${req.path}`);
		for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));

		const headers: Record<string, string> = {
			Authorization: `Bearer ${this.#apiKey}`,
			Accept: 'application/json',
			'User-Agent': `bloomsight-node/${VERSION}`,
		};
		// A multipart body sets its own Content-Type, with the boundary.
		if (req.body !== undefined && !req.multipart) headers['Content-Type'] = 'application/json';
		if (req.idempotencyKey) headers['Idempotency-Key'] = req.idempotencyKey;
		const json = req.body === undefined ? undefined : JSON.stringify(req.body);
		const timeoutMs = req.timeoutMs ?? this.#timeoutMs;
		// GETs are safe to repeat; POSTs only with an idempotency key, which every
		// send has; the batch controls (pause/resume/cancel) and list edits are
		// idempotent by nature.
		const retryable = true;

		let attempt = 0;
		for (;;) {
			let response: Response;
			try {
				const body = req.multipart ? buildForm(req.multipart) : json;
				response = await this.#fetch(url, {method: req.method, headers, body, signal: AbortSignal.timeout(timeoutMs)});
			} catch (cause) {
				const timedOut = (cause as Error)?.name === 'TimeoutError' || (cause as Error)?.name === 'AbortError';
				if (retryable && attempt < this.#maxRetries) {
					await this.#sleep(this.#backoff(attempt++));
					continue;
				}
				throw new BloomsightError(timedOut ? 'TIMEOUT' : 'NETWORK_FAILURE',
					this.#redact(`${timedOut ? 'blooms.ai did not answer in time' : 'could not reach blooms.ai'}: ${(cause as Error)?.message || cause}`),
					{idempotencyKey: req.idempotencyKey});
			}

			let parsed: any = null;
			try { parsed = await response.json(); } catch { parsed = null; }

			if (response.ok && parsed?.success === true) {
				return {data: parsed.data as T, headers: response.headers};
			}

			const retryAfter = Number(response.headers.get('retry-after'));
			const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null;
			if (RETRY_STATUSES.has(response.status) && retryable && attempt < this.#maxRetries
				&& !(req.noWait && response.status === 429)
				&& (waitMs === null || waitMs <= this.#maxRetryWaitMs)) {
				await this.#sleep(waitMs ?? this.#backoff(attempt));
				attempt++;
				continue;
			}

			if (!parsed || typeof parsed !== 'object') {
				throw new BloomsightError('BAD_RESPONSE', `blooms.ai answered HTTP ${response.status} without its usual JSON`,
					{status: response.status, idempotencyKey: req.idempotencyKey});
			}
			const {success, code, message, data, ...rest} = parsed;
			throw new BloomsightError(code || `HTTP_${response.status}`, this.#redact(message || `request failed (HTTP ${response.status})`), {
				status: response.status,
				retryAfter: waitMs === null ? undefined : retryAfter,
				idempotencyKey: req.idempotencyKey,
				details: Object.keys(rest).length ? rest : undefined,
			});
		}
	}

	/** 0.5 s, 1 s, 2 s, 4 s … with up to 25% jitter, capped at 10 s. */
	#backoff(attempt: number): number {
		const base = Math.min(10000, 500 * 2 ** attempt);
		return Math.round(base * (1 + Math.random() * 0.25));
	}
}

/** A fresh multipart body for one attempt; every attempt carries the same fields and bytes. */
function buildForm({fields, files}: NonNullable<RequestOptions['multipart']>): FormData {
	const form = new FormData();
	for (const [name, value] of fields) form.append(name, value);
	for (const file of files) form.append('attachments', new Blob([file.bytes], {type: file.contentType}), file.filename);
	return form;
}
