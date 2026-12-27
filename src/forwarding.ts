import {createHmac, timingSafeEqual} from 'node:crypto';

import {BloomsightError} from './error';
import type {Submission} from './types';

/**
 * Checks a request Bloomsight forwarded to your server and returns the submission
 * (blooms.ai documentation/bloomsight/forwarding.md §4.2).
 *
 * Pass the body exactly as it arrived (the raw bytes or text, before any JSON
 * parsing) and the `Blooms-Signature` header. Throws `BloomsightError`:
 *   INVALID_SIGNATURE  the header is missing, malformed, or does not match the secret
 *   STALE_SIGNATURE    signed more than `toleranceSeconds` (default 300) away from now
 *   BAD_BODY           the body is not a Bloomsight submission
 *
 *   app.post('/bloomsight', express.raw({type: 'application/json'}), (req, res) => {
 *     const submission = verifyForward(process.env.BLOOMSIGHT_FORWARD_SECRET, req.body, req.get('Blooms-Signature'));
 *     await saveOnce(submission.id, submission);   // the same id can arrive twice
 *     res.sendStatus(204);
 *   });
 */
export function verifyForward(
	secret: string,
	rawBody: string | Uint8Array,
	signatureHeader: string | null | undefined,
	options: {toleranceSeconds?: number; now?: number} = {},
): Submission {
	const body = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
	const parts = Object.fromEntries(String(signatureHeader ?? '').split(',').map(p => p.trim().split('=') as [string, string]));
	const t = Number(parts.t);
	if (!secret || !Number.isFinite(t) || !/^[0-9a-f]{64}$/.test(parts.v1 ?? '')) {
		throw new BloomsightError('INVALID_SIGNATURE', 'The Blooms-Signature header is missing or malformed');
	}
	const want = createHmac('sha256', secret).update(`${t}.${body}`).digest();
	const got = Buffer.from(parts.v1, 'hex');
	if (want.length !== got.length || !timingSafeEqual(want, got)) {
		throw new BloomsightError('INVALID_SIGNATURE', 'The signature does not match: wrong secret, or the body was changed (pass the raw body, not re-serialised JSON)');
	}
	const tolerance = options.toleranceSeconds ?? 300;
	const now = (options.now ?? Date.now()) / 1000;
	if (Math.abs(now - t) > tolerance) {
		throw new BloomsightError('STALE_SIGNATURE', `Signed ${Math.round(Math.abs(now - t))} seconds away from now; check your server's clock`);
	}
	let parsed: Submission;
	try { parsed = JSON.parse(body); } catch { throw new BloomsightError('BAD_BODY', 'The body is not JSON'); }
	if (!parsed || parsed.type !== 'bloomsight.email.submission' || typeof parsed.id !== 'string') {
		throw new BloomsightError('BAD_BODY', 'The body is not a Bloomsight submission');
	}
	return parsed;
}
