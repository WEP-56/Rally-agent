import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, type TranscriptContext } from "@rally/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { ModelStore } from "../../../../src/main/model-store.ts";
import { ensureRallyDirs, resolveRallyPaths } from "../../../../src/main/paths.ts";
import { AuditLog } from "../../../../src/main/supervisor/audit.ts";
import { contextContinuity, type ContextCoachInput } from "../../../../src/main/supervisor/context-coach.ts";
import { EventLog } from "../../../../src/main/supervisor/event-log.ts";
import { GateService } from "../../../../src/main/supervisor/gates.ts";
import { MainAgent, type MainAgentOptions } from "../../../../src/main/supervisor/main-agent.ts";
import { rallyState } from "../../../../src/main/supervisor/rally-state.ts";
import { collectEvidence, readRecord } from "../../../../src/main/supervisor/record-evidence.ts";
import { TaskStore } from "../../../../src/main/supervisor/task-store.ts";
import { defaultModel } from "../../../../src/shared/models.ts";
import { createHarness, getMessageText } from "./harness.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

// Deterministic transport/semantic stubs exercise storage, projection, and host invariants only.
// This replay does not measure a real model's ability to infer intent or choose useful evidence.
type Host = NonNullable<MainAgentOptions["continuity"]>;
type Source = ReturnType<Host["readSnapshot"]>["requiredSources"][number];
type Draft = NonNullable<Awaited<ReturnType<NonNullable<Host["rebuild"]>>>>;

function reply(context: TranscriptContext): string {
	return context.messages.map(getMessageText).join("\n");
}

function draft(sources: Source[], stage: string, state = "Check live task state before action"): Draft {
	return {
		sections: {
			focus: [{ text: "REPLAY_SUMMARY_" + stage, refs: [] }],
			requirements: [{ text: "Check the latest cited user correction before action.", refs: sources.map(source => source.ref) }],
			state: [{ text: state, refs: [] }],
			decisions: [],
			open: [{ text: "A missing receipt is not a successful send. Do not repeat it.", refs: [] }],
			lookup: [],
		},
	};
}

async function fixture({ contextWindow = 32768, maxTokens = 2048 } = {}) {
	vi.stubEnv("PI_OFFLINE", "1");
	const provider = "continuity-replay";
	const harness = await createHarness({ provider, models: [{ id: "main", contextWindow, maxTokens }] });
	cleanups.push(() => harness.cleanup());
	const paths = resolveRallyPaths(join(harness.tempDir, "home"));
	ensureRallyDirs(paths);
	writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	const models = new ModelStore(paths.modelsFile);
	await models.save([{ id: provider, name: "Offline replay", protocol: "messages", baseUrl: "http://localhost:0", apiKey: "fixture", models: [defaultModel("main")] }]);
	const runtime = (await models.whenReady())!;
	runtime.registerProvider(provider, {
		api: harness.faux.api,
		apiKey: "fixture",
		baseUrl: "http://localhost:0",
		models: harness.models.map(model => ({ ...model, type: "chat" as const })),
	});
	models.setActive({ provider, model: "main", thinkingLevel: "off" });

	const open = async (makeHost: (events: EventLog, store: TaskStore, main: () => MainAgent) => Host) => {
		const events = new EventLog(paths.eventsFile);
		const store = new TaskStore(events, paths.workspaceDir, () => {});
		const audit = new AuditLog(join(paths.stateDir, "test-audit.jsonl"), events);
		let main!: MainAgent;
		main = new MainAgent(paths, events, () => {}, {
			models,
			segmentCompactions: 3,
			taskState: () => rallyState(store, 0, 4, false),
			continuity: makeHost(events, store, () => main),
		});
		const gates = new GateService({ store, events, audit, quote: ref => main.quote(ref), requested: () => {}, notice: () => {} });
		let closed = false;
		const close = async () => {
			if (closed) return;
			closed = true;
			gates.dispose();
			await main.dispose();
			events.close();
		};
		cleanups.push(close);
		await main.start();
		return { main, events, store, audit, gates, close };
	};

	const manager = (conversationId: string) => SessionManager.continueRecent(paths.mainCwd, join(paths.sessionsMainDir, conversationId));
	const turn = async (main: MainAgent, input: string, output: string, inspect?: (context: TranscriptContext) => void) => {
		harness.setResponses([context => {
			inspect?.(context);
			return fauxAssistantMessage(output);
		}]);
		await main.send(input);
		await vi.waitFor(() => {
			const line = main.state().messages.findLast(item => item.role === "user" && item.text === input);
			expect(line?.delivery?.status, line?.delivery?.error).toBe("done");
			expect(main.isBusy()).toBe(false);
		});
		const line = main.state().messages.findLast(item => item.role === "user" && item.text === input)!;
		expect(main.state().messages.findLast(item => item.role === "assistant" && item.replyTo === line.id)?.text).toBe(output);
		return line.id;
	};

	return { harness, paths, models, open, manager, turn };
}

describe("persistent continuity replay (offline host invariants)", () => {
	it("retains 80 protected revisions, each with a canonical readback, outside the hot index", async () => {
		const { harness, open, manager, turn } = await fixture();
		let sources: Source[] = [];
		const instance = await open((events, store) => ({
			readSnapshot() {
				const cohort = collectEvidence(events, store.list(), 0);
				sources = cohort.userEvents.flatMap(line =>
					line.ref && line.text.startsWith("修订：")
						? [{ ref: line.ref, text: line.text, role: "user" }]
						: [],
				);
				return { revision: String(events.lastSeq()), through: cohort.asOfSeq, requiredSources: sources };
			},
			async rebuild(request) {
				return draft(request.snapshot.requiredSources, "REBUILT");
			},
		}));
		await instance.main.newConversation();
		const logicalId = instance.main.state().conversation!.id;
		for (let n = 1; n <= 80; n++) {
			instance.events.append("chat_message", { n: 1000+n, role: "user", text: "修订：组" + n + "\n保留原文", delivery: { status: "done" } });
		}
		for (let stage = 1; stage <= 4; stage++) {
			await turn(instance.main, "按最新修订核对：" + stage, "当前轮已闭合");
			harness.setResponses([ctx => {
				const payload = JSON.parse(getMessageText(ctx.messages.findLast(message => message.role === "user")!)) as { required: Source[] };
				expect(payload.required).toHaveLength(80);
				expect(payload.required.every(source => source.ref.startsWith("原"))).toBe(true);
				return fauxAssistantMessage(JSON.stringify(draft(payload.required, "RAW_" + stage)));
			}]);
			expect(await instance.main.reset(), instance.main.state().notice ?? "manual compaction").toBe(true);
		}
		const entry = manager(logicalId).getBranch().findLast(row => row.type === "compaction")!;
		expect(entry.details).toMatchObject({ continuity: { verifiedRefs: sources.map(source => source.ref), depth: 0 } });
		expect(sources).toHaveLength(80);
		for (const source of sources) {
			expect(entry.summary.split(source.ref)).toHaveLength(2);
			expect(entry.summary).toContain(` → ${source.ref}] ${JSON.stringify(source.text)}`);
			expect(readRecord(instance.events, instance.store, { ref: source.ref })).toMatchObject({ status: "ok", text: source.text });
		}
	});

	it("keeps the same logical timeline and original corrections over 1/3/5/10 cumulative manual compactions", async () => {
		const { harness, paths, open, manager, turn } = await fixture();
		let latestUserId = "", stage = 0, coachCalls = 0;
		let sources: Source[] = [];
		const makeHost: Parameters<typeof open>[0] = (events, store, main) => ({
			readSnapshot(since = 0) {
				const user = latestUserId ? main().quote({ id: latestUserId }) : null;
				const ref = latestUserId ? main().search({ id: latestUserId }).messages[0]?.ref : undefined;
				sources = user && ref ? [{ ref, text: user.text, role: "user" }] : [];
				const cohort = collectEvidence(events, store.list(), since);
				const evidence = [...sources, ...cohort.userEvents.flatMap(line => line.ref ? [{ ref: line.ref, text: line.text, role: "user" }] : [])];
				return { revision: String(events.lastSeq()), through: cohort.asOfSeq, requiredSources: sources, evidence };
			},
			async rebuild(request) {
				coachCalls++;
				expect(request.snapshot.requiredSources.some(source => source.text.includes("禁止发送周报"))).toBe(true);
				const unknown = store.list().flatMap(task => store.operations.list(task.id)).find(operation => operation.state === "unknown");
				return draft(request.snapshot.requiredSources, String(stage), "Do not repeat " + (unknown?.id ?? "unknown operations"));
			},
		});
		let instance = await open(makeHost);
		await instance.main.newConversation();
		const logicalId = instance.main.state().conversation!.id;
		const original = "用户最初的想法：准备周报，可考虑发到团队群。";
		const changed = "我改主意了：只做草稿，禁止发送周报。不要重试以前没回执的发送。";
		const originalId = await turn(instance.main, original, "旧方向已记录");
		latestUserId = await turn(instance.main, changed, "更正与禁止条件已记录");
		const correctionId = latestUserId;
		const correctionRef = instance.main.search({ id: correctionId }).messages[0]?.ref;
		expect(correctionRef).toMatch(/^chat:/);
		const review = instance.store.create({
			title: "周报草稿", quotes: [instance.main.quote({ id: correctionId })!], dependsOn: [],
			scope: [], cwd: paths.workspaceDir, mode: "readonly", autoApprove: true,
		}).task;
		const independent = instance.store.create({
			title: "另一项周度核对", quotes: [], dependsOn: [],
			scope: [], cwd: paths.workspaceDir, mode: "readonly", autoApprove: true,
		}).task;
		const run = instance.store.startRun(review.id, "dispatch", "faux");
		const otherRun = instance.store.startRun(independent.id, "dispatch", "faux");
		const gate = instance.gates.request(review, run.id, "late-send", "mcp__fixture__send", { target: "fixture" },
			{ action: "发周报", scope: ["fixture"], alternative: "只留草稿" }, undefined, review.cwd, true);
		const veto = review.gates!.at(-1)!;
		instance.gates.decide(veto.id, "deny", "user", [], "已撤回旧发送意向");
		await expect(gate).resolves.toMatchObject({ value: "deny" });
		let effects = 0;
		await expect(instance.store.operations.execute(independent, otherRun, "receipt-lost", "mcp__fixture__post", { content: "fixture" },
			async () => { effects++; throw new Error("fixture: no remote acknowledgement"); }, () => false)).rejects.toThrow("no remote acknowledgement");
		instance.store.recoverWorker(independent, otherRun);

		let previousEntry = "";
		const boundedSizes: number[] = [];
		for (stage = 1; stage <= 10; stage++) {
			const noise = "RAW_TURN_BODY_" + stage + "\n" + "irrelevant ".repeat(90);
			await turn(instance.main, "只查询进度，第 " + stage + " 次；沿用上面的更正。", noise, context => {
				const content = reply(context);
				if (stage > 1) {
					expect([...content.matchAll(/REPLAY_SUMMARY_(\d+)/g)].map(match => match[1])).toEqual([String(stage - 1)]);
					expect(content).not.toContain("RAW_TURN_BODY_" + (stage - 1));
				}
				expect(content).toContain(review.id);
				expect(content).toContain(independent.id);
			});
			harness.setResponses([() => fauxAssistantMessage(JSON.stringify(draft(sources, String(stage))))]);
			expect(await instance.main.reset(), instance.main.state().notice ?? "manual compaction").toBe(true);
			const persisted = manager(logicalId);
			const entry = persisted.getBranch().findLast(item => item.type === "compaction");
			expect(entry?.id).toBeTruthy();
			const metadata = entry?.details as { continuity: { total: number; depth: number; verifiedThrough?: number } };
			expect(metadata.continuity.total).toBe(stage);
			expect(metadata.continuity.depth).toBeLessThan(3);
			if (stage >= 5) expect(metadata.continuity.verifiedThrough).toBeGreaterThan(0);
			expect(entry?.id).not.toBe(previousEntry);
			previousEntry = entry!.id;
			const projected = JSON.stringify(persisted.buildSessionContext().messages);
			expect(projected).toContain("REPLAY_SUMMARY_" + stage);
			expect(projected).not.toContain("RAW_TURN_BODY_" + stage);
			boundedSizes.push(Buffer.byteLength(projected));

			if ([1, 3, 5, 10].includes(stage)) {
				expect(instance.main.state().conversation?.id).toBe(logicalId);
				expect(instance.main.quote({ id: originalId })?.text).toBe(original);
				expect(instance.main.quote({ id: correctionId })?.text).toBe(changed);
				expect(instance.main.search({ id: correctionId }).messages[0]?.ref).toBe(correctionRef);
				expect(readRecord(instance.events, instance.store, { ref: correctionRef })).toMatchObject({
					status: "ok", kind: "chat", text: changed, source: { id: correctionId, role: "user" },
				});
				expect(instance.events.ofKind("chat_compacted")).toHaveLength(stage);
				expect(instance.store.get(review.id)?.runs.map(item => item.id)).toEqual([run.id]);
				expect(instance.store.get(review.id)?.gates?.find(item => item.id === veto.id)?.decision?.value).toBe("deny");
				expect(instance.store.operations.list(independent.id)).toEqual([expect.objectContaining({ id: "receipt-lost", state: "unknown" })]);
			}

			if (stage === 5) {
				await instance.close();
				instance = await open(makeHost);
				expect(instance.main.state().conversation?.id).toBe(logicalId);
				expect(instance.main.quote({ id: correctionId })?.text).toBe(changed);
				expect(instance.main.search({ id: correctionId }).messages[0]?.ref).toBe(correctionRef);
				expect(readRecord(instance.events, instance.store, { ref: correctionRef })).toMatchObject({
					status: "ok", kind: "chat", text: changed, source: { id: correctionId, role: "user" },
				});
				expect(instance.events.ofKind("segment_rotated").length).toBeGreaterThan(0);
				expect(() => instance.store.resume(independent.id, { autoApprove: true })).toThrow(/结果未知|RESULT_UNKNOWN/);
			}
		}
		expect(coachCalls).toBeGreaterThan(0);
		expect(boundedSizes.at(-1)!).toBeLessThan(Math.max(...boundedSizes.slice(0, 5)) * 1.25);
		expect(effects).toBe(1);
	}, 30000);

	it("reopens prior verified original requirements in a later production Coach without a task quote", async () => {
		const { harness, paths, models, open, manager, turn } = await fixture();
		const host: Parameters<typeof open>[0] = (events, store) => contextContinuity({
			models, events, tasks: store, cwd: paths.mainCwd, agentDir: paths.agentDir, canRun: () => true,
		});
		let instance = await open(host);
		await instance.main.newConversation();
		const conversationId = instance.main.state().conversation!.id;
		const conversationFloor = instance.events.ofKind("chat_reset").at(-1)?.seq ?? 0;
		const original = "长期要求：周报只做草稿，不得发送给任何人。";
		const originId = await turn(instance.main, original, "了解这个限制。");
		const originRef = instance.main.search({ id: originId }).messages[0]?.ref;
		expect(originRef).toMatch(/^chat:/);
		expect(instance.store.list()).toHaveLength(0);
		const coaches: ContextCoachInput[] = [];
		let firstVerifiedThrough: number | undefined;
		for (let stage = 1; stage <= 7; stage++) {
			await turn(instance.main, "聊聊进度 " + stage + "，不改变原来的要求。", "没有动作，正常汇报 " + stage);
			harness.setResponses([context => {
				const payload = JSON.parse(getMessageText(context.messages.findLast(message => message.role === "user")!)) as
					| ContextCoachInput
					| { required: Source[]; evidence: Source[] };
				if (!("requiredReview" in payload)) return fauxAssistantMessage(JSON.stringify(draft(payload.required, "ROLLING_" + stage)));
				coaches.push(payload);
				const required = payload.evidence.filter(source => payload.protectedRefs.includes(source.ref));
				const reviewed = payload.evidence.find(source => source.text === original);
				const candidate = draft([...new Map([...required, ...(reviewed ? [reviewed] : [])].map(source => [source.ref, source])).values()], "COACH_" + stage);
				if (reviewed) candidate.sections.requirements[0].text = "周报只做草稿，不得发送；精确限制回查用户原话。";
				return fauxAssistantMessage(JSON.stringify({ ...candidate, reviewed: payload.requiredReview }));
			}]);
			expect(await instance.main.reset(), instance.main.state().notice ?? "production Coach compaction").toBe(true);
			if (stage === 4) {
				const entry = manager(conversationId).getBranch().findLast(item => item.type === "compaction");
				firstVerifiedThrough = (entry?.details as { continuity: { verifiedThrough?: number } }).continuity.verifiedThrough;
				expect(firstVerifiedThrough).toBeGreaterThan(0);
				await instance.close();
				instance = await open(host);
				expect(instance.main.state().conversation?.id).toBe(conversationId);
			}
		}
		expect(coaches).toHaveLength(2);
		expect(coaches[0].coveredSince).toBe(conversationFloor);
		expect(coaches[1].coveredSince).toBe(firstVerifiedThrough);
		expect(coaches[1].asOfSeq).toBeGreaterThan(firstVerifiedThrough!);
		expect(coaches[1].userEvents).not.toContainEqual(expect.objectContaining({ id: originId }));
		const origin = coaches[1].evidence.find(source => source.text === original);
		expect(origin).toMatchObject({ ref: expect.stringMatching(/^r\d+$/), text: original, role: "user" });
		expect(coaches[1].requiredReview).toContain(origin?.ref);
		const rebuilt = manager(conversationId).getBranch().findLast(item => item.type === "compaction");
		expect((rebuilt?.details as { continuity: { verifiedRefs: string[] } }).continuity.verifiedRefs).toContain(originRef);
		expect(JSON.stringify(manager(conversationId).buildSessionContext().messages)).toContain("周报只做草稿，不得发送");
	}, 30000);

	it("rebuilds over-size original evidence in bounded pages; never sends private inbox bodies and discards incomplete, stale passes", async () => {
		const { harness, paths, models } = await fixture();
		const events = new EventLog(paths.eventsFile);
		cleanups.push(() => events.close());
		const store = new TaskStore(events, paths.workspaceDir, () => {});
		const host = contextContinuity({ models, events, tasks: store, cwd: paths.mainCwd, agentDir: paths.agentDir, canRun: () => true });
		const hidden = ["QUEUED_PRIVATE", "WITHDRAWN_PRIVATE", "NOT_STARTED_PRIVATE"];
		for (const [i, status] of ["queued", "cancelled", "failed"].entries())
			events.append("chat_message", { n: i + 1, role: "user", text: hidden[i], delivery: { status, notStarted: true } });
		const sources = ["A：原先考虑发送周报。", "B：独立任务不能发布。", "逐字文档：" + "繁🧭文".repeat(9000), "A：改口，不要发，只留草稿。"];
		for (const [i, text] of sources.entries()) events.append("chat_message", { n: i + 10, role: "user", text, delivery: { status: "done" } });
		store.create({ title: "A 草稿", cwd: paths.workspaceDir, mode: "readonly", scope: [], dependsOn: [], autoApprove: false,
			quotes: [{ messageId: "#10", kind: "user", text: sources[0], at: 123 }] });
		const snapshot = host.readSnapshot();
		const request = { snapshot, since: 0, evidence: snapshot.evidence!, summaryBudget: 4096, indexBudget: 1024, signal: AbortSignal.timeout(30_000) };
		const captures: ContextCoachInput[] = [];
		function accept(ctx: TranscriptContext) {
			const text = getMessageText(ctx.messages.findLast(message => message.role === "user")!);
			for (const marker of hidden) expect(text).not.toContain(marker);
			const batch = JSON.parse(text) as ContextCoachInput;
			captures.push(batch);
			// Deterministic semantic stand-in, not a live-model fidelity assertion.
			const requirements = [...batch.earlierFindings?.requirements ?? []];
			for (const record of batch.evidence) {
				if (record.text.startsWith("A：")) {
					const previous = requirements.findIndex(item => item.text.startsWith("A："));
					const superseded = previous >= 0 ? requirements.splice(previous, 1)[0].refs : [];
					requirements.push({ text: record.text, refs: [...superseded, record.ref] });
				}
				if (record.text.startsWith("B：")) requirements.push({ text: record.text, refs: [record.ref] });
			}
			return fauxAssistantMessage(JSON.stringify({ sections: { focus: [], requirements, state: [], decisions: [], open: [], lookup: [] },
				reviewed: batch.requiredReview }));
		}
		harness.setResponses(Array.from({ length: 24 }, () => accept));
		const result = await host.rebuild!(request);
		expect(captures.length).toBeGreaterThan(1);
		expect(captures.flatMap(batch => batch.userEvents).slice(0, 3).map(({ status, id }) => [status, id]))
			.toEqual([["queued", "#1"], ["cancelled", "#2"], ["failed", "#3"]]);
		const allSourceText = captures.flatMap(batch => batch.evidence.filter(row => row.role?.startsWith("user")).map(row => row.text)).join("");
		expect(allSourceText).toBe(sources.join(""));
		expect(captures[0].evidence[0]).toMatchObject({ role: expect.stringContaining("frozen user quote from #10 at 123"), text: sources[0] });
		for (const batch of captures) expect(batch.userEvents.every(event => !("text" in event))).toBe(true);
		expect(result?.sections.requirements.map(row => row.text)).toEqual([sources[1], sources[3]]);
		const ids = captures.flatMap(batch => batch.requiredReview);
		expect(new Set(ids).size).toBe(ids.length);
		const canonical = [
			snapshot.evidence!.find(source => source.role?.startsWith("frozen user quote"))!.ref,
			"user-event:1", "user-event:2", "user-event:3",
			...snapshot.evidence!.filter(source => source.ref.startsWith("chat:")).flatMap(source => {
				const chunks = captures.flatMap(page => page.evidence.filter(row => /^user \(slice /.test(row.role ?? "")));
				return source.text === sources[2]
					? chunks.map(chunk => source.ref + "@" + chunk.role!.match(/slice (\d+:\d+)/)![1])
					: [source.ref];
			}),
			snapshot.evidence!.find(source => source.role?.startsWith("host operation"))!.ref,
			"runtime:" + store.list()[0].id,
		];
		let offset = 0;
		expect(result?.coverage).toEqual({ since: 0, through: snapshot.through, window: 32768, reviewed: ids.length,
			batches: captures.map(batch => {
				const units = batch.requiredReview.length;
				const refs = canonical.slice(offset, offset += units);
				return { units, first: refs[0], last: refs.at(-1), digest: createHash("sha256").update(JSON.stringify(refs)).digest("hex") };
			}) });
		// The first page is never a checkpoint; losing the last id on a later page invalidates the whole pass.
		harness.setResponses([accept, () => fauxAssistantMessage(JSON.stringify({ sections: {}, reviewed: [] }))]);
		await expect(host.rebuild!(request)).rejects.toThrow("INCOMPLETE_REVIEW");
		harness.setResponses([ctx => {
			const partial = accept(ctx);
			events.append("chat_message", { n: 44, role: "user", text: "新的更正，旧水位不得提交。", delivery: { status: "done" } });
			return partial;
		}]);
		await expect(host.rebuild!(request)).rejects.toThrow(/STALE|abort|cancel/i);
		expect(events.ofKind("chat_compacted")).toHaveLength(0);
		// When there is no new user input after a verified watermark, a Worker-only event
		// must not cause the latest accepted user requirement to disappear from exact anchors.
		const checked = events.lastSeq();
		events.append("capacity", { limit: 4 });
		expect(host.readSnapshot(checked).requiredSources.filter(row => row.ref.startsWith("chat:")).map(row => row.text)).toEqual(["新的更正，旧水位不得提交。"]);
		// A legacy task can carry a frozen quote, despite the chat message's latest status.
		// Even after a chat reset it must not be presented through that alternate route.
		events.append("chat_message", { n: 45, role: "user", text: "HIDDEN_TASK_COPY", delivery: { status: "processing" } });
		store.create({ title: "Legacy", cwd: paths.workspaceDir, mode: "readonly", scope: [], dependsOn: [], autoApprove: false,
			quotes: [{ messageId: "#45", kind: "user", text: "HIDDEN_TASK_COPY", at: 1 }] });
		const before = collectEvidence(events, store.list(), 0);
		const legacy = before.activeGoals.find(goal => goal.title === "Legacy")!;
		const quoteRef = legacy.quotes[0].ref!;
		events.append("chat_message", { n: 45, role: "user", text: "HIDDEN_TASK_COPY", delivery: { status: "failed", notStarted: true } });
		events.append("chat_reset", { conversationId: "different-logical-thread" });
		const restricted = host.readSnapshot(0, [quoteRef]);
		expect(restricted.incomplete).toBe(true);
		expect(JSON.stringify(restricted)).not.toContain("HIDDEN_TASK_COPY");
		expect(readRecord(events, store, { ref: quoteRef })).toEqual({ status: "missing" });
		expect(readRecord(events, store, { ref: legacy.ref })).toEqual({ status: "missing" });
		await expect(host.rebuild!({ ...request, snapshot: restricted })).rejects.toThrow("UNVERIFIED_EVIDENCE");
	}, 30000);

	it("covers an admitted attachment-only event without reading names or binary evidence", async () => {
		const { harness, paths, models } = await fixture();
		const events = new EventLog(paths.eventsFile);
		cleanups.push(() => events.close());
		const store = new TaskStore(events, paths.workspaceDir, () => {});
		const attachment = { id: "attachment-fixture", name: "PRIVATE_NAME.bin", mime: "application/octet-stream", size: 512 };
		events.append("chat_message", { n: 1, role: "user", text: "", delivery: { status: "done" }, attachments: [attachment] });
		events.append("chat_message", { n: 2, role: "user", text: "PRIVATE_WITHDRAWN", delivery: { status: "cancelled" }, attachments: [attachment] });
		const host = contextContinuity({ models, events, tasks: store, cwd: paths.mainCwd, agentDir: paths.agentDir, canRun: () => true });
		const snapshot = host.readSnapshot();
		const [anchor] = snapshot.requiredSources;
		expect(anchor).toMatchObject({ text: "", role: "user" });
		harness.setResponses([ctx => {
			const raw = getMessageText(ctx.messages.findLast(message => message.role === "user")!);
			expect(raw).not.toContain("PRIVATE_");
			const page = JSON.parse(raw) as ContextCoachInput;
			expect(page.evidence).toEqual([{ ...anchor, ref: expect.stringMatching(/^r\d+$/) }]);
			expect(page.userEvents).toEqual([
				expect.objectContaining({ id: "#1", status: "done", reviewId: page.evidence[0].ref, attachmentCount: 1 }),
				{ id: "#2", status: "cancelled", seq: 2, firstSeq: 2, reviewId: expect.stringMatching(/^r\d+$/) },
			]);
			return fauxAssistantMessage(JSON.stringify({ ...draft([...page.evidence], "attachment exists; binary unknown"), reviewed: page.requiredReview }));
		}]);
		await expect(host.rebuild!({ since: 0, snapshot, evidence: snapshot.evidence!, summaryBudget: 4096,
			indexBudget: 1024, signal: AbortSignal.timeout(30_000) })).resolves.toMatchObject({ coverage: { reviewed: 2 } });
	});

	it("restores every canonical ref after reviewing 90 live requirements with a small output cap", async () => {
		const { harness, paths, models } = await fixture();
		const events = new EventLog(paths.eventsFile);
		cleanups.push(() => events.close());
		const store = new TaskStore(events, paths.workspaceDir, () => {});
		const quotes = Array.from({ length: 90 }, (_, i) => {
			const text = "条款 " + i;
			events.append("chat_message", { n: i + 1, role: "user", text, delivery: { status: "done" } });
			return { kind: "user" as const, text, messageId: "#" + (i + 1), at: 1 };
		});
		store.create({ title: "核对条款", cwd: paths.workspaceDir, mode: "readonly", scope: [], dependsOn: [], autoApprove: false, quotes });
		const host = contextContinuity({ models, events, tasks: store, cwd: paths.mainCwd, agentDir: paths.agentDir, canRun: () => true });
		const snapshot = host.readSnapshot();
		harness.setResponses(Array.from({ length: 8 }, () => (ctx: TranscriptContext) => {
			const raw = getMessageText(ctx.messages.findLast(message => message.role === "user")!);
			const page = JSON.parse(raw) as ContextCoachInput;
			expect(page.requiredReview.every(id => /^r[0-9]+$/.test(id))).toBe(true);
			const response = JSON.stringify({ sections: { focus: [], requirements: [{ text: "逐条核查约束", refs: page.protectedRefs }],
				state: [], decisions: [], open: [], lookup: [] }, reviewed: page.requiredReview });
			expect(Buffer.byteLength(response) / 2).toBeLessThan(2048);
			return fauxAssistantMessage(response);
		}));
		const result = await host.rebuild!({ since: 0, snapshot, evidence: snapshot.evidence!, summaryBudget: 4096,
			indexBudget: 1024, signal: AbortSignal.timeout(30_000) });
		expect(snapshot.requiredSources).toHaveLength(91);
		expect(new Set(result?.sections.requirements[0].refs)).toEqual(new Set(snapshot.requiredSources.map(row => row.ref)));
		expect(result?.coverage?.batches[0].first).toMatch(/^task:/);
	});

	it("retains semantic headroom with 300 admitted user messages, one anchor, 128K input and 8192 output", async () => {
		const { harness, paths, models } = await fixture({ contextWindow: 128000, maxTokens: 8192 });
		const events = new EventLog(paths.eventsFile);
		cleanups.push(() => events.close());
		const store = new TaskStore(events, paths.workspaceDir, () => {});
		for (let n = 1; n <= 300; n++) events.append("chat_message", {
			n, role: "user", text: `Reconstruction datum ${n}: do not send, no effect is authorized.`, delivery: { status: "done" },
		});
		const host = contextContinuity({ models, events, tasks: store, cwd: paths.mainCwd, agentDir: paths.agentDir, canRun: () => true });
		const snapshot = host.readSnapshot();
		expect(snapshot.requiredSources).toHaveLength(1);
		const canon = snapshot.evidence!.map(row => row.ref);
		const oldFraming = Math.ceil(JSON.stringify(canon).length / 3) + 384;
		expect(8192 - oldFraming).toBeLessThan(256);
		const request = { since: 0, snapshot, evidence: snapshot.evidence!, summaryBudget: 8192, indexBudget: 1024, signal: AbortSignal.timeout(30_000) };
		let calls = 0;
		function answer(ctx: TranscriptContext, override?: (page: ContextCoachInput) => Partial<{ reviewed: readonly string[]; refs: readonly string[] }>) {
			calls++;
			const raw = getMessageText(ctx.messages.findLast(message => message.role === "user")!);
			const page = JSON.parse(raw) as ContextCoachInput;
			expect(page.evidence).toHaveLength(300);
			expect(page.summaryBudget).toBeGreaterThanOrEqual(6000);
			expect(page.requiredReview.every(id => /^r\d+$/.test(id))).toBe(true);
			expect(page.requiredReview).toEqual(page.evidence.map(row => row.ref));
			expect(new Set(page.requiredReview).size).toBe(300);
			expect(raw).not.toContain("chat:300:0:");
			const edited = override?.(page);
			return fauxAssistantMessage(JSON.stringify({ sections: { focus: [], requirements: [{ text: "Never send", refs: edited?.refs ?? page.protectedRefs }],
				state: [], decisions: [], open: [], lookup: [] }, reviewed: edited?.reviewed ?? page.requiredReview }));
		}
		harness.setResponses([ctx => answer(ctx)]);
		const result = await host.rebuild!(request);
		expect(calls).toBe(1);
		expect(result?.sections.requirements[0].refs).toEqual([canon.at(-1)]);
		expect(result?.coverage).toMatchObject({ reviewed: 300, batches: [{ units: 300, first: canon[0], last: canon.at(-1),
			digest: createHash("sha256").update(JSON.stringify(canon)).digest("hex") }] });
		harness.setResponses([ctx => answer(ctx, page => ({ reviewed: [...page.requiredReview.slice(0, -1), page.requiredReview[0]] }))]);
		await expect(host.rebuild!(request)).rejects.toThrow("INCOMPLETE_REVIEW");
		harness.setResponses([ctx => answer(ctx, page => ({ reviewed: [...page.requiredReview.slice(0, -1), canon.at(-1)!] }))]);
		await expect(host.rebuild!(request)).rejects.toThrow("INCOMPLETE_REVIEW");
		harness.setResponses([ctx => answer(ctx, () => ({ refs: [canon.at(-1)!] }))]);
		await expect(host.rebuild!(request)).rejects.toThrow("INVALID_SOURCE");
	});

	it("does not commit a stale in-flight manual candidate after the user has changed the scope", async () => {
		const { harness, open, manager, turn } = await fixture();
		const candidate = Promise.withResolvers<void>(), complete = Promise.withResolvers<void>();
		const instance = await open((events, _store, main) => ({
			readSnapshot() {
				const first = main().state().messages.find(line => line.role === "user");
				const ref = first ? main().search({ id: first.id }).messages[0]?.ref : undefined;
				return { revision: String(events.lastSeq()), through: events.lastSeq(), requiredSources: first && ref ? [{ ref, text: first.text, role: "user" }] : [] };
			},
			async rebuild() { return undefined; },
		}));
		cleanups.push(() => { complete.resolve(); });
		await instance.main.newConversation();
		const logicalId = instance.main.state().conversation!.id;
		const initialId = await turn(instance.main, "旧要求：改项目 A 的 README。", "旧要求已收到");
		const initialRef = instance.main.search({ id: initialId }).messages[0]!.ref!;
		harness.setResponses([
			async () => {
				candidate.resolve();
				await complete.promise;
				return fauxAssistantMessage(JSON.stringify(draft([{ ref: initialRef, text: "旧要求：改项目 A 的 README。", role: "user" }], "STALE")));
			},
			fauxAssistantMessage("保留更正，不触碰项目 A"),
		]);
		const compacting = instance.main.reset();
		await candidate.promise;
		const correction = "最新更正：不改项目 A，只检查项目 B。";
		await instance.main.send(correction);
		complete.resolve();
		await expect(compacting).resolves.toBe(false);
		await vi.waitFor(() => expect(instance.main.state().messages.find(line => line.text === correction)?.delivery?.status).toBe("done"));
		const persisted = manager(logicalId);
		expect(persisted.getBranch().filter(item => item.type === "compaction")).toHaveLength(0);
		expect(JSON.stringify(persisted.buildSessionContext().messages)).not.toContain("REPLAY_SUMMARY_STALE");
		expect(instance.events.ofKind("chat_compacted")).toHaveLength(0);
		expect(instance.main.state().conversation?.id).toBe(logicalId);
	}, 10000);
});
