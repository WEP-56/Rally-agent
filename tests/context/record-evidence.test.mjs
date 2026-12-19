import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../../src/main/supervisor/event-log.ts";
import { TaskStore } from "../../src/main/supervisor/task-store.ts";
import { createRecordReadTool, chatEvidence, collectEvidence, collectSupportingEvidence } from "../../src/main/supervisor/record-evidence.ts";
import { toolOutput } from "../../src/shared/tools.ts";

test("real record_read pages exact authorized source across EventLog segment rotation and restart", async () => {
	const home = mkdtempSync(join(tmpdir(), "rally-raw-records-"));
	const file = join(home, "events-0001.jsonl");
	const secretMarker = "this seeded event is withdrawn";
	try {
		const events = new EventLog(file, 4000);
		const tasks = new TaskStore(events, home, () => {});
		events.append("chat_message", {n: 1, role: "user", text:"发群", delivery:{status:"done"}});
		const task = tasks.create({ title: "周报", cwd: home, mode: "readonly", scope: [], dependsOn: [], autoApprove: false,
			quotes: [{messageId:"#1",kind:"user",text:"发群",at:1}] }).task;
		events.append("chat_reset", {conversationId: "11111111-1111-1111-1111-111111111111"});
		const checkpoint = events.all().at(-1).seq;
		const exact = '最新改口：不发群、只写草稿\n' + '😀中"\\'.repeat(6000) + "聊天尾码";
		events.append("chat_message", {n: 2, role: "user", text: exact, attachments: [{id:"stored-attachment",name:"报告.txt",mime:"text/plain",size:9}], delivery:{status:"done"}});
		events.append("chat_message", {n: 3, role: "user", text:secretMarker, delivery:{status:"queued"}});
		events.append("chat_message", {n: 3, role: "user", text:secretMarker, delivery:{status:"cancelled"}});
		tasks.steer(task.id, [{messageId:"#2",kind:"user",text:exact,at:2}], undefined, "等待下次指令");
		const run = tasks.startRun(task.id, "dispatch", "faux");
		const text = '🛠 工具头\n' + '中'.repeat(20000) + "\n中部罕见码\n" + 'x'.repeat(16000) + "\n工具尾码";
		const toolResult = {content: [{type:"text", text}]};
		const preview = toolOutput(toolResult);
		assert.ok(!preview.includes("中部罕见码"));
		tasks.recordTool(task.id, { id: "test-call", runId:run.id, name: "read", input: "", status: "ok",
			startedAt: 1, endedAt: 2, output: preview, evidence: tasks.captureToolEvidence(toolResult) });
		tasks.recordTool(task.id, { id: "legacy-call", runId:run.id, name: "bash", input: "", status: "ok",
			startedAt: 1, endedAt: 2, output: "old preview…（显示已截断）…old tail" });
		const observation = Promise.withResolvers();
		const readRun = tasks.operations.execute(task, run, "read-observation", "read", {}, () => observation.promise, () => false);
		await assert.rejects(tasks.operations.execute(task, run, "effect-unknown", "git", {args:["checkout","fixture"]},
			async () => { throw Error("simulated missing mutation receipt"); }, () => false), /simulated/);
		const frozen = collectEvidence(events, tasks.list(), checkpoint, task => tasks.operations.unresolved(task));
		assert.deepEqual(frozen.activeGoals[0].unknownOperations.map(x => x.id), ["effect-unknown"]);
		observation.resolve(); await readRun;
		assert.deepEqual(frozen.userEvents.map(({id,status}) => [id,status]), [["#2","done"],["#3","cancelled"]]);
		assert.equal(frozen.userEvents[1].ref, undefined);
		assert.equal(frozen.activeGoals[0].quotes[0].text, "发群");
		assert.equal(frozen.activeGoals[0].inputs[0].quotes[0].text, exact);
		assert.equal(collectSupportingEvidence(events, tasks, checkpoint, frozen.asOfSeq).records.some(x => x.kind === "tool"), true);
		events.append("chat_message", {n:4,role:"user",text:"撤销导出，也不提交给任何人",delivery:{status:"done"}});
		const advancedCheckpoint = events.all().at(-1).seq;
		events.append("chat_message", {n:5,role:"user",text:"补充一条其它事项",delivery:{status:"done"}});
		const repeated = collectEvidence(events,tasks.list(),advancedCheckpoint);
		assert.deepEqual(repeated.userEvents.map(line => line.id),["#5"]);
		assert.ok(repeated.activeRevisions.userEvents.some(line => line.id === "#4" && line.text.includes("不提交")));
		assert.ok(!repeated.activeRevisions.userEvents.some(line => line.id === "#1"));
		events.close();

		const resumed = new EventLog(file, 4000), store = new TaskStore(resumed, home, () => {});
		const tool = createRecordReadTool(resumed, store);
		const read = async input => {
			const { content, details } = await tool.execute("checked", input);
			assert.ok(Buffer.byteLength(content[0].text) <= 8192);
			return details;
		};
		assert.equal((await read({ref:frozen.activeGoals[0].quotes[0].ref})).text, "发群");
		const getAll = async input => {
			const first = await read(input);
			let fragment = first, accumulated = first.text;
			while (fragment.nextCursor) {
				fragment = await read({ref:first.ref,cursor:fragment.nextCursor});
				accumulated += fragment.text;
			}
			return {payload:accumulated, first};
		};
		const {payload: fromChat, first: chatPage} = await getAll({ref:chatEvidence(resumed,"#2",true).ref});
		assert.equal(fromChat, exact);
		assert.equal(chatPage.source.attachments[0].name,"报告.txt");
		assert.equal((await getAll({ref:frozen.activeGoals[0].inputs[0].quotes[0].ref})).payload,exact);
		const {payload: fromTool, first: toolPage} = await getAll({taskId:task.id,toolCallId:"test-call"});
		assert.equal(fromTool,text);
		assert.equal((await read({taskId:task.id,toolCallId:"legacy-call"})).status,"partial");
		await assert.rejects(read({ref:toolPage.ref,cursor:chatPage.nextCursor}), /cursor/);
		assert.equal((await read({taskId:"another-task",toolCallId:"test-call"})).status,"missing");
		assert.equal((await read({ref:toolPage.ref.slice(0,-1) + (toolPage.ref.endsWith("f") ? "c" : "f")})).status,"changed");
		assert.equal(readdirSync(home).filter(name => name.endsWith(".jsonl")).length > 1,true);
		const archiveDirectory = join(home, "tool-records");
		writeFileSync(join(archiveDirectory, readdirSync(archiveDirectory)[0]), "tampered");
		assert.equal((await read({ref:toolPage.ref})).status,"changed");
		store.cancelRunning(task.id, "system");
		store.archive(task.id, true);
		store.beginDelete(task.id);
		store.finishDelete(task.id);
		assert.equal((await read({ref:frozen.activeGoals[0].quotes[0].ref})).status, "missing");
		assert.equal((await read({ref:toolPage.ref})).status, "missing");
	} finally { rmSync(home,{recursive:true,force:true}); }
});

test("archived exact readback preserves active revisions, visibility changes and original ordering without full log reads", () => {
	const home = mkdtempSync(join(tmpdir(), "rally-archive-evidence-"));
	const file = join(home, "events-0001.jsonl");
	try {
		const events = new EventLog(file, 1800);
		const store = new TaskStore(events, home, () => {});
		events.append("chat_message", { n: 1, role: "user", text: "早期约束：只做草稿", delivery: {status: "done"} });
		const source = chatEvidence(events, "#1", false).ref;
		const task = store.create({ title: "Long-lived task", cwd: home, mode: "readonly", scope: [], dependsOn: [], autoApprove: false,
			quotes: [{kind: "user", messageId: "#1", text: "早期约束：只做草稿", at: 2}] }).task;
		events.append("chat_message", { n: 2, role: "user", text: "不可重放旧副作用", delivery: {status: "done"} });
		const watermark = events.lastSeq();
		events.append("chat_message", { n: 3, role: "user", text: "将撤回的旧文", delivery: {status: "done"} });
		const withdrawn = chatEvidence(events, "#3", false).ref;
		events.append("chat_message", { n: 4, role: "user", text: "修改：不发送任何内容", delivery: {status: "done"} });
		for (let i = 0; i < 15; i++) events.append("capacity", { unrelated: "x".repeat(1200) });
		events.append("chat_message", { n: 3, role: "user", text: "将撤回的旧文", delivery: {status: "cancelled"} });
		events.append("chat_message", { n: 2, role: "user", text: "不可重放旧副作用", delivery: {status: "done"} });
		events.close();
		const reopened = new EventLog(file, 1800);
		const tasks = new TaskStore(reopened, home, () => {});
		reopened.all = () => { throw new Error("readback must not materialize archived history"); };
		const result = collectEvidence(reopened, tasks.list(), watermark, task => tasks.operations.unresolved(task));
		assert.equal(result.activeGoals[0].id, task.id);
		assert.deepEqual(result.activeRevisions.userEvents.map(record => record.id), ["#1"]);
		assert.deepEqual(result.userEvents.map(record => [record.id, record.text]),
			[["#2", "不可重放旧副作用"], ["#3", ""], ["#4", "修改：不发送任何内容"]]);
		assert.equal(result.latestAdmitted?.id, "#4");
		const tool = createRecordReadTool(reopened, tasks);
		return Promise.all([
			tool.execute("source", {ref: source}).then(({details}) => assert.equal(details.text, "早期约束：只做草稿")),
			tool.execute("withdrawn", {ref: withdrawn}).then(({details}) => assert.equal(details.status, "missing")),
		]).finally(() => {
			reopened.close();
			rmSync(home, { recursive: true, force: true });
		});
	} catch (error) {
		rmSync(home, { recursive: true, force: true });
		throw error;
	}
});

test("Coach gathers final user states and first positions without a lookup per message", () => {
	const home = mkdtempSync(join(tmpdir(), "rally-coach-range-"));
	const events = new EventLog(join(home, "events-0001.jsonl"), 8 * 1024);
	try {
		const write = (n, status, text = "ordinary") => events.append("chat_message", { n, role: "user", text, delivery: {status} }).seq;
		write(99, "done", "previous conversation");
		const reset = events.append("chat_reset", {}).seq;
		const first = new Map();
		for (let id = 1; id <= 300; id++) first.set(id, write(id, "queued"));
		const checkpoint = events.lastSeq();
		// All these old IDs receive late, reverse-order statuses. Neither update
		// order nor the pre-reset reuse of #99 may determine original ordering.
		for (let id = 300; id >= 1; id--) write(id, id === 299 ? "cancelled" : "done", "updated:" + id);
		write(435, "queued", "do not disclose");
		const scan = events.scan.bind(events);
		events.scan = function(options) {
			assert.doesNotMatch(options?.key ?? "", /^chat:\d+$/, "one exact chat query per ID regresses to repeated scans");
			return scan(options);
		};
		for (const since of [reset, checkpoint]) {
			const cohort = collectEvidence(events, [], since);
			assert.deepEqual(cohort.userEvents.slice(0, 300).map(row => row.firstSeq), [...first.values()]);
			assert.equal(cohort.latestAdmitted.id, "#300");
			assert.equal(cohort.latestAdmitted.text, "updated:300");
			assert.equal(cohort.userEvents[298].ref, undefined);
			assert.equal(cohort.userEvents[298].text, "");
			assert.equal(cohort.userEvents.at(-1).text, "");
		}
		// A known fresh admitted ID short-circuits older media; an old touched
		// ID still gets its true first position without reading unrelated bodies.
		const delta = events.lastSeq();
		write(1, "done");
		write(438, "done");
		const sourceReads = [];
		events.scan = function*(options) {
			for (const event of scan(options)) {
				if (event.kind === "chat_message") sourceReads.push(event.seq);
				yield event;
			}
		};
		const cohort = collectEvidence(events, [], delta);
		assert.equal(cohort.latestAdmitted.id, "#438");
		assert.deepEqual(cohort.userEvents.map(row => row.firstSeq), [first.get(1), delta + 2]);
		assert.deepEqual(sourceReads.filter(seq => seq <= delta), [first.get(1)]);
		// Legacy IDs were not guaranteed to be allocated in first-appearance
		// order. A smaller newly admitted ID wins, despite a late high-ID update.
		const late = events.lastSeq();
		const legacy = write(436, "done", "newest original intent");
		write(438, "done", "late ack of older intent");
		write(500, "cancelled", "ineligible high ID");
		const crossing = collectEvidence(events, [], late);
		assert.deepEqual(crossing.userEvents.map(row => row.id), ["#438", "#436", "#500"]);
		assert.equal(crossing.latestAdmitted.id, "#436");
		assert.equal(crossing.latestAdmitted.firstSeq, legacy);
		assert.equal(collectEvidence(events, [], events.lastSeq()).latestAdmitted.id, "#436");
	} finally { events.close(); rmSync(home, {recursive:true, force:true}); }
});
