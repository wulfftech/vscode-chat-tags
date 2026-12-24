// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// which tab is taken for which chat, and what is run to get to it

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const h = require('./harness');

const { focusOpenTab } = require('../out/navigation');

// a chat editor's tab is of a kind vs code does not describe, so it has no input
const chat = label => ({ label, input: undefined, isActive: false });
const file = label => ({ label, input: { uri: label }, isActive: false });

function window(t, ...groups) {
	const ran = [];
	h.state.tabGroups = groups.map(tabs => ({ tabs }));
	h.state.execute = async command => { ran.push(command.replace('workbench.action.', '')); };
	t.after(() => {
		h.state.tabGroups = [];
		h.state.execute = async () => undefined;
	});
	return ran;
}

test('a long title matches its tab, at the length vs code cuts it to', async t => {
	const long = 'a very long first request '.repeat(12);
	for (const label of [long.trim(), long.slice(0, 200)]) {
		const ran = window(t, [chat('other'), chat(label)]);
		assert.strictEqual(await focusOpenTab(long), true);
		assert.deepStrictEqual(ran, ['focusFirstEditorGroup', 'openEditorAtIndex2']);
	}
});

test('a tab that is not a chat is never taken for one', async t => {
	const ran = window(t, [file('README.md')]);
	assert.strictEqual(await focusOpenTab('README.md'), false);
	assert.deepStrictEqual(ran, []);
});

test('two tabs with one title are left for the open by address', async t => {
	window(t, [chat('New Chat')], [chat('New Chat')]);
	assert.strictEqual(await focusOpenTab('New Chat'), false);
});

test('a tab that cannot be reached is reported as not focused', async t => {
	const tenth = [...Array.from({ length: 9 }, (_, i) => chat(`c${i}`)), chat('wanted')];
	window(t, tenth);
	assert.strictEqual(await focusOpenTab('wanted'), false);

	// unless it is already the one showing in its group
	tenth[9].isActive = true;
	const ran = window(t, tenth);
	assert.strictEqual(await focusOpenTab('wanted'), true);
	assert.deepStrictEqual(ran, ['focusFirstEditorGroup']);

	// the sixth of seven groups has no command of its own, the seventh is the last
	window(t, ...Array.from({ length: 5 }, () => []), [chat('sixth')], [chat('seventh')]);
	assert.strictEqual(await focusOpenTab('sixth'), false);
	assert.strictEqual(await focusOpenTab('seventh'), true);
});
