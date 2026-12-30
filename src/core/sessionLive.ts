// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

import * as fs from 'fs';
import { scanHeader } from './headerScan';

// what the bytes appended to a session file say about the state it is in right now.
// two questions off one pass: whether "Allow All Commands in this Session" is live, and
// whether the newest turn is running, parked on a confirmation, or finished

// ── auto-approval ────────────────────────────────────────────────────────────

// "Allow All Commands in this Session" is held in a Map on the workbench's terminal chat
// service and never written anywhere, so there is no flag to read back. what does reach
// disk is the disable link the confirmation bakes into every command that button
// auto-approves, and the command id survives translation where the sentence around it
// does not — the English strings are nls entries and change with the display language
//
// the id alone is not enough: a chat that merely quotes it would match. the list of
// commands the link is trusted to run carries bare quotes, which no quoted text can
const APPROVAL_MARKER = '"enabledCommands":["workbench.action.terminal.chat.disableSessionAutoApproval"]';

// the marker lives in autoApproveInfo, which is written *before* the toolId of the same
// invocation — measured on the real sessions here. so
// a toolId closes a window and is judged on whether a marker turned up since the last one
const TERMINAL_TOOL = '"toolId":"run_in_terminal"';

// ── turn state ───────────────────────────────────────────────────────────────

// a turn opens with a bare append to the requests array and closes when its result is
// written. nothing else in the file carries that boundary: the header goes stale at
// creation, and toolInvocationSerialized only reaches disk once the tool has finished —
// all 15,417 of them here are isComplete, so a tool call sitting on an approval prompt
// leaves no record of its own to find
const REQUEST_APPEND = '{"kind":2,"k":["requests"],';
const REQUEST_RESULT = ',"result"],"v":';

// ChatResponseModel._modelState, patched per request: 0 running, 1 completed,
// 2 cancelled, 3 errored, 4 parked on a confirmation. 4 is the workbench's own
// requestNeedsInput, the thing behind the Needs Input badge on its agents status bar
//
// only the patch log is honest about it. the whole-session serialiser rewrites both 0
// and 4 to {value:2} on the way out, so a header restored from disk claims every
// unfinished turn was cancelled
const MODEL_STATE = ',"modelState"],"v":{"value":';

const RUNNING = 0x30; // '0'
const NEEDS_INPUT = 0x34; // '4'

// ── context usage ────────────────────────────────────────────────────────────

// how big the prompt was for the newest turn, patched over and over while that turn runs
// — eleven times in one request in the largest file here, fifty-two in another. it is the
// only number in a session file that moves while you watch it, which is exactly why it is
// read from the tail: the newest one sits at the end of a file that is tens of megabytes
//
// the closing bracket is part of the needle so promptTokenDetails, which shares the
// prefix and carries an array of percentages, cannot be mistaken for it
const PROMPT_TOKENS = ',"promptTokens"],"v":';
// 999 billion tokens is not a prompt, so a longer run than this is a malformed record
const MAX_TOKEN_DIGITS = 12;

// all six needles were counted two ways across the session files on this machine — raw
// byte search against a structural pass over record heads — and agreed exactly: 208
// appends, 192 results, 264 model states, and 1102 prompt sizes over 120 MB. none of
// them can appear inside a payload, because every quote in a json string is escaped and
// all six carry bare ones
const NEEDLE_LENGTHS = [
	APPROVAL_MARKER.length,
	TERMINAL_TOOL.length,
	REQUEST_APPEND.length,
	REQUEST_RESULT.length,
	// the model state needs the digit after it, so it straddles one byte further
	MODEL_STATE.length + 1,
	// and the prompt size needs its whole run of digits
	PROMPT_TOKENS.length + MAX_TOKEN_DIGITS
];

const CHUNK_BYTES = 256 * 1024;
// enough that a pattern straddling a chunk boundary is still whole in the next pass
const OVERLAP = Math.max(...NEEDLE_LENGTHS) - 1;

// how far back the first sight of a session reads. the approval verdict is thrown away
// from it — see seed() — but a turn that was already in flight when this window opened
// has no other way to be seen, and a window killed mid-confirmation restores with that
// confirmation still up
const SEED_BYTES = 256 * 1024;

// the turn currently open on a session, absent once the newest one has finished
export type OpenTurn = 'working' | 'waiting';

export interface TailScan {
	// what the appended bytes say the approval state became, absent when they said
	// nothing either way
	approving?: boolean;
	// the turn state those bytes leave the session in. carried in as well as out, because
	// a delta can easily hold no turn record at all
	open?: OpenTurn;
	// newest prompt size in those bytes, absent when they carried none. unlike the turn
	// state this is never carried in: absent means "these bytes said nothing", and the
	// caller keeps whatever it already knew
	promptTokens?: number;
	// only ever advanced to a record boundary, so a half-written line is re-read next time
	offset: number;
}

// a turn still open when vs code folded the log into one snapshot. its records are gone,
// so only the newest request in the snapshot can say whether it finished. forgetting the
// turn outright would lose a live one: long turns are what fill the log
async function stillOpen(filePath: string, open?: OpenTurn): Promise<OpenTurn | undefined> {
	if (!open) {
		return undefined;
	}
	const { requests, complete } = await scanHeader(filePath);
	// a snapshot caught half written says nothing yet
	if (!complete) {
		return open;
	}
	const newest = requests[requests.length - 1];
	return newest && !newest.result ? open : undefined;
}

// reads the bytes appended since `from`. session files grow by appending, so this costs the
// size of the delta rather than the size of the session — the markers sit deep in request
// payloads and re-reading a 10mb file on every keystroke is not an option
export async function scanTail(filePath: string, from: number, open?: OpenTurn): Promise<TailScan> {
	const handle = await fs.promises.open(filePath, 'r');
	try {
		const { size } = await handle.stat();
		// shorter than last time means truncated or rewritten, and offset 0 with a turn open
		// means the last look caught a rewrite before its first line was whole. either way
		// the snapshot is asked first, then whatever has been appended behind it is read
		const rewritten = size < from || (from === 0 && open !== undefined);
		if (rewritten) {
			open = await stillOpen(filePath, open);
			from = 0;
		}
		if (size <= from) {
			return { open, offset: from };
		}

		// the search stays on the raw bytes instead of decoding to a string. every needle
		// is ascii, so a byte search finds exactly what a text search finds, and every
		// index it yields is already the byte offset a later resume can seek to. decoding
		// first made each index a *character* count, which falls short of the byte offset
		// by one for every extra byte of every multi-byte character in the range — 28 of
		// the 62 sessions on this machine carry enough non-ascii to resume mid-record, and
		// a resume landing between a marker and the command it approved sees that command
		// with no marker ahead of it, which clears the badge on a session still approving
		const buffer = Buffer.alloc(CHUNK_BYTES + OVERLAP);
		let position = from;
		// bytes held over from the previous chunk, sitting at the head of the buffer
		let carried = 0;
		// absolute offset of the first byte of the buffer
		let chunkStart = from;
		// absolute offset past every event already accounted for, so the overlap between
		// chunks cannot count the same marker twice
		let scannedTo = from;
		let pendingMarker = false;
		let approving: boolean | undefined;
		let promptTokens: number | undefined;
		let lastNewline = -1;

		while (position < size) {
			const { bytesRead } = await handle.read(buffer, carried, CHUNK_BYTES, position);
			if (bytesRead === 0) {
				break;
			}
			const view = buffer.subarray(0, carried + bytesRead);
			position += bytesRead;

			for (const event of events(view)) {
				const absolute = chunkStart + event.index;
				if (absolute < scannedTo) {
					continue;
				}
				scannedTo = absolute + event.length;
				switch (event.kind) {
					case 'marker':
						pendingMarker = true;
						break;
					case 'terminal':
						approving = pendingMarker;
						pendingMarker = false;
						break;
					case 'append':
						open = 'working';
						break;
					case 'result':
						open = undefined;
						break;
					case 'state':
						// a session opened after months re-emits value 4 for every old
						// confirmation widget nobody ever clicked — seven of them in one
						// burst in the largest file here, all on turns that closed long ago.
						// a state record only counts while a turn is actually open
						if (open) {
							open = event.value === NEEDS_INPUT ? 'waiting'
								: event.value === RUNNING ? 'working'
									: undefined;
						}
						break;
					case 'tokens':
						// no open-turn guard here, unlike the state record above. an old
						// prompt size is not a stale claim about a turn that has ended, it
						// is simply the last measurement anyone took of this conversation
						promptTokens = event.value;
						break;
				}
			}

			const newline = view.lastIndexOf(0x0a);
			if (newline !== -1) {
				lastNewline = chunkStart + newline;
			}

			carried = Math.min(OVERLAP, view.length);
			// copy() is safe across overlapping ranges of one buffer, so the tail slides
			// to the front rather than needing a second allocation per chunk
			view.copy(buffer, 0, view.length - carried);
			chunkStart += view.length - carried;
		}

		return {
			// a rewritten file is history again, and an old marker in it is not a live approval
			approving: rewritten ? undefined : approving,
			open,
			promptTokens,
			offset: lastNewline === -1 ? from : lastNewline + 1
		};
	} finally {
		await handle.close();
	}
}

type EventKind = 'marker' | 'terminal' | 'append' | 'result' | 'state' | 'tokens';

interface Event {
	index: number;
	length: number;
	kind: EventKind;
	// for 'state', the digit after MODEL_STATE read as a byte; for 'tokens', the run of
	// digits after PROMPT_TOKENS read as a number
	value?: number;
}

// every needle in one ordered pass — order is the whole signal, for both readings. a
// terminal command with no marker ahead of it is one the session approval did not cover,
// and a model state with no open turn ahead of it belongs to a turn that already ended
function events(view: Buffer): Event[] {
	const found: Event[] = [];
	collect(view, APPROVAL_MARKER, 'marker', found);
	collect(view, TERMINAL_TOOL, 'terminal', found);
	collect(view, REQUEST_APPEND, 'append', found);
	collect(view, REQUEST_RESULT, 'result', found);
	collect(view, MODEL_STATE, 'state', found);
	collect(view, PROMPT_TOKENS, 'tokens', found);
	return found.sort((a, b) => a.index - b.index);
}

// the run of digits starting at `start`, and how long it was. absent when the run reaches
// the end of the buffer, because a number cut by a chunk boundary is a different number —
// leaving it unclaimed lets scannedTo stay put so the overlap reads the whole record next
// pass, exactly as the model state's missing digit does
function digitRun(view: Buffer, start: number): { value: number; length: number } | undefined {
	let at = start;
	let value = 0;
	while (at < view.length && view[at]! >= 0x30 && view[at]! <= 0x39) {
		value = value * 10 + (view[at]! - 0x30);
		at++;
		if (at - start > MAX_TOKEN_DIGITS) {
			return undefined;
		}
	}
	return at > start && at < view.length ? { value, length: at - start } : undefined;
}

// latin1 holds one needle character to one byte, which is what every needle already is,
// so the index handed back is a byte offset rather than a character count
function collect(view: Buffer, needle: string, kind: EventKind, into: Event[]): void {
	let at = view.indexOf(needle, 0, 'latin1');
	while (at !== -1) {
		if (kind === 'state') {
			const digit = at + needle.length;
			// the digit fell off the end of this chunk. dropped rather than guessed, and
			// scannedTo is left alone so the overlap finds the whole thing next pass
			if (digit < view.length) {
				into.push({ index: at, length: needle.length + 1, kind, value: view[digit] });
			}
		} else if (kind === 'tokens') {
			const run = digitRun(view, at + needle.length);
			if (run) {
				into.push({ index: at, length: needle.length + run.length, kind, value: run.value });
			}
		} else {
			into.push({ index: at, length: needle.length, kind });
		}
		at = view.indexOf(needle, at + needle.length, 'latin1');
	}
}

// ── tracker ──────────────────────────────────────────────────────────────────

interface TrackedSession {
	sessionId: string;
	filePath: string;
	fileSize: number;
}

// the workbench's approval map is per-window and the extension host restarts with the
// window, so anything written before this process started belongs to a window that no
// longer exists. baselining at activation is what turns a one-way trace into a live reading
export class SessionLiveTracker {
	private offsets = new Map<string, number>();
	private approving = new Map<string, boolean>();
	private open = new Map<string, OpenTurn>();
	private tokens = new Map<string, number>();
	private started = false;

	// first pass reads the tail of each file and keeps the turn state and the prompt size
	// out of it. an approval marker down there would be a lie about a window that has
	// gone, but a turn left open is a fact, and so is the last prompt size anyone
	// measured — neither has any other way to be learnt when the extension host has
	// started underneath a chat that was already running
	//
	// the seed window is 256 kb, so a session whose newest prompt size sits further back
	// than that starts with no reading at all. two of the eighteen on this machine do.
	// the row shows its model without a percentage until the chat next says something
	//
	// the offset still lands at the end of the file, exactly where it did before any of
	// this was read. resuming from inside the seed window instead would hand those same
	// history bytes to the approval reading on the very next refresh
	private async seed(sessions: TrackedSession[]): Promise<void> {
		this.started = true;
		await Promise.all(sessions.map(async session => {
			this.offsets.set(session.sessionId, session.fileSize);
			try {
				const scan = await scanTail(session.filePath, Math.max(0, session.fileSize - SEED_BYTES));
				if (scan.open) {
					this.open.set(session.sessionId, scan.open);
				}
				if (scan.promptTokens !== undefined) {
					this.tokens.set(session.sessionId, scan.promptTokens);
				}
			} catch {
				// unreadable at startup says nothing, and the list beats a thrown refresh
			}
		}));
	}

	async update(sessions: TrackedSession[]): Promise<void> {
		if (!this.started) {
			await this.seed(sessions);
			return;
		}

		const live = new Set(sessions.map(session => session.sessionId));
		for (const id of [...this.offsets.keys()]) {
			if (!live.has(id)) {
				this.offsets.delete(id);
				this.approving.delete(id);
				this.open.delete(id);
				this.tokens.delete(id);
			}
		}

		await Promise.all(sessions.map(async session => {
			// a file first seen after activation was written entirely by this window, so it
			// is read from the top rather than seeded away
			const from = this.offsets.get(session.sessionId) ?? 0;
			if (session.fileSize === from) {
				return;
			}
			try {
				const scan = await scanTail(session.filePath, from, this.open.get(session.sessionId));
				this.offsets.set(session.sessionId, scan.offset);
				if (scan.approving !== undefined) {
					this.approving.set(session.sessionId, scan.approving);
				}
				if (scan.open) {
					this.open.set(session.sessionId, scan.open);
				} else {
					this.open.delete(session.sessionId);
				}
				// a delta with no prompt size in it is silence, not a reset — most appends
				// to a session file are response text and carry no measurement at all
				if (scan.promptTokens !== undefined) {
					this.tokens.set(session.sessionId, scan.promptTokens);
				}
			} catch {
				// a session file that cannot be read says nothing about either question, and
				// the list is more useful than a thrown refresh
			}
		}));
	}

	isApproving(sessionId: string): boolean {
		return this.approving.get(sessionId) === true;
	}

	// absent means the newest turn has finished, or nothing has been seen since startup
	openTurn(sessionId: string): OpenTurn | undefined {
		return this.open.get(sessionId);
	}

	// the newest prompt size read off the tail. absent means this session has not written
	// one where the tail could see it, which is the usual answer for a provider that does
	// not report token counts at all
	promptTokens(sessionId: string): number | undefined {
		return this.tokens.get(sessionId);
	}
}
