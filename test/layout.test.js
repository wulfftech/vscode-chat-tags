// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// when a window is rearranged, and whether a new chat already has a tab

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const h = require('./harness');

const { focusDedicatedColumn } = require('../out/layout');
const { NEW_SESSION_LADDER } = require('../out/navigation');

async function column(t, layout) {
	const ran = [];
	h.state.execute = async command => {
		if (command === 'vscode.getEditorLayout') {
			return layout;
		}
		ran.push(command.split('.').pop());
	};
	t.after(() => { h.state.execute = async () => undefined; });
	await focusDedicatedColumn(0.4);
	return ran;
}

test('a split left column is left alone when there is a right-hand column', async t => {
	const layout = { orientation: 0, groups: [{ size: 0.6, groups: [{}, {}] }, { size: 0.4 }] };
	assert.deepStrictEqual(await column(t, layout), ['focusLastEditorGroup']);
});

for (const [name, layout] of [
	['one group', { orientation: 0, groups: [{}] }],
	['rows rather than columns', { orientation: 1, groups: [{}, { groups: [{}, {}] }] }]
]) {
	test(`${name} gets a column made for it`, async t => {
		assert.deepStrictEqual(await column(t, layout), ['setEditorLayout', 'focusSecondEditorGroup']);
	});
}

// runs the first new-chat rung, with the tab events vs code would send
async function newChat(t, newLocalChat) {
	const ran = [];
	let listener;
	h.state.tabGroups = [{ tabs: [{ label: 'one', input: undefined }] }];
	h.stub.window.tabGroups.onDidChangeTabs = next => {
		listener = next;
		return { dispose() { listener = undefined; } };
	};
	h.state.execute = async command => {
		ran.push(command.split('.').pop());
		if (command.endsWith('newLocalChat')) {
			newLocalChat(event => listener?.({ opened: [], closed: [], changed: [], ...event }));
		}
	};
	t.after(() => {
		h.state.tabGroups = [];
		h.state.execute = async () => undefined;
	});
	await NEW_SESSION_LADDER[0].run();
	return ran;
}

const tab = { label: 'New Chat', input: undefined, isActive: true };

test('a chat tab that opens slowly is waited for, not opened again', async t => {
	const ran = await newChat(t, send => setTimeout(() => send({ opened: [tab] }), 2500));
	assert.deepStrictEqual(ran, ['newLocalChat']);
});

test('a preview tab reused for the chat counts, with no change in the number of tabs', async t => {
	const ran = await newChat(t, send => setImmediate(() => send({ opened: [tab], closed: [{}] })));
	assert.deepStrictEqual(ran, ['newLocalChat']);
});

test('a chat that lands in the view is moved to a tab', async t => {
	// a file tab saving is not a chat arriving
	const ran = await newChat(t, send => setImmediate(() => send({ changed: [{ input: {}, isActive: true }] })));
	assert.deepStrictEqual(ran, ['newLocalChat', 'openInEditor']);
});
