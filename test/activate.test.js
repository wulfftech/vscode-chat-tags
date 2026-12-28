// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// what the manifest declares and what activation registers when installed

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const h = require('./harness');
const s = require('./sessionFixtures');

const manifest = require('../package.json');
const { activate } = require('../out/extension');

const SPIKE = 'chatTags.runNavigationSpike';

async function activated(t, extensionMode, setKeysForSync = () => { }) {
	const dir = s.directory(t);
	const commands = [];
	const context = {
		extensionMode,
		extensionUri: {},
		storageUri: { fsPath: path.join(dir, 'workspaceStorage', 'abc', 'ext') },
		globalStorageUri: { fsPath: path.join(dir, 'globalStorage', 'ext') },
		globalState: { ...h.memento(), setKeysForSync },
		subscriptions: []
	};
	const contexts = [];
	h.state.execute = async (command, ...args) => { contexts.push([command, ...args]); };
	h.stub.commands.registerCommand = id => { commands.push(id); return { dispose() { } }; };
	t.after(() => { h.state.execute = async () => undefined; });
	await activate(context);
	return { commands, contexts };
}

test('the diagnostic spike is only there when running from source', async t => {
	const installed = await activated(t, h.stub.ExtensionMode.Production);
	assert.ok(installed.commands.includes('chatTags.refresh'));
	assert.ok(!installed.commands.includes(SPIKE));
	assert.deepStrictEqual(installed.contexts, []);

	const developing = await activated(t, h.stub.ExtensionMode.Development);
	assert.ok(developing.commands.includes(SPIKE));
	assert.deepStrictEqual(developing.contexts, [['setContext', 'chatTags.development', true]]);

	const entry = manifest.contributes.menus.commandPalette.find(item => item.command === SPIKE);
	assert.strictEqual(entry.when, 'chatTags.development');
});

test('the extension runs beside the chat files, which a remote window keeps local', () => {
	assert.deepStrictEqual(manifest.extensionKind, ['ui']);
});

test('only the category key is handed to settings sync', async t => {
	const synced = [];
	const context = await activated(t, h.stub.ExtensionMode.Production, keys => synced.push([...keys]));
	assert.ok(context);
	assert.deepStrictEqual(synced, [['chatTags.categorySync']]);
});
