// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// which folders are listed and watched, against a made-up user directory

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const s = require('./sessionFixtures');

const { resolveSessionDirectories } = require('../out/core/locations');
const { listSessions } = require('../out/core/sessions');

// <User>/workspaceStorage/<hash> and <User>/globalStorage, as vs code lays them out
function userDirectory(t) {
	const user = s.directory(t);
	const hash = path.join(user, 'workspaceStorage', 'abc');
	fs.mkdirSync(hash, { recursive: true });
	fs.writeFileSync(path.join(hash, 'workspace.json'), JSON.stringify({ folder: 'file:///d%3A/work' }));
	return {
		user,
		sessions: path.join(hash, 'chatSessions'),
		emptyWindow: path.join(user, 'globalStorage', 'emptyWindowChatSessions'),
		options: {
			storageFsPath: path.join(hash, 'wulfftech.chat-tags'),
			globalStorageFsPath: path.join(user, 'globalStorage', 'wulfftech.chat-tags'),
			workspaceFolderUri: 'file:///d%3A/work'
		}
	};
}

test('a folder with no chat yet is still listed, so the first one appears', async t => {
	const dirs = userDirectory(t);
	const found = resolveSessionDirectories(dirs.options);
	assert.deepStrictEqual(found.directories, [dirs.sessions, dirs.emptyWindow]);
	assert.deepStrictEqual(await listSessions(dirs.sessions), []);
});

test('matching another window by folder is for the development host only', t => {
	const dirs = userDirectory(t);
	fs.mkdirSync(dirs.sessions);
	// a second window on the same folder: its own storage hash, no chats of its own
	const other = path.join(dirs.user, 'workspaceStorage', 'multi-root');
	const options = { ...dirs.options, storageFsPath: path.join(other, 'wulfftech.chat-tags') };

	const shipped = resolveSessionDirectories(options);
	assert.strictEqual(shipped.directories[0], path.join(other, 'chatSessions'));

	const developing = resolveSessionDirectories({ ...options, development: true });
	assert.deepStrictEqual([developing.directories[0], developing.workspaceSource], [dirs.sessions, 'folder-match']);
});
