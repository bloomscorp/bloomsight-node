import {createHmac} from 'node:crypto';
import {createServer, IncomingMessage, Server, ServerResponse} from 'node:http';
import {AddressInfo} from 'node:net';
import {afterAll, beforeAll, beforeEach, describe, expect, test} from 'vitest';

import {Bloomsight, BloomsightError, verifyForward} from '../src';

/** Forwarding and sync (blooms.ai forwarding.md), against a local fake: nothing leaves the machine. */

const KEY = `blm_live_${'c'.repeat(64)}`;
interface Seen { method: string; path: string; body: any }
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

let server: Server;
let base: string;
let seen: Seen[] = [];
let answers: Answer[] = [];

beforeAll(async () => {
	server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on('data', c => chunks.push(c));
		req.on('end', () => {
			const raw = Buffer.concat(chunks);
			seen.push({method: req.method!, path: req.url!, body: raw.length ? JSON.parse(raw.toString()) : undefined});
			const a = answers.shift() ?? {status: 200, body: {success: true, data: {}}};
			res.writeHead(a.status, {'Content-Type': 'application/json', ...(a.headers || {})});
			res.end(JSON.stringify(a.body ?? {}));
		});
	});
	await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => { seen = []; answers = []; });

const waits: number[] = [];
function client(): Bloomsight {
	const c = new Bloomsight({apiKey: KEY, baseUrl: base});
	waits.length = 0;
	c._setSleep(async ms => { waits.push(ms); });
	return c;
}
const ok = (data: unknown): Answer => ({status: 200, body: {success: true, data}});
const tooSoon = (seconds: number): Answer => ({
	status: 429, headers: {'Retry-After': String(seconds)},
	body: {success: false, code: 'SYNC_TOO_SOON', message: 'Too soon', nextAllowedAt: '2026-12-28T00:00:00.000Z'},
});

describe('sync calls', () => {
	test('getUnsynced reads /sync/pending, with templateId when given', async () => {
		answers.push(ok({items: [{id: 'a', reason: 'FAILED'}], hasMore: false, nextAllowedAt: 'x'}));
		const page = await client().getUnsynced({templateId: 't1'});
		expect(seen[0].method).toBe('GET');
		expect(seen[0].path).toBe('/api/v1/bloomsight/email/sync/pending?templateId=t1');
		expect(page.items[0].id).toBe('a');
	});

	test('a call that comes too soon throws at once, with retryAfter and nextAllowedAt, and is not retried', async () => {
		answers.push(tooSoon(20));
		const err = await client().getUnsynced().catch(e => e);
		expect(err).toBeInstanceOf(BloomsightError);
		expect(err.code).toBe('SYNC_TOO_SOON');
		expect(err.retryAfter).toBe(20);
		expect(err.details?.nextAllowedAt).toBe('2026-12-28T00:00:00.000Z');
		expect(seen.length).toBe(1);
		expect(waits.length).toBe(0);
	});

	test('confirmSynced posts the ids and checks their number first', async () => {
		answers.push(ok({confirmed: 2, ignored: 0}));
		const out = await client().confirmSynced(['a', 'b']);
		expect(seen[0]).toMatchObject({method: 'POST', path: '/api/v1/bloomsight/email/sync/confirm', body: {ids: ['a', 'b']}});
		expect(out.confirmed).toBe(2);
		await expect(client().confirmSynced([])).rejects.toMatchObject({code: 'INVALID_IDS'});
		await expect(client().confirmSynced(Array.from({length: 101}, (_, i) => String(i)))).rejects.toMatchObject({code: 'INVALID_IDS'});
		expect(seen.length).toBe(1);
	});

	test('syncAll passes before, and returns next', async () => {
		answers.push(ok({items: [], next: 'n2', hasMore: true, nextAllowedAt: 'x'}));
		const page = await client().syncAll({before: 'n1', templateId: 't'});
		expect(seen[0].path).toBe('/api/v1/bloomsight/email/sync/all?templateId=t&before=n1');
		expect(page.next).toBe('n2');
		answers.push(ok({items: [], next: null, hasMore: false, nextAllowedAt: 'x'}));
		await client().syncAll();
		expect(seen[1].path).toBe('/api/v1/bloomsight/email/sync/all');
	});

	test('syncAll too soon throws at once even when the wait is short', async () => {
		answers.push(tooSoon(5));
		await expect(client().syncAll()).rejects.toMatchObject({code: 'SYNC_TOO_SOON', retryAfter: 5});
		expect(waits.length).toBe(0);
	});
});

describe('verifyForward', () => {
	const secret = `whsec_${'d'.repeat(48)}`;
	const submission = {id: 's1', type: 'bloomsight.email.submission', createdAt: '2026-12-27T10:00:00.000Z', projectId: 'p', template: {id: 't', name: 'Contact'}, data: {name: 'Asha'}};
	const body = JSON.stringify(submission);
	// The server's scheme: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
	const sign = (s: string, b: string, t: number) => `t=${t},v1=${createHmac('sha256', s).update(`${t}.${b}`).digest('hex')}`;
	const now = Date.UTC(2026, 11, 27, 10, 0, 0);
	const t = Math.floor(now / 1000);

	test('a genuine request returns the submission, from text or bytes', () => {
		expect(verifyForward(secret, body, sign(secret, body, t), {now}).data).toEqual({name: 'Asha'});
		expect(verifyForward(secret, Buffer.from(body), sign(secret, body, t), {now}).id).toBe('s1');
	});
	test('another secret, a changed body, or no header is refused', () => {
		expect(() => verifyForward(secret, body, sign(`whsec_${'e'.repeat(48)}`, body, t), {now})).toThrow(expect.objectContaining({code: 'INVALID_SIGNATURE'}));
		expect(() => verifyForward(secret, body.replace('Asha', 'Eve'), sign(secret, body, t), {now})).toThrow(expect.objectContaining({code: 'INVALID_SIGNATURE'}));
		expect(() => verifyForward(secret, body, undefined, {now})).toThrow(expect.objectContaining({code: 'INVALID_SIGNATURE'}));
	});
	test('an old signature is refused', () => {
		expect(() => verifyForward(secret, body, sign(secret, body, t - 600), {now})).toThrow(expect.objectContaining({code: 'STALE_SIGNATURE'}));
		expect(verifyForward(secret, body, sign(secret, body, t - 600), {now, toleranceSeconds: 900}).id).toBe('s1');
	});
	test('a signed body that is not a submission is refused', () => {
		const other = JSON.stringify({hello: 'world'});
		expect(() => verifyForward(secret, other, sign(secret, other, t), {now})).toThrow(expect.objectContaining({code: 'BAD_BODY'}));
	});
});
