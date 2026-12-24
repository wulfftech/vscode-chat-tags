// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// what the automatic sweep does after a generation that produced no subtitle. every
// attempt is a billable request, so each failure waits longer than the last and then the
// attempts stop. kept free of vscode, like the rest of core

export const RETRY_BASE_MS = 60_000;
export const RETRY_FACTOR = 5;
export const RETRY_CAP_MS = 15 * 60_000;
export const MAX_ATTEMPTS = 4;

// how long to wait after this many failures, or undefined once there are no more tries
export function retryDelay(failures: number): number | undefined {
	if (failures >= MAX_ATTEMPTS) {
		return undefined;
	}
	return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * RETRY_FACTOR ** (failures - 1));
}

interface Attempt {
	// the session mtime that was tried. a session that has moved since is a new question
	contentAt: number;
	failures: number;
	retryAt: number;
}

export class RetryLedger {
	private readonly attempts = new Map<string, Attempt>();

	due(sessionId: string, contentAt: number, now: number): boolean {
		const attempt = this.attempts.get(sessionId);
		return !attempt || attempt.contentAt !== contentAt || now >= attempt.retryAt;
	}

	failed(sessionId: string, contentAt: number, now: number): void {
		const previous = this.attempts.get(sessionId);
		const failures = previous?.contentAt === contentAt ? previous.failures + 1 : 1;
		const delay = retryDelay(failures);
		const retryAt = delay === undefined ? Infinity : now + delay;
		this.attempts.set(sessionId, { contentAt, failures, retryAt });
	}

	// for a failure that trying again cannot change
	giveUp(sessionId: string, contentAt: number): void {
		this.attempts.set(sessionId, { contentAt, failures: MAX_ATTEMPTS, retryAt: Infinity });
	}

	succeeded(sessionId: string): void {
		this.attempts.delete(sessionId);
	}
}
