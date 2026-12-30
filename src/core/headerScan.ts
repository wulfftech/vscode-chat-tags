// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

import * as fs from 'fs';

// the first line of a session file is the whole session as it stood when the line was
// written. for a new chat that is a stub, but vs code writes a fork that way, and rewrites
// any session that way once its patch log passes 1024 entries — history, picker state and
// all, on one line that can run to many megabytes
//
// so it is walked as bytes rather than parsed: one pass notes where the few values wanted
// sit, and only those are read back and turned into objects

export interface Span {
	start: number;
	length: number;
}

export interface HeaderRequest {
	// message.text
	text?: Span;
	isSystemInitiated?: Span;
	promptTokens?: Span;
	// written once the answer is over
	result?: Span;
	// the elements of the response array, oldest first, trailing ones only
	parts: Span[];
}

export interface HeaderScan {
	customTitle?: Span;
	sessionId?: Span;
	creationDate?: Span;
	permissionLevel?: Span;
	selectedModel?: Span;
	requests: HeaderRequest[];
	// the line was walked to its end. false means the ceiling was hit, or the file stops
	// mid-record, and whatever is here is the oldest part of the history
	complete: boolean;
}

// a ceiling against a pathological file, not a limit anyone with real data should reach.
// same reasoning as the ceiling in archiveSeed.ts, against a different store
export const MAX_HEADER_SCAN_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
// ["v","requests",n,"response",m] is the deepest path anything here wants
const MAX_DEPTH = 5;
const MAX_KEY_BYTES = 64;
// a long agent turn runs to hundreds of parts, and only the trailing ones get read
const KEEP_PARTS = 256;

const QUOTE = 0x22;
const BACKSLASH = 0x5C;
const COMMA = 0x2C;
const COLON = 0x3A;
const OPEN_BRACE = 0x7B;
const CLOSE_BRACE = 0x7D;
const OPEN_BRACKET = 0x5B;
const CLOSE_BRACKET = 0x5D;
const NEWLINE = 0x0A;

interface Frame {
	array: boolean;
	start: number;
	// the key or index of the value being read inside this frame
	key: string | number;
	expectKey: boolean;
}

type Visit = (path: (string | number)[], start: number, end: number) => void;

// calls visit once for every value on the first line down to MAX_DEPTH, containers after
// their contents. nothing is decoded but the keys on the way to those values
async function walkFirstLine(filePath: string, maxBytes: number, visit: Visit): Promise<boolean> {
	const handle = await fs.promises.open(filePath, 'r');
	try {
		const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
		const stack: Frame[] = [];
		let position = 0;
		let inString = false;
		// backslashes at the end of the last chunk, which decide whether a quote opening
		// the next one is escaped
		let carried = 0;
		let keyPieces: Buffer[] | undefined;
		let keyBytes = 0;
		// where the string or number now being read began, -1 between values
		let valueStart = -1;

		const report = (start: number, end: number): void => {
			if (stack.length <= MAX_DEPTH) {
				visit(stack.map(frame => frame.key), start, end);
			}
		};
		const endScalar = (end: number): void => {
			if (valueStart !== -1) {
				report(valueStart, end);
				valueStart = -1;
			}
		};

		while (position < maxBytes) {
			const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, position);
			if (bytesRead === 0) {
				return false;
			}
			const chunk = buffer.subarray(0, bytesRead);
			let i = 0;

			while (i < bytesRead) {
				if (inString) {
					// the bulk of a big header is string content, so it is jumped over
					const quote = chunk.indexOf(QUOTE, i);
					const end = quote === -1 ? bytesRead : quote;
					let slashes = 0;
					while (end - 1 - slashes >= i && chunk[end - 1 - slashes] === BACKSLASH) {
						slashes++;
					}
					if (end - slashes === i && i === 0) {
						slashes += carried;
					}
					if (keyPieces && keyBytes < MAX_KEY_BYTES) {
						const stop = quote === -1 ? end : quote + 1;
						keyPieces.push(Buffer.from(chunk.subarray(i, Math.min(stop, i + MAX_KEY_BYTES))));
						keyBytes += stop - i;
					}
					if (quote === -1) {
						carried = slashes;
						break;
					}
					carried = 0;
					i = quote + 1;
					if (slashes % 2 === 1) {
						continue;
					}
					inString = false;
					if (keyPieces) {
						const raw = Buffer.concat(keyPieces).toString('utf8');
						stack[stack.length - 1]!.key = raw.slice(0, -1);
						keyPieces = undefined;
						valueStart = -1;
					}
					continue;
				}

				const byte = chunk[i]!;
				const absolute = position + i;
				if (byte === QUOTE) {
					inString = true;
					const frame = stack[stack.length - 1];
					if (frame && !frame.array && frame.expectKey) {
						keyPieces = stack.length <= MAX_DEPTH ? [] : undefined;
						keyBytes = 0;
					} else {
						valueStart = absolute;
					}
				} else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
					const array = byte === OPEN_BRACKET;
					stack.push({ array, start: absolute, key: array ? 0 : '', expectKey: !array });
				} else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
					endScalar(absolute);
					const frame = stack.pop();
					if (!frame || !stack.length) {
						return Boolean(frame);
					}
					report(frame.start, absolute + 1);
				} else if (byte === COMMA) {
					endScalar(absolute);
					const frame = stack[stack.length - 1];
					if (frame?.array) {
						frame.key = (frame.key as number) + 1;
					} else if (frame) {
						frame.expectKey = true;
					}
				} else if (byte === COLON) {
					const frame = stack[stack.length - 1];
					if (frame) {
						frame.expectKey = false;
					}
				} else if (byte === NEWLINE) {
					return false;
				} else if (valueStart === -1) {
					valueStart = absolute;
				}
				i++;
			}
			position += bytesRead;
		}
		return false;
	} finally {
		await handle.close();
	}
}

export async function scanHeader(filePath: string, maxBytes = MAX_HEADER_SCAN_BYTES): Promise<HeaderScan> {
	const scan: HeaderScan = { requests: [], complete: false };

	scan.complete = await walkFirstLine(filePath, maxBytes, (path, start, end) => {
		if (path[0] !== 'v') {
			return;
		}
		const span = { start, length: end - start };
		const [, field, index, inner, leaf] = path;

		if (path.length === 2) {
			if (field === 'customTitle' || field === 'sessionId' || field === 'creationDate') {
				scan[field] = span;
			}
			return;
		}
		if (field === 'inputState') {
			if (path.length === 3 && (index === 'permissionLevel' || index === 'selectedModel')) {
				scan[index] = span;
			}
			return;
		}
		if (field !== 'requests' || typeof index !== 'number') {
			return;
		}

		const request = scan.requests[index] ??= { parts: [] };
		if (path.length === 4 && (inner === 'isSystemInitiated' || inner === 'promptTokens' || inner === 'result')) {
			request[inner] = span;
		} else if (path.length === 5 && inner === 'message' && leaf === 'text') {
			request.text = span;
		} else if (path.length === 5 && inner === 'response') {
			request.parts.push(span);
			if (request.parts.length > KEEP_PARTS) {
				request.parts.shift();
			}
		}
	});

	return scan;
}

export async function readValue(handle: fs.promises.FileHandle, span: Span | undefined, maxBytes: number): Promise<unknown> {
	if (!span || span.length > maxBytes) {
		return undefined;
	}
	const buffer = Buffer.alloc(span.length);
	await handle.read(buffer, 0, span.length, span.start);
	try {
		return JSON.parse(buffer.toString('utf8'));
	} catch {
		return undefined;
	}
}
