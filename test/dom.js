// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// just enough of a browser to run media/view.js: a tree, the selectors it uses, event
// propagation, focus, and timers that only run when told to. removing the focused element
// blurs it, as chromium does, because that is what half of these tests are about

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FOCUSABLE = new Set(['button', 'input', 'select']);

function load() {
	const timers = [];
	let timerId = 0;
	let active = null;
	let focused = true;
	const sent = [];

	class Element {
		constructor(tag) {
			this.tagName = tag.toLowerCase();
			this.children = [];
			this.parentNode = null;
			this.className = '';
			this.dataset = {};
			this.attributes = {};
			this.listeners = [];
			this.text = '';
			this.value = '';
			this.style = { setProperty() { } };
			const names = () => this.className.split(' ').filter(Boolean);
			const set = list => { this.className = list.join(' '); };
			this.classList = {
				contains: name => names().includes(name),
				add: name => set([...new Set([...names(), name])]),
				remove: name => set(names().filter(other => other !== name)),
				toggle: (name, on) => (on ? this.classList.add(name) : this.classList.remove(name))
			};
		}
		get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
		set textContent(value) {
			for (const child of [...this.children]) { child.remove(); }
			this.text = String(value);
		}
		appendChild(child) {
			child.remove();
			child.parentNode = this;
			this.children.push(child);
			return child;
		}
		remove() {
			const parent = this.parentNode;
			if (!parent) { return; }
			const lost = active && this.contains(active) ? active : null;
			parent.children.splice(parent.children.indexOf(this), 1);
			// blur is heard by the element itself, and focusout from where it was
			if (lost) {
				active = null;
				emit(lost, 'blur', {}, false);
				emit(parent, 'focusout', {}, true);
			}
			this.parentNode = null;
		}
		replaceWith(next) {
			const parent = this.parentNode;
			const at = parent.children.indexOf(this);
			next.parentNode = parent;
			parent.children.splice(at, 0, next);
			this.remove();
		}
		contains(other) {
			for (let node = other; node; node = node.parentNode) {
				if (node === this) { return true; }
			}
			return false;
		}
		get isConnected() { return body.contains(this); }
		get lastElementChild() { return this.children[this.children.length - 1] || null; }
		get nextElementSibling() {
			const siblings = this.parentNode ? this.parentNode.children : [];
			return siblings[siblings.indexOf(this) + 1] || null;
		}
		setAttribute(name, value) { this.attributes[name] = String(value); }
		addEventListener(type, fn, capture) { this.listeners.push({ type, fn, capture: capture === true }); }
		removeEventListener(type, fn) {
			this.listeners = this.listeners.filter(entry => entry.type !== type || entry.fn !== fn);
		}
		focus() {
			if (active === this) { return; }
			const old = active;
			active = this;
			if (old) {
				emit(old, 'blur', {}, false);
				emit(old, 'focusout', {}, true);
			}
		}
		blur() {
			if (active !== this) { return; }
			active = null;
			emit(this, 'blur', {}, false);
			emit(this, 'focusout', {}, true);
		}
		select() { }
		setPointerCapture() { }
		getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, height: 0 }; }
		matches(selector) { return selector.split(',').some(one => matchesPath(this, one.trim().split(/\s+/))); }
		closest(selector) {
			for (let node = this; node; node = node.parentNode) {
				if (node.matches && node.matches(selector)) { return node; }
			}
			return null;
		}
		querySelectorAll(selector) {
			const found = [];
			const walk = node => {
				for (const child of node.children) {
					if (child.matches(selector)) { found.push(child); }
					walk(child);
				}
			};
			walk(this);
			return found;
		}
		querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
	}

	function matchesOne(node, compound) {
		const not = /:not\(([^)]*)\)/.exec(compound);
		if (not) {
			return !matchesOne(node, not[1]) && matchesOne(node, compound.replace(not[0], ''));
		}
		return (compound.match(/\[[^\]]*\]|\.[\w-]+|^[\w-]+/g) || []).every(part => {
			if (part.startsWith('.')) { return node.classList.contains(part.slice(1)); }
			if (part.startsWith('[')) {
				const [, name, value] = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(part);
				const actual = name.startsWith('data-')
					? node.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())]
					: node[name];
				return value === undefined ? actual !== undefined : actual === value;
			}
			return node.tagName === part;
		});
	}

	function matchesPath(node, parts) {
		if (!matchesOne(node, parts[parts.length - 1])) { return false; }
		let above = node.parentNode;
		for (let i = parts.length - 2; i >= 0; i--) {
			while (above && !matchesOne(above, parts[i])) { above = above.parentNode; }
			if (!above) { return false; }
			above = above.parentNode;
		}
		return true;
	}

	const documentListeners = [];
	const windowListeners = [];
	const body = new Element('body');
	const root = body.appendChild(new Element('div'));

	// capture on the document, then from the target up
	function emit(target, type, init, bubbles) {
		let stopped = false;
		const event = {
			type, target, button: 0, clientX: 0, clientY: 0, ...init,
			stopPropagation() { stopped = true; },
			preventDefault() { }
		};
		const run = (entries, capture) => {
			for (const entry of [...entries]) {
				if (entry.type === type && (capture === undefined || entry.capture === capture)) { entry.fn(event); }
			}
		};
		run(documentListeners, true);
		for (let node = target; node && !stopped; node = bubbles ? node.parentNode : null) {
			run(node.listeners);
		}
		if (bubbles && !stopped) { run(documentListeners, false); }
	}

	const document = {
		body,
		documentElement: { clientHeight: 800 },
		get activeElement() { return active || body; },
		hasFocus: () => focused,
		getElementById: () => root,
		createElement: tag => new Element(tag),
		createElementNS: (_, tag) => new Element(tag),
		querySelector: selector => body.querySelector(selector),
		querySelectorAll: selector => body.querySelectorAll(selector),
		addEventListener: (type, fn, capture) => documentListeners.push({ type, fn, capture: capture === true }),
		removeEventListener(type, fn) {
			const at = documentListeners.findIndex(entry => entry.type === type && entry.fn === fn);
			if (at >= 0) { documentListeners.splice(at, 1); }
		}
	};
	const window = {
		innerWidth: 340, innerHeight: 800, scrollY: 0,
		addEventListener: (type, fn) => windowListeners.push({ type, fn }),
		scrollBy() { }
	};

	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'view.js'), 'utf8'), {
		document, window, Element, HTMLElement: Element,
		acquireVsCodeApi: () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))) }),
		setTimeout: (fn, ms) => { timers.push({ id: ++timerId, fn, ms: ms || 0 }); return timerId; },
		clearTimeout: id => {
			const at = timers.findIndex(timer => timer.id === id);
			if (at >= 0) { timers.splice(at, 1); }
		},
		requestAnimationFrame: () => 0,
		cancelAnimationFrame() { }
	});

	// runs every timer due within ms, including ones those start
	const tick = (ms = 0) => {
		for (let due = timers.findIndex(t => t.ms <= ms); due >= 0; due = timers.findIndex(t => t.ms <= ms)) {
			timers.splice(due, 1)[0].fn();
		}
	};
	const windowEvent = (type, extra) => {
		for (const entry of windowListeners.filter(entry => entry.type === type)) { entry.fn({ type, ...extra }); }
	};

	return {
		body,
		sent,
		tick,
		get active() { return active; },
		find: selector => body.querySelector(selector),
		findText: (selector, text) => body.querySelectorAll(selector).find(node => node.textContent.trim() === text),
		post: data => { windowEvent('message', { data }); tick(); },
		emit: (node, type, init) => { emit(node, type, init, true); tick(); },
		// timers run between the press and the release, as they would with a real hand
		click(node, init) {
			emit(node, 'pointerdown', init, true);
			if (FOCUSABLE.has(node.tagName) || node.tabIndex === 0) { node.focus(); } else if (active) { active.blur(); }
			tick();
			// a node rebuilt under the pointer never gets its click
			if (!node.isConnected) { return false; }
			emit(node, 'pointerup', init, true);
			emit(node, 'click', init, true);
			tick();
			return true;
		},
		type(input, value) {
			input.focus();
			input.value = value;
			emit(input, 'input', {}, true);
			tick();
		},
		key: (node, key) => { emit(node, 'keydown', { key }, true); tick(); },
		leavePane() {
			focused = false;
			if (active) {
				emit(active, 'blur', {}, false);
				emit(active, 'focusout', {}, true);
			}
			windowEvent('blur');
			tick();
		}
	};
}

module.exports = { load };
