// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// asserts the rules the archive seed follows, and reports what it would take from vs
// code's own store. read-only — it touches neither the memento nor a db

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { readArchivedSessionIds, stateDbBeside } = require('../out/core/archiveSeed.js');

const user = process.env.CHAT_TAGS_USER_DIR
	?? path.join(process.env.APPDATA ?? '', 'Code', 'User');
const root = path.join(user, 'workspaceStorage');

let failures = 0;

function check(label, actual, expected) {
	if (actual === expected) {
		console.log(`  ok   ${label}`);
	} else {
		console.log(`  !!   ${label}: got ${actual}, wanted ${expected}`);
		failures++;
	}
}

// ── seeding rules ────────────────────────────────────────────────────────────

// the store needs vscode for its event emitter, and nothing else. stubbing that one
// class is cheaper than leaving the rule that protects a restore untested
const Module = require('module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
	return request === 'vscode' ? 'vscode' : resolve.call(this, request, ...rest);
};
require.cache.vscode = {
	id: 'vscode', filename: 'vscode', loaded: true,
	exports: { EventEmitter: class { get event() { return () => ({ dispose() {} }); } fire() {} dispose() {} } }
};
const { TagStore } = require('../out/model/categories.js');

function fakeMemento() {
	const values = new Map();
	return {
		get: (key, fallback) => values.has(key) ? values.get(key) : fallback,
		update: (key, value) => { values.set(key, value); return Promise.resolve(); }
	};
}

console.log('── seeding rules ──');
{
	const tags = new TagStore(fakeMemento());

	check('first seed takes both', await tags.seedArchived(['a', 'b']), 2);
	check('a is archived', Boolean(tags.meta('a').archivedAt), true);

	check('a second pass takes nothing', await tags.seedArchived(['a', 'b']), 0);

	// the rule the whole design turns on: a restore here outlives the next read
	await tags.setArchived('a', false);
	check('restore cleared it', Boolean(tags.meta('a').archivedAt), false);
	check('reseeding a restored chat takes nothing', await tags.seedArchived(['a']), 0);
	check('it stays restored', Boolean(tags.meta('a').archivedAt), false);

	// a chat archived over there after the first pass still arrives
	check('a newly archived chat is taken', await tags.seedArchived(['c']), 1);
	check('c is archived', Boolean(tags.meta('c').archivedAt), true);

	// an existing archive date is not overwritten by the seed
	const tags2 = new TagStore(fakeMemento());
	await tags2.setArchived('d', true);
	const stamped = tags2.meta('d').archivedAt;
	await tags2.seedArchived(['d']);
	check('an existing date survives', tags2.meta('d').archivedAt, stamped);

	// metadata that has nothing to do with archiving is left alone
	const tags3 = new TagStore(fakeMemento());
	await tags3.setCategory('e', 'cat_x');
	await tags3.seedArchived(['e']);
	check('other metadata survives', tags3.meta('e').categoryId, 'cat_x');
}

console.log('');
console.log('── archiving a set at once ──');
{
	// the pane's bulk action hands over a list and expects one write and one repaint, not
	// one of each per chat. these are the rules that makes safe
	const tags = new TagStore(fakeMemento());

	check('a set is archived in one pass', await tags.setArchivedMany(['a', 'b', 'c'], true), 3);
	check('a is archived', Boolean(tags.meta('a').archivedAt), true);
	check('c is archived', Boolean(tags.meta('c').archivedAt), true);

	// the same list again changes nothing, so the pane does not repaint over a set that
	// has not moved — and, more to the point, nothing gets restamped
	const stamped = tags.meta('a').archivedAt;
	check('a second pass changes nothing', await tags.setArchivedMany(['a', 'b', 'c'], true), 0);
	check('the original date survives', tags.meta('a').archivedAt, stamped);

	// a list that is only partly archived reports only what it moved
	await tags.setArchived('d', false);
	check('a mixed list counts the movers', await tags.setArchivedMany(['a', 'd', 'e'], true), 2);

	check('restoring a set', await tags.setArchivedMany(['a', 'b'], false), 2);
	check('a is restored', Boolean(tags.meta('a').archivedAt), false);
	check('c is untouched', Boolean(tags.meta('c').archivedAt), true);
	check('restoring what is already live', await tags.setArchivedMany(['a', 'b'], false), 0);

	check('an empty list is a no-op', await tags.setArchivedMany([], true), 0);

	// the seed's one-way flag is not the bulk action's business, and archiving by hand
	// here must not look like a chat vs code told us about
	check('no seed flag is set', Boolean(tags.meta('c').vscodeArchiveSeeded), false);

	// metadata that has nothing to do with archiving survives the pass
	await tags.setCategory('f', 'cat_x');
	await tags.setArchivedMany(['f'], true);
	check('other metadata survives', tags.meta('f').categoryId, 'cat_x');
}

console.log('');
console.log('── categorising a set at once ──');
{
	const tags = new TagStore(fakeMemento());
	check('a set is categorised', await tags.setCategoryMany(['a', 'b'], 'cat_x'), 2);
	check('a took it', tags.meta('a').categoryId, 'cat_x');
	check('the same again moves nothing', await tags.setCategoryMany(['a', 'b'], 'cat_x'), 0);
	check('a mixed list counts the movers', await tags.setCategoryMany(['a', 'c'], 'cat_y'), 2);
	check('clearing a set', await tags.setCategoryMany(['a', 'c'], undefined), 2);
	check('a has no category', tags.meta('a').categoryId, undefined);
	check('clearing what is already clear', await tags.setCategoryMany(['a'], undefined), 0);

	// archiving and categorising are separate axes and must stay that way
	await tags.setArchived('a', true);
	await tags.setCategoryMany(['a'], 'cat_z');
	check('archive state survives a recategorise', Boolean(tags.meta('a').archivedAt), true);
}

// ── what the seed would take ─────────────────────────────────────────────────

console.log('');
console.log('── archived sessions ──');
let workspaces = 0;
let archivedTotal = 0;
let takenTotal = 0;
let missingTotal = 0;

for (const hash of fs.readdirSync(root)) {
	const sessions = path.join(root, hash, 'chatSessions');
	if (!fs.existsSync(sessions)) {
		continue;
	}
	workspaces++;

	const database = stateDbBeside(sessions);
	let archived;
	try {
		archived = await readArchivedSessionIds(database);
	} catch (error) {
		console.log(`${hash}: ${error.message}`);
		continue;
	}
	archivedTotal += archived.length;
	if (!archived.length) {
		continue;
	}

	// the seed only takes ids that are in the list, so a stale or misread page cannot
	// archive a row that was never ours. report both sides of that filter
	const onDisk = new Set(
		fs.readdirSync(sessions)
			.filter(name => name.endsWith('.jsonl'))
			.map(name => name.slice(0, -'.jsonl'.length))
	);
	const taken = archived.filter(id => onDisk.has(id));
	takenTotal += taken.length;
	missingTotal += archived.length - taken.length;

	console.log(`${hash}: ${archived.length} archived, ${taken.length} in the list`);
	for (const id of archived) {
		console.log(`    ${onDisk.has(id) ? '+' : '-'} ${id}`);
	}
}

console.log('');
console.log(`workspaces with chatSessions: ${workspaces}`);
console.log(`archived in vs code: ${archivedTotal}`);
console.log(`  the seed would take: ${takenTotal}`);
console.log(`  skipped, not in the list: ${missingTotal}`);

if (failures) {
	console.error(`FAIL: ${failures} check(s) failed`);
	process.exit(1);
}
console.log('OK');
