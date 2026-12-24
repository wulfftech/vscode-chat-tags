// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

import * as fs from 'fs';
import * as path from 'path';
import { parseLocalSessionUri } from './sessionUri';
import { readItem } from './sqliteRead';

// vs code keeps its own chat archive, and nothing reconciles it with ours: it writes
// [{resource,archived,pinned,read}] under the key below into the workspace-scoped
// state.vscdb, while ours is an archivedAt in globalState. a machine that archived its
// chats over there therefore showed every one of them live in this pane
//
// there is no api for it. vscode.d.ts carries no mention of archive at all, and the
// workbench path throws for a local chat, which has no registered item controller —
// setChatSessionItemArchived is only reachable for contributed session types. reading
// the file is the only route, and it is read-only and one-way on purpose

const STATE_DB = 'state.vscdb';
const STATE_KEY = 'agentSessions.state.cache';
// largest here is 5.4 MB across 24 workspaces; the ceiling is only so a pathological
// file cannot be pulled into memory whole
const MAX_DB_BYTES = 64 * 1024 * 1024;
// a rollback journal with this at its head means a write is part way through
const JOURNAL_MAGIC = Buffer.from([0xD9, 0xD5, 0x05, 0xF9, 0x20, 0xA1, 0x63, 0xD7]);
const ATTEMPTS = 3;
const RETRY_MS = 200;

export interface StateEntry {
	resource?: unknown;
	archived?: unknown;
}

// the sessions directory is workspaceStorage/<hash>/chatSessions, and the database is
// its sibling — same reason as locations.ts, we never want to recompute the hash
export function stateDbBeside(sessionsDir: string): string {
	return path.join(path.dirname(sessionsDir), STATE_DB);
}

// ── reading ──────────────────────────────────────────────────────────────────

async function optionalFile(filePath: string): Promise<Buffer | undefined> {
	try {
		return await fs.promises.readFile(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}

async function readImage(dbPath: string): Promise<Buffer | undefined> {
	const before = await fs.promises.stat(dbPath);
	if (before.size > MAX_DB_BYTES) {
		throw new Error(`database is ${Math.round(before.size / 1024 / 1024)} MB, over the ${MAX_DB_BYTES / 1024 / 1024} MB limit`);
	}
	const db = await fs.promises.readFile(dbPath);
	const wal = await optionalFile(`${dbPath}-wal`);
	const journal = await optionalFile(`${dbPath}-journal`);
	if (journal?.subarray(0, 8).equals(JOURNAL_MAGIC) || (await fs.promises.stat(dbPath)).mtimeMs !== before.mtimeMs) {
		throw new Error('database was being written');
	}
	return readItem(db, STATE_KEY, wal);
}

// the archive list vs code holds, empty when it holds none. throws with the reason when
// the database cannot be read, so the log can tell the two apart
export async function readStateEntries(dbPath: string): Promise<StateEntry[]> {
	let value: Buffer | undefined;
	for (let attempt = 1; ; attempt++) {
		try {
			value = await readImage(dbPath);
			break;
		} catch (error) {
			// a write landing mid-read looks like any kind of damage, and passes
			if (attempt === ATTEMPTS || (error as NodeJS.ErrnoException).code === 'ENOENT') {
				throw error;
			}
			await new Promise(resolve => setTimeout(resolve, RETRY_MS));
		}
	}
	if (value === undefined) {
		return [];
	}
	const parsed: unknown = JSON.parse(value.toString('utf8'));
	if (!Array.isArray(parsed)) {
		throw new Error(`${STATE_KEY} is not a list`);
	}
	return parsed;
}

// the loader accepts a string or a revived uri object, so both shapes reach the file
function resourceString(resource: unknown): string | undefined {
	if (typeof resource === 'string') {
		return resource;
	}
	if (!resource || typeof resource !== 'object') {
		return undefined;
	}
	const parts = resource as { scheme?: unknown; authority?: unknown; path?: unknown };
	if (typeof parts.scheme !== 'string' || typeof parts.authority !== 'string' || typeof parts.path !== 'string') {
		return undefined;
	}
	return `${parts.scheme}://${parts.authority}${parts.path}`;
}

// session ids of the chats vs code has archived in this workspace
export async function readArchivedSessionIds(dbPath: string): Promise<string[]> {
	const entries = await readStateEntries(dbPath);

	const ids: string[] = [];
	for (const entry of entries) {
		if (entry.archived !== true) {
			continue;
		}
		const uri = resourceString(entry.resource);
		const sessionId = uri ? parseLocalSessionUri(uri) : undefined;
		if (sessionId) {
			ids.push(sessionId);
		}
	}
	return ids;
}
