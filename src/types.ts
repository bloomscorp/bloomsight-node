/**
 * Request and response types for the Bloomsight email API
 * (blooms.ai documentation/bloomsight/backend-sending.md §4, §7, §8).
 */

/** Template values: text, numbers, true/false, null, and lists/objects of those (up to 4 levels). */
export type TemplateValue = string | number | boolean | null | TemplateValue[] | { [key: string]: TemplateValue };
export type TemplateData = Record<string, TemplateValue>;

export interface BloomsightOptions {
	/** A project API key with the `bloomsight-email` scope: `blm_live_…` or `blm_test_…`. */
	apiKey: string;
	/** Defaults to `https://z.bloomscorp.com`. */
	baseUrl?: string;
	/** Per attempt. Default 15 seconds. */
	timeoutMs?: number;
	/**
	 * Per attempt, for a `sendMail` that carries attachments: the server sends it while
	 * the request waits, so it takes longer than a queued send. Default 120 seconds.
	 */
	attachmentTimeoutMs?: number;
	/** Retries after the first attempt, for network errors, 429 and 5xx. Default 3. */
	maxRetries?: number;
	/** The longest `Retry-After` the library will wait out by itself. Default 60 seconds. */
	maxRetryWaitMs?: number;
	/** A `fetch` to use instead of the global one (tests, proxies). */
	fetch?: typeof fetch;
}

/**
 * A file to attach to the email (backend-sending.md §8.1). Give exactly one of
 * `content` or `path`.
 */
export interface Attachment {
	/** The name the recipient sees. A folder part, control characters and double quotes are removed; 1 to 150 characters remain. */
	filename: string;
	/** The bytes. A string is sent as UTF-8 text. */
	content?: Buffer | Uint8Array | ArrayBuffer | Blob | string;
	/** A file on this server's disk, read when the email is sent. */
	path?: string;
	/** Guessed from the filename's extension when not given; `application/octet-stream` otherwise. */
	contentType?: string;
}

export interface SendMailInput {
	templateId: string;
	engineId: string;
	data?: TemplateData;
	/** Only `transactional` (the default). Bulk mail is sent as a batch. */
	priority?: 'transactional';
	/**
	 * Up to 5 files, each at most 5 MB and 15 MB together, on the primary message only.
	 * A send with attachments is not queued: blooms.ai sends it while the call waits and
	 * answers `sent`, `failed` or `unknown` (backend-sending.md §8.1).
	 */
	attachments?: Attachment[];
	/**
	 * Makes the send safe to repeat: the same key and body returns the original send
	 * for 24 hours. One is generated when you don't pass one; pass your own (for
	 * example `order-A-1042-confirmation`) so even a restarted process cannot send twice.
	 */
	idempotencyKey?: string;
}

export type SendStatus = 'queued' | 'paused' | 'sending' | 'sent' | 'failed' | 'unknown' | 'cancelled' | 'test';

export interface Send {
	id: string;
	status: SendStatus;
	templateId?: string;
	engineId?: string;
	priority?: 'transactional' | 'bulk';
	attempts?: number;
	recipientCount?: number;
	nextAttemptAt?: string | null;
	errorCode?: string | null;
	error?: string | null;
	createdAt?: string;
	finishedAt?: string | null;
	/** True when sent with a `blm_test_…` key: checked, nothing sent. */
	test?: boolean;
	/** How many files the send carried (sends with attachments). */
	attachmentCount?: number;
	/** Template values the template uses that this send did not supply. */
	missingVariables?: string[];
	/** True when an Idempotency-Key matched an earlier send and nothing new was queued. */
	replayed?: boolean;
}

export interface BatchRecipient {
	data: TemplateData;
}

export interface SendBatchInput {
	templateId: string;
	engineId: string;
	name?: string;
	/** 1 to 5,000 rows. Each row's values follow the `sendMail` rules. */
	recipients: BatchRecipient[];
	idempotencyKey?: string;
}

export interface BatchProgress {
	queued: number;
	paused: number;
	sending: number;
	sent: number;
	failed: number;
	unknown: number;
	cancelled: number;
}

export interface Batch {
	id: string | null;
	name?: string;
	status: 'running' | 'paused' | 'cancelled' | 'done' | 'test';
	templateId?: string;
	engineId?: string;
	rows: number;
	accepted: number;
	duplicates: number;
	suppressed: number;
	progress?: BatchProgress;
	expectedFinishAt?: string | null;
	createdAt?: string;
	cancelledAt?: string | null;
	test?: boolean;
	replayed?: boolean;
}

export interface MailboxLimits {
	engineId: string;
	name: string;
	fromEmail: string;
	/** `null` = not limited. */
	limits: {
		kind: 'workspace' | 'consumer' | 'smtp';
		perMinute: number | null;
		perDay: number | null;
		recipientsPerDay: number | null;
		uniqueRecipientsPerDay: number | null;
		publicPerDay: number | null;
		bulkPerDay: number | null;
	};
	used: { minute: number; day: number; recipients: number; unique: number; public: number; bulk: number };
	heldForMs: number;
}

export interface Unsubscribe {
	address: string;
	reason: 'unsubscribe' | 'manual' | 'api';
	createdAt: string;
}

// ── Forwarding and sync (blooms.ai documentation/bloomsight/forwarding.md) ──

/** One form submission, as forwarded to your server and as returned by the sync calls. */
export interface Submission {
	/** The submission id. Store by it: the same submission can arrive twice. */
	id: string;
	type: 'bloomsight.email.submission';
	createdAt: string;
	projectId: string;
	template: { id: string; name: string };
	/** The values the visitor submitted. `null` only for a submission removed by retention. */
	data: Record<string, unknown> | null;
	page?: string | null;
	country?: string | null;
	source?: 'sdk' | 'api';
}

export type UnsyncedReason = 'FAILED' | 'NO_APPROVED_ADDRESS' | 'BACKLOG_FULL' | 'FORWARDING_OFF' | 'ADDRESS_REVOKED' | 'REMOVED';

export interface UnsyncedSubmission extends Submission {
	reason: UnsyncedReason;
	failedAt: string | null;
}

export interface UnsyncedPage {
	/** Oldest first, up to 100. Returned on every call until confirmed with `confirmSynced`. */
	items: UnsyncedSubmission[];
	hasMore: boolean;
	/** The earliest the next `getUnsynced` call is allowed (one every 5 minutes per project). */
	nextAllowedAt: string;
}

export interface SyncPage {
	/** Newest first, up to 1,000. */
	items: Submission[];
	/** Pass as `before` in the next `syncAll` call; `null` when there is nothing older. */
	next: string | null;
	hasMore: boolean;
	/** The earliest the next `syncAll` call is allowed (one every 12 hours per project). */
	nextAllowedAt: string;
}
