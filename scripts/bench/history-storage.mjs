// Offline storage benchmark. Run with Node >= 22.19 from a Rally checkout with workspace dependencies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const DAY = 86_400_000;
const EPOCH = Date.UTC(2026, 11, 18, 12);
const PER_DAY = 240;
const CONVERSATION = "10f4ec38-7827-4fe0-8a80-cabb5b83d711";
const self = fileURLToPath(import.meta.url);
const repo = resolve(dirname(self), "../..");
const importFrom = (root, path) => import(pathToFileURL(join(root, path)).href);
const elapsed = start => performance.now() - start;
const mib = bytes => bytes / 2 ** 20;
const words = ["审阅", "状态", "需求", "通过", "evidence", "response", "compile", "input", "updated", "stdout", "检查", "版本", "release", "JSON", "session", "replay", "checkpoint", "测试"];
const text = (seed, bytes) => {
	const random = createHash("shake256", { outputLength: Math.ceil(bytes / 5) }).update(seed).digest();
	return seed + "\n" + Array.from(random, n => words[n % words.length]).join(" ");
};

function disk(path) {
	let bytes = 0, files = 0, originalLogBytes = 0, indexBytes = 0, indexes = 0;
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = join(path, entry.name);
		if (entry.isDirectory()) {
			const sub = disk(child);
			bytes += sub.bytes; files += sub.files; originalLogBytes += sub.originalLogBytes;
			indexBytes += sub.indexBytes; indexes += sub.indexes;
		} else if (entry.isFile()) {
			const size = statSync(child).size;
			bytes += size; files++;
			if (/^events-\d{4,}\.jsonl$/.test(entry.name)) originalLogBytes += size;
			if (/^events-\d{4,}\.jsonl\.index$/.test(entry.name)) { indexBytes += size; indexes++; }
		}
	}
	return { bytes, files, originalLogBytes, indexBytes, indexes };
}

function memory() {
	global.gc();
	const { rss, heapUsed } = process.memoryUsage();
	const { maxRSS } = process.resourceUsage(); // KiB on Node, including Windows.
	return { rssMiB: mib(rss), heapMiB: mib(heapUsed), peakRssMiB: maxRSS / 1024 };
}

async function seed(root, home, days) {
	const { resolveRallyPaths, ensureRallyDirs } = await importFrom(root, "src/main/paths.ts");
	const { EventLog } = await importFrom(root, "src/main/supervisor/event-log.ts");
	const { TaskStore } = await importFrom(root, "src/main/supervisor/task-store.ts");
	const { TaskSnapshot } = await importFrom(root, "src/main/supervisor/task-snapshot.ts");
	const { chatEvidence } = await importFrom(root, "src/main/supervisor/record-evidence.ts");
	const paths = resolveRallyPaths(home);
	ensureRallyDirs(paths);
	const events = new EventLog(paths.eventsFile);
	const store = new TaskStore(events, paths.workspaceDir, () => {});
	const wanted = new Set([1, Math.floor(days * PER_DAY / 2), days * PER_DAY]);
	const probes = [];
	let oldestTool;
	const realNow = Date.now;
	let clock = EPOCH - days * DAY;
	Date.now = () => clock;
	try {
		events.append("relay_started", { version: 1 });
		events.append("chat_reset", { conversationId: CONVERSATION });
		events.append("user_seen", {});
		for (let day = 0; day < days; day++) {
			const begin = EPOCH - (days - day) * DAY;
			// A single active conversation with representative past progress, including an immutable older readback.
			for (let turn = 0; turn < PER_DAY; turn++) {
				clock = begin + turn * (DAY / PER_DAY);
				const id = day * PER_DAY + turn + 1, n = 2 * id - 1;
				const user = { n, role: "user", text: text("chat-user-" + id, 2200), at: clock };
				events.append("chat_message", { ...user, delivery: { status: "queued" } });
				clock++;
				events.append("chat_message", { ...user, delivery: { status: "done" } });
				if (wanted.has(id)) probes.push({ id: "#" + n, text: user.text });
				clock++;
				events.append("chat_message", { n: n + 1, role: "assistant", text: text("chat-reply-" + id, 2400), at: clock, replyTo: "#" + n });
				if (turn % 60 !== 59) continue;
				const task = store.create({ title: "Read-only benchmark task " + id, cwd: paths.workspaceDir,
					mode: "readonly", scope: [], dependsOn: [], autoApprove: false, quotes: [] }).task;
				const run = store.startRun(task.id, "dispatch", "offline-fixture");
				for (let call = 0; call < 12; call++) {
					clock++;
					const callId = "call-" + id + "-" + call;
					const output = text("worker-" + id + "-" + call, 3800);
					store.recordTool(task.id, { id: callId, runId: run.id, name: "read", input: "fixture only", status: "ok",
						startedAt: clock, endedAt: clock, output,
						evidence: { coverage: "retained" } });
					oldestTool ??= { taskId: task.id, toolCallId: callId, text: output };
				}
				store.report(task.id, run.id, "ready", "Completed synthetic report");
				store.archive(task.id, true);
			}
		}
		const snapshot = new TaskSnapshot(paths.snapshotFile, events);
		assert.equal(snapshot.flush(), true);
		snapshot.dispose(false);
		for (const probe of probes) {
			probe.ref = chatEvidence(events, probe.id, false).ref;
			assert.equal(typeof probe.ref, "string");
		}
		writeFileSync(join(home, "benchmark.json"), JSON.stringify({ days, seq: events.lastSeq(), tasks: store.list().length, probes, oldestTool }));
	} finally {
		Date.now = realNow;
		events.close();
	}
	return disk(paths.home);
}

async function prepareContinuity(root, models, paths) {
	const { registerFauxProvider, fauxAssistantMessage } = await importFrom(root, "packages/ai/dist/compat.js");
	const { defaultModel } = await importFrom(root, "src/shared/models.ts");
	const provider = "offline-continuity-bench";
	const faux = registerFauxProvider({ provider, models: [{ id: "main", contextWindow: 131072, maxTokens: 8192 }] });
	await models.save([{ id: provider, name: "Offline fixture", protocol: "messages", baseUrl: "http://127.0.0.1:0", apiKey: "fixture", models: [defaultModel("main")] }]);
	const runtime = await models.whenReady();
	runtime.registerProvider(provider, { api: faux.api, apiKey: "fixture", baseUrl: "http://127.0.0.1:0",
		models: faux.models.map(model => ({ ...model, type: "chat" })) });
	models.setActive({ provider, model: "main", thinkingLevel: "off" });
	writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	return { faux, fauxAssistantMessage, model: provider + "/main" };
}

async function measureContinuity(root, supervisor, paths, fixture, { faux, fauxAssistantMessage, model }) {
	const { contextContinuity } = await importFrom(root, "src/main/supervisor/context-coach.ts");
	const { main, models, events, store } = supervisor;
	const measure = async fn => { const start = performance.now(); const value = await fn(); return { ms: elapsed(start), value }; };
	const anchors = fixture.probes;
	assert.equal(main.state().model, model, main.state().notice);

	const exact = await measure(() => main.search({ id: anchors[0].id }));
	assert.equal(exact.value.messages[0].text, anchors[0].text);
	const around = await measure(() => main.search({ aroundId: anchors[1].id }));
	assert.ok(around.value.messages.some(item => item.id === anchors[1].id));
	let queryPages = 0;
	const keyword = await measure(() => {
		let cursor, result;
		do {
			queryPages++;
			assert.ok(queryPages < 100);
			result = main.search({ query: "chat-user-1\n", cursor });
			cursor = result.next;
		} while (cursor && !result.messages.some(item => item.id === anchors[0].id));
		return result.messages;
	});
	assert.ok(keyword.value.some(item => item.id === anchors[0].id));

	const inputText = "验收：只做本地离线整理，禁止发送。";
	faux.setResponses([fauxAssistantMessage("本轮离线工作已闭合。")]);
	await main.send(inputText);
	for (let i = 0; i < 400; i++) {
		if (!main.isBusy() && main.state().messages.some(line => line.text === inputText && line.delivery?.status === "done")) break;
		await sleep(10);
	}
	assert.ok(main.state().messages.some(line => line.text === inputText && line.delivery?.status === "done"), JSON.stringify({ notice: main.state().notice, inboxPaused: main.state().inboxPaused, inactivity: main.state().inactivity, tail: main.state().messages.slice(-4).map(({ id, role, text, delivery }) => ({ id, role, text: text.slice(0, 100), delivery })) }));
	const userBody = context => {
		const content = context.messages.findLast(message => message.role === "user")?.content;
		return typeof content === "string" ? content : content?.flatMap(item => item.type === "text" ? [item.text] : []).join("");
	};
	const draft = refs => ({
		focus: [],
		requirements: refs.map(ref => ({ text: "核对现行要求", refs: [ref] })),
		state: [], decisions: [], open: [], lookup: [],
	});
	faux.setResponses([context => {
		const request = JSON.parse(userBody(context));
		const required = request.required.find(item => item.text === inputText);
		assert.ok(required);
		return fauxAssistantMessage(JSON.stringify({ sections: draft(request.required.map(item => item.ref)) }));
	}]);
	const compaction = await measure(() => main.reset());
	assert.equal(compaction.value, true, main.state().notice);

	const continuity = contextContinuity({ models, events, tasks: store, cwd: paths.mainCwd, agentDir: paths.agentDir, canRun: () => true });
	const answer = context => {
		const request = JSON.parse(userBody(context));
		return fauxAssistantMessage(JSON.stringify({ sections: draft(request.protectedRefs), reviewed: request.requiredReview }));
	};
	// All historical user events are examined; the fake deterministic provider incurs no network/model latency.
	const snapshot = await measure(() => continuity.readSnapshot());
	assert.ok(snapshot.value.evidence.length >= fixture.days * PER_DAY);
	faux.setResponses(Array(1024).fill(answer));
	const rebuilt = await measure(() => continuity.rebuild({ since: 0, snapshot: snapshot.value,
		summaryBudget: 4096, indexBudget: 1024, signal: new AbortController().signal, recursiveDepth: 3 }));
	assert.equal(rebuilt.value.coverage.through, snapshot.value.through);
	assert.ok(rebuilt.value.coverage.reviewed >= fixture.days * PER_DAY);
	faux.setResponses(Array(1024).fill(answer));
	const handoff = await measure(() => main.handoff());
	assert.equal(main.state().conversation.id, CONVERSATION);
	assert.equal(main.search({ id: anchors[0].id }).messages[0].text, anchors[0].text);
	return { compactionMs: compaction.ms, snapshotMs: snapshot.ms, rebuildMs: rebuilt.ms, handoffMs: handoff.ms,
		reviewed: rebuilt.value.coverage.reviewed, batches: rebuilt.value.coverage.batches.length,
		searchMs: { exact: exact.ms, around: around.ms, keywordAllPages: keyword.ms }, queryPages };
}

async function measure(root, home, continuity = false) {
	const { resolveRallyPaths } = await importFrom(root, "src/main/paths.ts");
	const { Supervisor } = await importFrom(root, "src/main/supervisor/index.ts");
	const { readRecord } = await importFrom(root, "src/main/supervisor/record-evidence.ts");
	const paths = resolveRallyPaths(home);
	const fixture = JSON.parse(readFileSync(join(home, "benchmark.json"), "utf8"));
	process.env.RALLY_CODING_AGENT_DIR = paths.agentDir;
	// Model credentials/connectors cannot be loaded from the caller's HOME. Block accidental fetch as well.
	globalThis.fetch = async () => { throw new Error("benchmark network disabled"); };
	const idle = memory();
	const start = performance.now();
	const supervisor = new Supervisor(paths, { emitChat() {}, emitTask() {}, inactivityNow: () => EPOCH });
	const constructorMs = elapsed(start);
	let fixtureModel;
	try {
		if (continuity) fixtureModel = await prepareContinuity(root, supervisor.models, paths);
		await supervisor.start();
		const startupMs = elapsed(start);
		assert.equal(supervisor.events.warnings.length, 0);
		assert.ok(supervisor.events.lastSeq() >= fixture.seq);
		assert.equal(supervisor.store.list().length, fixture.tasks);
		const ready = memory();
		const chat = supervisor.main.state();
		assert.equal(chat.conversation.id, CONVERSATION);
		assert.equal(chat.messages.findLast(line => line.role === "user")?.id, fixture.probes.at(-1).id,
			JSON.stringify({ hotCount: chat.messages.length, first: chat.messages[0]?.id, tail: chat.messages.slice(-3).map(line => [line.id, line.role]), startupMs }));
		const hotChatRows = chat.messages.length;
		const recordReadMs = {};
		for (const [index, probe] of fixture.probes.entries()) {
			const before = performance.now();
			let page = readRecord(supervisor.events, supervisor.store, { ref: probe.ref });
			assert.equal(page.status, "ok", probe.id);
			let actual = page.text;
			while (page.nextCursor) {
				page = readRecord(supervisor.events, supervisor.store, { ref: probe.ref, cursor: page.nextCursor });
				assert.equal(page.status, "ok", probe.id);
				actual += page.text;
			}
			recordReadMs[["oldest", "middle", "newest"][index]] = elapsed(before);
			assert.equal(actual, probe.text);
		}
		const probe = fixture.oldestTool;
		const toolStart = performance.now();
		const tool = readRecord(supervisor.events, supervisor.store, { taskId: probe.taskId, toolCallId: probe.toolCallId });
		assert.equal(tool.status, "ok");
		let toolBody = tool.text, cursor = tool.nextCursor;
		while (cursor) {
			const page = readRecord(supervisor.events, supervisor.store, { ref: tool.ref, cursor });
			assert.equal(page.status, "ok");
			toolBody += page.text; cursor = page.nextCursor;
		}
		recordReadMs.oldestWorkerTool = elapsed(toolStart);
		assert.equal(toolBody, probe.text);
		return { constructorMs, startupMs, idle, ready, hotChatRows, recordReadMs,
			...(fixtureModel ? { continuity: await measureContinuity(root, supervisor, paths, fixture, fixtureModel) } : {}) };
	} finally { await supervisor.dispose(); fixtureModel?.faux.unregister(); }
}

function child(mode, root, home, days = 0) {
	mkdirSync(join(home, ".xdg-state"), { recursive: true });
	const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
		XDG_STATE_HOME: join(home, ".xdg-state"), XDG_CONFIG_HOME: join(home, ".xdg-config"),
		XDG_DATA_HOME: join(home, ".xdg-data"), XDG_CACHE_HOME: join(home, ".xdg-cache"),
		PI_OFFLINE: "1", CI: "1", NO_COLOR: "1" };
	const result = spawnSync(process.execPath,
		["--conditions=source", "--expose-gc", self, "__child", mode, root, home, String(days)],
		{ cwd: root, env, encoding: "utf8", timeout: mode === "continuity" ? 300_000 : 180_000 });
	if (result.status !== 0 || result.error) throw new Error(`${mode} failed: ${result.error ?? result.status}\n${result.stderr}\n${result.stdout}`);
	const line = result.stdout.split("\n").find(line => line.startsWith("BENCHMARK_RESULT "));
	assert.ok(line, result.stdout);
	return JSON.parse(line.slice("BENCHMARK_RESULT ".length));
}

if (process.argv[2] === "__child") {
	const [, , , mode, root, home, days] = process.argv;
	console.log("BENCHMARK_RESULT " + JSON.stringify(await (mode === "seed" ? seed(root, home, Number(days)) : measure(root, home, mode === "continuity"))));
} else {
	const { values } = parseArgs({ options: {
		base: { type: "string" }, candidate: { type: "string" }, days: { type: "string", default: "1,30,90" },
		runs: { type: "string", default: "3" }, "baseline-only": { type: "boolean" }, "candidate-only": { type: "boolean" }, continuity: { type: "boolean" },
	} });
	assert.ok(values.base, "Usage: node scripts/bench/history-storage.mjs --base /checkout-at-8222697 [--candidate /checkout] [--days 1,30,90] [--runs 3]");
	assert.ok(!(values["baseline-only"] && values["candidate-only"]));
	const runs = Number(values.runs);
	const days = values.days.split(",").map(Number);
	assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 20 && days.every(x => Number.isInteger(x) && x >= 1 && x <= 90));
	const tmp = mkdtempSync(join(tmpdir(), "rally-history-benchmark-"));
	const baseline = resolve(values.base);
	const candidate = resolve(values.candidate ?? repo);
	const results = [];
	try {
		for (const window of days) {
			const source = join(tmp, "source-" + window);
			const sourceDisk = child("seed", baseline, source, window);
			const variants = [
				...(!values["candidate-only"] ? [["base", baseline]] : []),
				...(!values["baseline-only"] ? [["candidate", candidate]] : []),
			];
			const row = { days: window, sourceDisk, samples: { base: [], candidate: [] } };
			for (let run = 0; run < runs; run++) {
				// Alternate variant order to reduce filesystem cache/order bias. Processes are fresh; OS caches aren't flushed.
				const order = run % 2 ? [...variants].reverse() : variants;
				for (const [label, root] of order) {
					const home = join(tmp, "run-" + window + "-" + run + "-" + label);
					cpSync(source, home, { recursive: true });
					const first = child("measure", root, home);
					const firstDisk = disk(join(home, ".rally"));
					// A sidecar can fingerprint the original inode. Reopen the same directory
					// in a new process rather than copying a prepared sidecar to another inode.
					const restart = child(values.continuity ? "continuity" : "measure", root, home);
					row.samples[label].push({ first: { ...first, disk: firstDisk },
						restart: { ...restart, disk: disk(join(home, ".rally")) } });
					rmSync(home, { recursive: true, force: true });
				}
			}
			results.push(row);
			console.error("Measured " + window + " days");
			rmSync(source, { recursive: true, force: true });
		}
		console.log(JSON.stringify({ node: process.version, cpu: cpus()[0]?.model, platform: platform(), kernel: release(), results }, null, 2));
	} finally { rmSync(tmp, { recursive: true, force: true }); }
}
