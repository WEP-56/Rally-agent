import { test } from "node:test";
import assert from "node:assert/strict";
import { CloudMirror, taskEventSummary } from "../../src/shared/cloud-state.ts";
import { taskBoardSummary } from "../../src/shared/task.ts";
import { IpcChannel as C, IpcEvent as E } from "../../src/shared/ipc.ts";

const chat = { messages: [], header: { activity: null, showCompact: false, showNewConversation: false }, conversation: { id: "first", at: 1 }, busy: false, model: null, thinkingLevel: null, thinkingLevels: [], notice: null };
const board = { tasks: [], active: 0, limit: 2, autoApprove: false };
const snapshot = {
  epoch: "runtime-1", seq: 10,
  events: [
    { channel: E.chat, data: { type: "snapshot", state: chat } },
    { channel: E.task, data: { type: "snapshot", board } },
    { channel: E.identity, data: { name: "Cached agent", personality: "Calm", workstyle: "Plan", avatar: null } },
    { channel: E.workspace, data: { defaultWorkspace: "/workspace" } },
    { channel: E.services, data: { services: [] } },
  ],
};
const create = () => { const mirror = new CloudMirror("http://server:4711", "instance-a"); mirror.apply(snapshot); return mirror; };

test("cache resumes the exact cursor with applied messages; never crosses server or instance boundaries", () => {
  const mirror = create();
  const line = { id: "#1", role: "assistant", text: "first", streaming: true, at: 1 };
  mirror.apply({ epoch: snapshot.epoch, seq: 11, events: [{ channel: E.chat, data: { type: "message", message: line } }] });
  mirror.apply({ epoch: snapshot.epoch, seq: 12, events: [{ channel: E.chat, data: { type: "message", message: { ...line, text: "completed", streaming: false } } }] });
  const restored = new CloudMirror("http://server:4711", "instance-a");
  assert.equal(restored.restore(mirror.encode()), true);
  assert.equal(restored.seq, 12);
  assert.equal(restored.epoch, snapshot.epoch);
  assert.equal(restored.read(C.chatState).messages.length, 1);
  assert.equal(restored.read(C.chatState).messages[0].text, "completed");
  assert.equal(new CloudMirror("http://other:4711", "instance-a").restore(mirror.encode()), false);
  assert.equal(new CloudMirror("http://server:4711", "instance-b").restore(mirror.encode()), false);
});

test("conversation reset, removed tasks and changed identity replace stale cached values", () => {
  const mirror = create();
  mirror.remember(C.tasksState, { ...board, tasks: [{ id: "T-1" }] });
  mirror.apply({ epoch: "runtime-2", seq: 1, events: [
    { channel: E.chat, data: { type: "snapshot", state: { ...chat, conversation: { id: "new", at: 2 } } } },
    { channel: E.task, data: { type: "deleted", taskId: "T-1", board } },
    { channel: E.identity, data: { name: "New name", personality: "Calm", workstyle: "Plan", avatar: null } },
  ] });
  assert.equal(mirror.read(C.chatState).conversation.id, "new");
  assert.deepEqual(mirror.read(C.tasksState).tasks, []);
  assert.equal(mirror.read(C.identityInitialize).name, "New name");
  assert.equal(mirror.epoch, "runtime-2");
});

test("oversized and incomplete caches cannot claim an incremental cursor", () => {
  const mirror = create();
  mirror.remember(C.chatState, { ...chat, messages: [{ id: "#1", text: "x".repeat(5 * 1024 * 1024) }] });
  const encoded = mirror.encode();
  assert.ok(encoded.length < 4 * 1024 * 1024);
  const restored = new CloudMirror("http://server:4711", "instance-a");
  assert.equal(restored.restore(encoded), true);
  assert.equal(restored.epoch, "");
  assert.equal(restored.complete, false);
  assert.equal(restored.read(C.identityState).name, "Cached agent");
  const corrupt = new CloudMirror("http://server:4711", "instance-a");
  assert.equal(corrupt.restore("{bad json"), false);
  corrupt.apply({ epoch: "runtime", seq: 10, events: [] });
  assert.equal(corrupt.epoch, "");
});

test("cache excludes credential inputs and raw provider keys", () => {
  const mirror = create();
  mirror.remember(C.modelsSave, [{ apiKey: "secret" }]);
  mirror.remember(C.modelsState, { providers: [{ apiKey: "secret" }] });
  mirror.remember(C.mcpState, { json: '{"env":{"KEY":"secret"}}' });
  assert.ok(!mirror.encode().includes("secret"));
  mirror.remember(C.modelsState, { providers: [{ apiKey: "已保存:reference" }] });
  assert.ok(mirror.encode().includes("已保存:reference"));
});

test("an oversized task domain no longer evicts a usable chat preview", () => {
  const mirror = create();
  mirror.remember(C.tasksState, { ...board, tasks: [{ id: "T-1", assistantMessages: [{ text: "x".repeat(5 * 1024 * 1024) }] }] });
  const restored = new CloudMirror("http://server:4711", "instance-a");
  assert.equal(restored.restore(mirror.encode()), true);
  assert.equal(restored.preview, true);
  assert.equal(restored.complete, false);
  assert.equal(restored.epoch, "");
  assert.equal(restored.seq, 0);
  assert.deepEqual(restored.read(C.chatState), chat);
  assert.equal(restored.read(C.tasksState), undefined);
});

test("previous-version caches still paint chat but request a fresh summary snapshot", () => {
  const record = JSON.parse(create().encode());
  record.version = 1;
  const restored = new CloudMirror("http://server:4711", "instance-a");
  assert.equal(restored.restore(JSON.stringify(record)), true);
  assert.equal(restored.preview, true);
  assert.equal(restored.epoch, "");
  assert.equal(restored.seq, 0);
  assert.deepEqual(restored.read(C.chatState), chat);
});

test("summary snapshots and updates preserve chat decisions without retaining task transcripts", () => {
  const task = {
    id: "T-1", title: "Task", updatedAt: 1,
    approval: { state: "pending" }, quotes: [{ messageId: "#1", text: "user request" }],
    gates: [{ id: "G-1", summary: "confirm before writing" }],
    attention: { id: "Q-1", question: "Which file?", escalatedAt: 1 },
    assistantMessages: [{ text: "x".repeat(5 * 1024 * 1024) }],
    toolCalls: [{ output: "full tool result" }], changedFiles: ["/file"],
    jobs: [{ output: "job result" }], services: [{ id: "service" }], inputs: [{ body: "task input" }],
  };
  const full = { ...board, tasks: [task], questions: [{ taskId: task.id, question: task.attention }] };
  const summary = taskBoardSummary(full);
  assert.ok(JSON.stringify(summary).length < 1500);
  assert.equal(summary.tasks[0].detailsDeferred, true);
  for (const field of ["approval", "quotes", "gates", "attention"]) assert.deepEqual(summary.tasks[0][field], task[field]);
  assert.deepEqual(summary.questions, full.questions);
  assert.equal(full.tasks[0].assistantMessages[0].text.length, 5 * 1024 * 1024);
  const mirror = create();
  mirror.apply({ epoch: "runtime-1", seq: 11, events: [{ channel: E.task, data: taskEventSummary({ type: "snapshot", board: full }) }] });
  const restored = new CloudMirror("http://server:4711", "instance-a");
  assert.equal(restored.restore(mirror.encode()), true);
  assert.equal(restored.complete, true);
  assert.equal(restored.seq, 11);
  restored.apply({ epoch: "runtime-1", seq: 12, events: [{ channel: E.task, data: taskEventSummary({ type: "task", task: { ...task, title: "Updated" } }) }] });
  assert.equal(restored.read(C.tasksState).tasks[0].title, "Updated");
  assert.equal(restored.read(C.tasksState).tasks[0].assistantMessages, undefined);
  restored.apply({ epoch: "runtime-1", seq: 13, events: [{ channel: E.task, data: taskEventSummary({ type: "deleted", taskId: task.id, board }) }] });
  assert.deepEqual(restored.read(C.tasksState).tasks, []);
});
