// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// categories carried between machines by settings sync

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const h = require('./harness');

const { SYNC_KEY, TagStore } = require('../out/model/categories');
const { canonical, mergeDocs } = require('../out/model/categorySync');

function machine(values) {
	const memento = h.memento();
	for (const [key, value] of Object.entries(values ?? {})) {
		void memento.update(key, value);
	}
	const tags = new TagStore(memento);
	const counts = { writes: 0, fired: 0 };
	const update = memento.update;
	memento.update = (key, value) => { counts.writes++; return update(key, value); };
	tags.onDidChange(() => counts.fired++);
	return { memento, tags, counts };
}

// what settings sync does: the synced key is replaced whole, or dropped when the other
// side has none, and every other key is left alone
async function sync(from, to) {
	const value = from.memento.get(SYNC_KEY);
	await to.memento.update(SYNC_KEY, value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
	await to.tags.reconcile();
}

const names = m => m.tags.categories.map(category => category.name);
const categoryOf = (m, chat) => m.tags.category(m.tags.meta(chat).categoryId)?.name;

test('categories, order and assignments arrive on the other machine, and nothing else does', async () => {
	const a = machine();
	const b = machine();
	const work = await a.tags.createCategory('Work', '#111111');
	const home = await a.tags.createCategory('Home', '#222222');
	await a.tags.moveCategory(home.id, work.id);
	await a.tags.setCategory('chat', work.id);
	await a.tags.setTitle('chat', 'private title', 'manual');
	await a.tags.setArchived('chat', true);
	await sync(a, b);
	assert.deepStrictEqual(names(b), ['Home', 'Work']);
	assert.strictEqual(categoryOf(b, 'chat'), 'Work');
	assert.deepStrictEqual(b.tags.meta('chat'), { categoryId: work.id });
	assert.ok(!JSON.stringify(a.memento.get(SYNC_KEY)).includes('private title'));
});

test('the same chat filed differently on two machines ends on the later choice on both', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 1000 });
	const a = machine();
	const b = machine();
	const one = await a.tags.createCategory('One', '#111111');
	const two = await a.tags.createCategory('Two', '#222222');
	await sync(a, b);

	await a.tags.setCategory('chat', one.id);
	t.mock.timers.tick(1000);
	await b.tags.setCategory('chat', two.id);
	// the earlier choice arrives second, and replaces the key the later one was in
	await sync(a, b);
	assert.strictEqual(categoryOf(b, 'chat'), 'Two');
	await sync(b, a);
	assert.strictEqual(categoryOf(a, 'chat'), 'Two');
	assert.strictEqual(canonical(a.memento.get(SYNC_KEY)), canonical(b.memento.get(SYNC_KEY)));
});

test('changes to different things both survive a sync that replaced one side', async () => {
	const a = machine();
	const b = machine();
	const work = await a.tags.createCategory('Work', '#111111');
	const home = await b.tags.createCategory('Home', '#222222');
	await a.tags.setCategory('x', work.id);
	await b.tags.setCategory('y', home.id);
	await sync(a, b);
	await sync(b, a);
	for (const m of [a, b]) {
		assert.deepStrictEqual(names(m).sort(), ['Home', 'Work']);
		assert.strictEqual(categoryOf(m, 'x'), 'Work');
		assert.strictEqual(categoryOf(m, 'y'), 'Home');
	}
	assert.deepStrictEqual(names(a), names(b));
});

test('categories stored before syncing are kept from both machines and settle the same way', async () => {
	const stored = (id, name, chat) => ({
		'chatTags.categories': [{ id, name, colour: '#111111' }],
		'chatTags.sessionMeta': { [chat]: { categoryId: id }, shared: { categoryId: id, subtitle: 'kept' } }
	});
	const a = machine(stored('cat_a', 'Mine', 'x'));
	const b = machine(stored('cat_b', 'Theirs', 'y'));
	await a.tags.reconcile();
	await b.tags.reconcile();
	await sync(a, b);
	await sync(b, a);
	for (const m of [a, b]) {
		assert.deepStrictEqual(names(m).sort(), ['Mine', 'Theirs']);
		assert.strictEqual(categoryOf(m, 'x'), 'Mine');
		assert.strictEqual(categoryOf(m, 'y'), 'Theirs');
		assert.strictEqual(m.tags.meta('shared').subtitle, 'kept');
	}
	assert.strictEqual(categoryOf(a, 'shared'), categoryOf(b, 'shared'));
});

test('a deleted category, a cleared chat and a forgotten chat stay that way', async () => {
	const a = machine();
	const b = machine();
	const gone = await a.tags.createCategory('Gone', '#111111');
	const kept = await a.tags.createCategory('Kept', '#222222');
	await a.tags.setCategory('x', gone.id);
	await a.tags.setCategory('y', kept.id);
	await a.tags.setCategory('z', kept.id);
	await sync(a, b);
	await a.tags.deleteCategory(gone.id);
	await a.tags.setCategory('y', undefined);
	await a.tags.forget('z');
	// b's older copy comes back over the top
	await sync(b, a);
	await sync(a, b);
	for (const m of [a, b]) {
		assert.deepStrictEqual(names(m), ['Kept']);
		for (const chat of ['x', 'y', 'z']) {
			assert.strictEqual(m.tags.meta(chat).categoryId, undefined, chat);
		}
	}
});

test('a sync with no copy from the other side loses nothing', async () => {
	const a = machine();
	const work = await a.tags.createCategory('Work', '#111111');
	await a.tags.setCategory('chat', work.id);
	await sync(machine(), a);
	assert.strictEqual(categoryOf(a, 'chat'), 'Work');
	assert.ok(a.memento.get(SYNC_KEY), 'published again');
});

test('reconciling with nothing new writes nothing and repaints nothing', async () => {
	const empty = machine();
	await empty.tags.reconcile();
	assert.deepStrictEqual(empty.counts, { writes: 0, fired: 0 });

	const a = machine();
	const work = await a.tags.createCategory('Work', '#111111');
	await a.tags.setCategory('chat', work.id);
	Object.assign(a.counts, { writes: 0, fired: 0 });
	await a.tags.reconcile();
	assert.deepStrictEqual(a.counts, { writes: 0, fired: 0 });
});

test('merging gives the same result from either side', () => {
	const a = { categories: { c: { at: 0, name: 'A' } }, order: { at: 0, ids: ['c', 'd'] }, chats: {} };
	const b = { categories: { c: { at: 0, name: 'B' } }, order: { at: 0, ids: ['e', 'c'] }, chats: {} };
	assert.strictEqual(canonical(mergeDocs(a, b)), canonical(mergeDocs(b, a)));
});
