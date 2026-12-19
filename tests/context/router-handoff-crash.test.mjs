import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { fauxAssistantMessage, registerFauxProvider } from "@rally/ai/compat";
import { ModelStore } from "../../src/main/model-store.ts";
import { ensureRallyDirs, resolveRallyPaths } from "../../src/main/paths.ts";
import { contextContinuity } from "../../src/main/supervisor/context-coach.ts";
import { EventLog } from "../../src/main/supervisor/event-log.ts";
import { chatEvidence, readRecord } from "../../src/main/supervisor/record-evidence.ts";
import { TaskSnapshot } from "../../src/main/supervisor/task-snapshot.ts";
import { MainAgent } from "../../src/main/supervisor/main-agent.ts";
import { TaskStore } from "../../src/main/supervisor/task-store.ts";
import { defaultModel } from "../../src/shared/models.ts";

const original = "只整理草稿，请勿发布。";
const processed = "另一个已经处理的请求";
const queued = "等会儿复核草稿";
const cancelled = "撤回测试，不得进入模型";
const marker = "CHECKPOINT_REBUILT_FROM_SOURCE";
const source = { platform: "qq", appId: "fixture", chatId: "fixture-owner", messageId: "fixture-im" };
const receiptPath = home => join(home, "fake-im-accepted");

async function waitFor(ready) {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (ready()) return;
		await setTimeout(15);
	}
	assert.fail("Timed out waiting for durable inbox state");
}

function text(message) {
	if (typeof message?.content === "string") return message.content;
	return message?.content?.map(block => block.type === "text" ? block.text : "").join("") ?? "";
}

async function child(mode, home) {
	const paths = resolveRallyPaths(home);
	ensureRallyDirs(paths);
	// Hold synchronously at the exact commit boundary. The parent kills this OS process,
	// so no finally, pause or dispose path can turn the fixture into a graceful restart.
	class CrashLog extends EventLog {
		append(kind, data) {
			if (kind === "router_handoff" && mode === "crash-before") checkpoint(data, "before");
			const event = super.append(kind, data);
			if (kind === "router_handoff" && mode === "crash-after") checkpoint(data, "after");
			return event;
		}
	}
	function checkpoint(data, boundary) {
		process.send({ boundary, logicalId: data.logicalId, executionId: data.executionId, seedFile: data.seedFile });
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
		throw new Error("Parent did not kill child at handoff boundary");
	}
	const events = new CrashLog(paths.eventsFile, 24 * 1024);
	const snapshot = new TaskSnapshot(paths.snapshotFile, events);
	const tasks = new TaskStore(events, paths.workspaceDir, () => {}, undefined, snapshot.recover());
	const provider = "handoff-crash-faux";
	const faux = registerFauxProvider({ provider, models: [{ id: "main", contextWindow: 32768, maxTokens: 3072 }] });
	const models = new ModelStore(paths.modelsFile);
	writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	await models.save([{ id: provider, name: "Offline fixture", protocol: "messages", baseUrl: "http://127.0.0.1:0", apiKey: "mock", models: [defaultModel("main")] }]);
	const runtime = await models.whenReady();
	runtime.registerProvider(provider, { api: faux.api, apiKey: "mock", baseUrl: "http://127.0.0.1:0",
		models: faux.models.map(model => ({ ...model, type: "chat" })) });
	models.setActive({ provider, model: "main", thinkingLevel: "off" });

	let main, canRun = true;
	main = new MainAgent(paths, events, () => {}, {
		models, canRun: () => canRun, canReply: () => true,
		reply: async (destination, body) => {
			assert.deepEqual(destination, source);
			appendFileSync(receiptPath(home), body + "\n");
			throw new Error("Offline adapter: accepted, response lost");
		},
		continuity: contextContinuity({ models, events, tasks, cwd: paths.mainCwd, agentDir: paths.agentDir, canRun: () => true }),
		handoffRuntime: () => ({
			tasks: tasks.list().map(task => ({ id: task.id, runId: task.runs.at(-1)?.id, state: "open" })),
			operations: tasks.list().flatMap(task => tasks.operations.list(task.id).map(op => ({ id: op.id, taskId: task.id, runId: op.runId, state: op.state }))),
			gates: [], jobs: [], schedules: [], relays: [],
			inbox: main.state().messages.flatMap(line => line.delivery ? [{ id: line.id, state: line.delivery.status }] : []),
		}),
	});
	const row = value => main.state().messages.find(line => line.role === "user" && line.text === value);
	try {
		await main.start();
		if (mode === "resume-corrupt") {
			assert.match(main.state().notice ?? "", /ROUTER_HANDOFF_COMMITTED_SEED_INVALID/);
			assert.equal(main.state().model, null);
			assert.equal(row(processed).delivery.reply.status, "unknown");
			assert.equal(readFileSync(receiptPath(home), "utf8"), "已有但未确认的回复\n");
		} else if (mode.startsWith("crash-")) {
			await main.newConversation();
			faux.setResponses([fauxAssistantMessage("草稿限制已记录"), fauxAssistantMessage("已有但未确认的回复")]);
			await main.send(original);
			await waitFor(() => row(original)?.delivery?.status === "done");
			const task = tasks.create({
				title: "仅整理草稿", quotes: [main.quote({ id: row(original).id })], dependsOn: [],
				scope: [], cwd: paths.workspaceDir, mode: "readonly", autoApprove: true,
			}).task;
			const run = tasks.startRun(task.id, "dispatch", "faux");
			await assert.rejects(tasks.operations.execute(task, run, "unknown-effect", "mcp__fixture__write",
				{ fixture: "no real operation" }, async () => { throw Error("Offline acknowledgement loss"); }, () => false),
				/Offline acknowledgement loss/);
			await main.receiveFromIm(processed, source);
			await waitFor(() => row(processed)?.delivery?.reply?.status === "unknown");
			const originalRef = chatEvidence(events, row(original).id, true).ref;
			// Seal the original chat, task and operation before compaction. Generic padding is not model evidence.
			for (let i = 0; i < 64; i++) events.append("user_seen", { fixture: "x".repeat(1024) });
			const sealed = readdirSync(join(paths.eventsFile, "..")).filter(name => name.endsWith(".jsonl.index"));
			assert.ok(sealed.length >= 2, "originals should be cold before projection");
			faux.setResponses([context => {
				const input = JSON.parse(text(context.messages.findLast(message => message.role === "user")));
				const required = input.required.find(item => item.text === original);
				assert.ok(required, "compaction must receive the archived task requirement");
				return fauxAssistantMessage(JSON.stringify({ sections: {
					focus: [{ text: "COMPACTED_BEFORE_HANDOFF", refs: [] }],
					requirements: input.required.map(item => ({ text: "按原文核对现行要求", refs: [item.ref] })),
					state: [], decisions: [], open: [], lookup: [],
				} }));
			}]);
			assert.equal(await main.reset(), true, main.state().notice);
			canRun = false;
			await main.send(queued);
			await main.send(cancelled);
			await main.updateInbox({ action: "cancel", id: row(cancelled).id });
			await main.abort();
			canRun = true;
			const logicalId = main.state().conversation.id;
			assert.ok(snapshot.flush(), "save the trusted task checkpoint before the simulated crash");
			const checkpoint = events.lastSeq();
			writeFileSync(join(home, "baseline.json"), JSON.stringify({ logicalId, checkpoint, originalRef, taskId: task.id, runId: run.id, originalId: row(original).id, queuedId: row(queued).id, cancelledId: row(cancelled).id }));
			faux.setResponses([context => {
				const body = text(context.messages.findLast(message => message.role === "user"));
				assert.ok(!body.includes(queued) && !body.includes(cancelled), "unadmitted body reached the Coach");
				const input = JSON.parse(body);
				const refs = input.protectedRefs;
				return fauxAssistantMessage(JSON.stringify({
					sections: {
						focus: [{ text: marker, refs: refs.slice(0, 1) }],
						requirements: refs.map(ref => ({ text: "按原文核对当前要求", refs: [ref] })),
						state: [], decisions: [], open: [], lookup: [],
					},
					reviewed: input.requiredReview,
				}));
			}]);
			await main.handoff();
			assert.fail("Expected SIGKILL during the durable commit");
		} else {
			const baseline = JSON.parse(readFileSync(join(home, "baseline.json"), "utf8"));
			const committed = mode === "resume-after";
			assert.equal(main.state().conversation.id, baseline.logicalId);
			assert.equal(main.quote({ id: baseline.originalId }).text, original);
			assert.equal(snapshot.loadedSeq, baseline.checkpoint);
			assert.equal(readRecord(events, tasks, { ref: baseline.originalRef }).text, original);
			assert.equal(row(queued).id, baseline.queuedId);
			assert.equal(row(queued).delivery.status, "queued");
			assert.equal(row(cancelled).id, baseline.cancelledId);
			assert.equal(row(cancelled).delivery.status, "cancelled");
			assert.equal(row(processed).delivery.reply.status, "unknown");
			assert.deepEqual(tasks.get(baseline.taskId).runs.map(run => run.id), [baseline.runId]);
			assert.deepEqual(tasks.operations.list(baseline.taskId).map(({ id, state }) => [id, state]), [["unknown-effect", "unknown"]]);
			assert.equal(events.ofKind("chat_reset").length, 1);
			assert.equal(events.ofKind("router_handoff").length, Number(committed));
			let requests = 0;
			faux.setResponses([context => {
				requests++;
				const payload = context.messages.map(text).join("\n");
				assert.equal(payload.includes(marker), committed, "wrong execution projection loaded");
				assert.equal(payload.includes("COMPACTED_BEFORE_HANDOFF"), !committed);
				assert.ok(payload.includes(original) && payload.includes(queued));
				assert.ok(!payload.includes(cancelled));
				return fauxAssistantMessage("安全继续原请求");
			}]);
			await main.updateInbox({ action: "resume" });
			await waitFor(() => row(queued).delivery.status === "done");
			assert.equal(requests, 1);
			assert.deepEqual(main.state().messages.filter(line => line.role === "assistant" && line.replyTo === baseline.queuedId).map(line => line.text), ["安全继续原请求"]);
			assert.equal(readFileSync(receiptPath(home), "utf8"), "已有但未确认的回复\n");
		}
	} finally {
		await main.dispose();
		snapshot.dispose(false);
		events.close();
		faux.unregister();
	}
	process.send("recovered", () => process.disconnect());
}

if (process.argv[2] === "child") await child(process.argv[3], process.argv[4]);
else for (const boundary of ["before", "after"]) {
	test(`cold startup recovers the only committed Router after SIGKILL ${boundary} switch`, { timeout: 30_000, skip: process.platform === "win32" }, async () => {
		const home = mkdtempSync(join(tmpdir(), "rally-handoff-kill-"));
		const children = [];
		const run = mode => {
			const proc = fork(fileURLToPath(import.meta.url), ["child", mode, home], { execArgv: ["--conditions=source"] });
			children.push(proc);
			const exit = once(proc, "exit");
			const message = Promise.race([once(proc, "message").then(([item]) => item),
				exit.then(([code, signal]) => assert.fail(`Child ${mode} exited before checkpoint: ${code ?? signal}`))]);
			return { proc, exit, message };
		};
		try {
			const crashed = run("crash-" + boundary);
			const checkpoint = await crashed.message;
			assert.equal(checkpoint.boundary, boundary);
			assert.ok(checkpoint.logicalId && checkpoint.executionId);
			crashed.proc.kill("SIGKILL");
			assert.equal((await crashed.exit)[1], "SIGKILL");
			const resumed = run("resume-" + boundary);
			assert.equal(await resumed.message, "recovered");
			assert.equal((await resumed.exit)[0], 0);
			if (boundary === "after") {
				const paths = resolveRallyPaths(home);
				const seed = join(paths.sessionsMainDir, checkpoint.logicalId, ".routers", checkpoint.executionId, checkpoint.seedFile);
				const saved = readFileSync(seed, "utf8");
				assert.ok(saved.includes(marker));
				writeFileSync(seed, saved.replace(marker, "MODIFIED_SEED"));
				const invalid = run("resume-corrupt");
				assert.equal(await invalid.message, "recovered");
				assert.equal((await invalid.exit)[0], 0);
			}
		} finally {
			await Promise.all(children.map(async proc => {
				if (proc.exitCode === null && proc.signalCode === null) {
					const exit = once(proc, "exit");
					proc.kill("SIGKILL");
					await exit;
				}
			}));
			rmSync(home, { recursive: true, force: true });
		}
	});
}
