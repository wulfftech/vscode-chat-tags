// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// media/view.js against the browser in dom.js: what a repaint may and may not disturb

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { load } = require('./dom');

const session = (sessionId, extra) => ({
	sessionId, title: `title of ${sessionId}`, subtitle: 'generated line', subtitleSource: 'llm',
	requestCount: 2, lastActivityAt: 1, activity: 'idle', ...extra
});

const state = (extra, settings) => ({
	type: 'render',
	sessions: [session('a'), session('b'), session('c')],
	categories: [{ id: 'cat_1', name: 'Work', colour: '#ff0000' }],
	models: [{ id: 'm1', name: 'One' }],
	settings,
	...extra
});

// the same three chats with one renamed, so a repaint can be seen to have happened
const renamed = settings => state({ sessions: [session('a', { title: 'renamed' }), session('b'), session('c')] }, settings);

function pane(settings) {
	const page = load();
	page.post(state(undefined, settings));
	page.sent.length = 0;
	const row = id => page.find(`.row[data-session-id="${id}"]`);
	const shown = () => row('a').querySelector('.title').textContent;
	const settingsPanel = () => page.click(page.find('.toolbar').children.find(node => node.title === 'Settings'));
	const field = label => page.findText('.field-label', label).parentNode;
	return { page, row, shown, settingsPanel, field };
}

for (const [line, button] of [['title', 'Edit title'], ['subtitle', 'Edit subtitle']]) {
	test(`leaving the ${line} editor without a change saves nothing`, () => {
		const { page, row } = pane();
		const open = () => page.click(row('a').querySelectorAll('.edit').find(node => node.title === button));
		for (const leave of [input => input.blur(), input => page.key(input, 'Enter')]) {
			open();
			const input = row('a').querySelector('.row-input');
			leave(input);
			page.tick();
			assert.deepStrictEqual(page.sent, []);
			assert.strictEqual(row('a').querySelector('.row-input'), null, 'the line is drawn again');
		}
		open();
		const input = row('a').querySelector('.row-input');
		page.type(input, 'my words');
		page.key(input, 'Enter');
		assert.strictEqual(page.sent.length, 1);
		assert.strictEqual(page.sent[0].text, 'my words');
	});
}

test('a repaint waits for an open row menu, and lands once it closes', () => {
	const { page, row, shown } = pane();
	page.emit(row('a'), 'contextmenu');
	page.post(renamed());
	assert.ok(page.find('.popover'), 'menu still open');
	page.click(page.body);
	assert.strictEqual(page.find('.popover'), null);
	assert.strictEqual(shown(), 'renamed');
});

test('a menu left open in a pane you have left does not stop it updating', () => {
	const { page, row, shown } = pane();
	page.emit(row('a'), 'contextmenu');
	page.post(renamed());
	page.leavePane();
	assert.strictEqual(shown(), 'renamed');
});

test('a repaint waits for the model list, and lands once a model is picked', () => {
	const { page, settingsPanel, field, shown } = pane();
	settingsPanel();
	const select = field('Model').querySelector('select');
	page.click(select);
	page.post(renamed());
	assert.ok(select.isConnected, 'still the same list');
	select.value = 'm1';
	page.emit(select, 'change');
	assert.deepStrictEqual(page.sent, [{ type: 'setSetting', key: 'subtitleModel', value: 'm1' }]);
	assert.strictEqual(shown(), 'renamed');
});

test('a number half typed is not saved by a repaint', () => {
	const settings = { autoSubtitle: true };
	const { page, settingsPanel, field, shown } = pane(settings);
	settingsPanel();
	const input = field('Quiet for').querySelector('input');
	page.type(input, '3');
	page.post(renamed(settings));
	assert.deepStrictEqual(page.sent, []);
	assert.ok(input.isConnected);
	page.type(input, '300');
	page.key(input, 'Enter');
	assert.deepStrictEqual(page.sent, [{ type: 'setSetting', key: 'subtitleIdleSeconds', value: 300 }]);
	assert.strictEqual(shown(), 'renamed');
});

test('a click away from a field still reaches what was clicked', () => {
	const { page, settingsPanel, field } = pane({ autoSubtitle: true });
	settingsPanel();
	page.type(field('Quiet for').querySelector('input'), '300');
	page.post(renamed({ autoSubtitle: true }));
	assert.strictEqual(page.click(page.find('.toolbar').children.find(node => node.title === 'New chat')), true);
	assert.ok(page.sent.some(message => message.type === 'newChat'));
});

test('the armed button timing out leaves an open editor alone', () => {
	const { page, row } = pane();
	const manual = state({ sessions: [session('a'), session('b', { subtitleSource: 'manual' })] });
	page.post(manual);
	page.click(row('b').querySelector('.guarded'));
	page.emit(row('a').querySelector('.title'), 'dblclick');
	const input = row('a').querySelector('.row-input');
	page.type(input, 'half a tit');
	page.tick(10000);
	assert.ok(input.isConnected);
	assert.deepStrictEqual(page.sent, []);
});

test('the menu of a ticked row acts on every ticked row', () => {
	const { page, row } = pane();
	const tick = () => {
		page.click(row('a'), { ctrlKey: true });
		page.click(row('b'), { ctrlKey: true });
	};
	const choose = (id, label) => {
		page.emit(row(id), 'contextmenu');
		page.click(page.findText('.popover button', label));
	};

	tick();
	choose('a', 'Work');
	choose('c', 'Work');
	choose('b', 'Archive 2');
	assert.deepStrictEqual(page.sent, [
		{ type: 'setCategoryMany', sessionIds: ['a', 'b'], categoryId: 'cat_1' },
		{ type: 'setCategory', sessionId: 'c', categoryId: 'cat_1' },
		{ type: 'setArchivedMany', sessionIds: ['a', 'b'], archived: true }
	]);
	assert.strictEqual(page.find('.row[data-selected="true"]'), null);
});

test('the row used decides which way a mixed selection goes, from its button too', () => {
	const { page, row } = pane();
	page.post(state({ sessions: [session('a'), session('b', { archived: true }), session('c', { archived: true })] }, { showArchived: true }));
	for (const id of ['a', 'b', 'c']) { page.click(row(id), { ctrlKey: true }); }

	page.click(row('b').querySelector('.actions'));
	page.click(page.findText('.popover button', 'Restore 2'));
	assert.deepStrictEqual(page.sent, [{ type: 'setArchivedMany', sessionIds: ['b', 'c'], archived: false }]);
});

test('an unticked row\'s menu leaves the selection alone', () => {
	const { page, row } = pane();
	page.click(row('a'), { ctrlKey: true });
	page.click(row('b'), { ctrlKey: true });
	page.emit(row('c'), 'contextmenu');
	page.click(page.findText('.popover button', 'Archive'));
	assert.deepStrictEqual(page.sent, [{ type: 'setArchived', sessionId: 'c', archived: true }]);
	assert.ok(row('a').dataset.selected && row('b').dataset.selected);
});

test('a chat waiting for you stays lit, and is new only until you have seen it', () => {
	const { page, row } = pane();
	const parked = needsAttention => state({ sessions: [session('a', { turn: 'waiting', needsAttention }), session('b')] });
	const toolbar = () => [page.find('.toolbar .count').textContent, Boolean(page.findText('.toolbar button', '✓ Mark all read'))];
	const tooltip = () => row('a').querySelector('.title').title;

	page.post(parked(true));
	assert.deepStrictEqual(toolbar(), ['1 new · 2', true]);
	assert.strictEqual(tooltip(), 'New activity since you last opened this');

	page.post(parked(false));
	assert.deepStrictEqual(toolbar(), ['2', false]);
	assert.ok(!tooltip());
	assert.strictEqual(row('a').dataset.attention, 'true');
});
