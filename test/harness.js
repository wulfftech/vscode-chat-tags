// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// stands in for the 'vscode' module so the compiled subtitle service and tag store run
// under node. the model is a fake: nothing here reaches a provider

'use strict';

const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

class EventEmitter {
	constructor() {
		this.listeners = [];
		this.event = listener => {
			this.listeners.push(listener);
			return { dispose() { } };
		};
	}
	fire(value) {
		for (const listener of this.listeners) {
			listener(value);
		}
	}
	dispose() {
		this.listeners = [];
	}
}

class CancellationTokenSource {
	constructor() {
		const token = { isCancellationRequested: false };
		this.token = token;
		this.cancel = () => { token.isCancellationRequested = true; };
	}
	dispose() { }
}

class LanguageModelError extends Error {
	constructor(message, code) {
		super(message);
		this.code = code;
	}
}

const state = {
	config: {},
	models: [],
	tabGroups: [],
	execute: async () => undefined
};

const stub = {
	EventEmitter,
	CancellationTokenSource,
	LanguageModelError,
	LanguageModelChatMessage: { User: content => ({ content }) },
	ConfigurationTarget: { Global: 1, Workspace: 2 },
	ExtensionMode: { Production: 1, Development: 2 },
	version: 'test',
	RelativePattern: class { },
	lm: {
		selectChatModels: async (selector = {}) => state.models.filter(model =>
			Object.entries(selector).every(([key, value]) => model[key] === value)),
		onDidChangeChatModels: () => ({ dispose() { } })
	},
	Uri: { parse: uri => uri, file: fsPath => ({ fsPath }), joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
	commands: { executeCommand: (...args) => state.execute(...args) },
	window: {
		createOutputChannel: () => ({ appendLine() { }, show() { }, dispose() { } }),
		registerWebviewViewProvider: () => ({ dispose() { } }),
		tabGroups: { get all() { return state.tabGroups; } },
		showWarningMessage: async () => undefined,
		showInformationMessage: async () => undefined
	},
	workspace: {
		createFileSystemWatcher: () => ({
			onDidCreate() { }, onDidChange() { }, onDidDelete() { }, dispose() { }
		}),
		getConfiguration: () => ({
			get: (key, fallback) => key in state.config ? state.config[key] : fallback
		})
	}
};

const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? stub : load.call(this, request, ...rest);
};

// reply is a string, or a function returning one (or throwing). requests and tokens are
// recorded so a test can count what would have been billed
function fakeModel(reply, { id = 'fake-mini', family = id } = {}) {
	const model = {
		id,
		family,
		name: id,
		vendor: 'test',
		requests: [],
		async sendRequest(messages, options, token) {
			model.requests.push({ prompt: messages[0].content, token });
			const text = typeof reply === 'function' ? await reply(messages[0].content) : reply;
			return { text: (async function* () { yield text; })() };
		}
	};
	return model;
}

function memento() {
	const values = new Map();
	return {
		get: (key, fallback) => values.has(key) ? values.get(key) : fallback,
		update: async (key, value) => { values.set(key, value); },
		setKeysForSync() { }
	};
}

const log = { appendLine() { } };

const header = JSON.stringify({
	kind: 0,
	v: { version: 3, creationDate: 1788057423144, sessionId: 'fixture', requests: [] }
});

const request = text =>
	JSON.stringify({ kind: 2, k: ['requests'], v: [{ requestId: 'r', message: { text } }] });

const response = (index, value) =>
	JSON.stringify({ kind: 2, k: ['requests', index, 'response'], v: [{ value }] });

function sessionFile(t, lines) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-tags-test-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'session.jsonl');
	fs.writeFileSync(file, [header, ...lines].join('\n') + '\n');
	return file;
}

// the service drains its queue in the background and reads a real file on the way
async function settled(service) {
	while (service.inFlight.length) {
		await new Promise(resolve => setImmediate(resolve));
	}
}

module.exports = {
	state,
	stub,
	fakeModel,
	memento,
	log,
	request,
	response,
	sessionFile,
	settled
};
