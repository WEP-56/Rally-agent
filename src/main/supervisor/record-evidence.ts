import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "@rally/coding-agent";
import type { ChatDelivery } from "../../shared/ipc.ts";
import type { Task } from "../../shared/task.ts";
import { toolResultText, type ToolCall } from "../../shared/tools.ts";
import type { EventLog, LoggedEvent } from "./event-log.ts";
import { clipText, saveDetails } from "./payload-budget.ts";
import type { WorkerOperation } from "./worker-operations.ts";
import type { TaskStore } from "./task-store.ts";

const PAGE_BYTES = 8 * 1024;
const SOURCE_BYTES = 1024 * 1024;
const REF = /^(chat|tool|task):([1-9]\d*):(\d+):([a-f0-9]{64})$/;
type Kind = "chat" | "tool" | "task";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const pointer = (kind: Kind, seq: number, index: number, source: object) =>
	`${kind}:${seq}:${index}:${hash(JSON.stringify(source))}`;
function directory(events: EventLog) {
	return join(dirname(events.activeFile()), "tool-records");
}

function chat(event: LoggedEvent) {
	const { n, role, text, attachments, delivery, relayId } = event.data;
	if (
		event.kind !== "chat_message" ||
		relayId ||
		!Number.isSafeInteger(n) ||
		(role !== "user" && role !== "assistant") ||
		typeof text !== "string"
	)
		return;
	return {
		id: `#${n}`,
		role,
		text,
		attachments: Array.isArray(attachments)
			? attachments.map((item) => ({ id: item.id, name: item.name, mime: item.mime, size: item.size }))
			: [],
		status: (delivery as ChatDelivery | undefined)?.status,
		at: event.at,
	};
}
function modelVisible(status: ChatDelivery["status"] | undefined) {
	return status === undefined || status === "done" || status === "processing" || status === "interrupted";
}
function taskSource(task: Task) {
	return {
		id: task.id,
		title: task.title,
		mode: task.mode,
		scope: task.scope,
		quotes: task.quotes,
		note: task.note,
		inputs: task.inputs.filter(
			(input) => input.kind === "steer" || input.kind === "answer" || input.kind === "resume",
		),
		reports: task.runs.flatMap((run) => (run.lastReport ? [{ runId: run.id, report: run.lastReport }] : [])),
		ended: task.ended,
		updatedAt: task.updatedAt,
	};
}
function taskRecords(source: ReturnType<typeof taskSource>) {
	return [source, ...source.quotes, ...source.inputs.flatMap((input) => [input, ...(input.quotes ?? [])])];
}

function taskEvidenceRefs(frozen: { event: LoggedEvent; source: ReturnType<typeof taskSource> } | undefined) {
	if (!frozen) return (_item: object) => undefined;
	const lookup = new Map(
		taskRecords(frozen.source)
			.slice(1)
			.map((entry, i) => [JSON.stringify(entry), pointer("task", frozen.event.seq, i + 1, entry)]),
	);
	return (item: object) => lookup.get(JSON.stringify(item));
}

function originalTask(event: LoggedEvent): Task | undefined {
	return event.kind.startsWith("task_") &&
		event.data.task &&
		typeof event.data.task === "object" &&
		"quotes" in event.data.task
		? (event.data.task as Task)
		: undefined;
}
function toolSource(call: ToolCall, taskId?: string) {
	// Never use tool arguments as proof of an action or of user authorization.
	return {
		id: call.id,
		taskId,
		runId: call.runId,
		name: call.name,
		status: call.status,
		output: call.output,
		evidence: call.evidence,
		attachments: call.attachments,
	};
}

/** The stored output is exactly the already-sanitized, model-facing text, not upstream stdout/audio/images. */
export function captureToolEvidence(events: EventLog, result: unknown): ToolCall["evidence"] {
	const text = toolResultText(result);
	if (!text) return { coverage: "unavailable" };
	if (Buffer.byteLength(text) > SOURCE_BYTES) return { coverage: "partial" };
	const details = (result as { details?: { truncated?: boolean; truncation?: { truncated?: boolean } } } | undefined)
		?.details;
	const previewOnly =
		details?.truncated === true ||
		details?.truncation?.truncated === true ||
		/…（显示已截断）…|truncated output|omitted to fit|Incomplete preview|exceeds the tool budget/i.test(text);
	if (text.length <= 8000) return { coverage: previewOnly ? "partial" : "retained" };
	try {
		const { sha256 } = saveDetails(directory(events), text, "txt");
		return { coverage: previewOnly ? "partial" : "retained", sha256 };
	} catch {
		return { coverage: "partial" };
	}
}

export function chatEvidence(events: EventLog, messageId: string, tools: boolean) {
	const event = events.all().findLast((event) => event.kind === "chat_message" && `#${event.data.n}` === messageId);
	const source = event && chat(event);
	if (!event || !source || !modelVisible(source.status)) return {};
	const calls = tools && Array.isArray(event.data.toolCalls) ? (event.data.toolCalls as ToolCall[]).slice(-20) : [];
	return {
		ref: pointer("chat", event.seq, 0, source),
		...(calls.length
			? {
					tools: calls.map((call, index) => ({
						id: call.id,
						name: call.name,
						ref: pointer(
							"tool",
							event.seq,
							(event.data.toolCalls as ToolCall[]).length - calls.length + index,
							toolSource(call),
						),
					})),
				}
			: {}),
	};
}

type EvidenceUserEvent = {
	seq: number;
	firstSeq: number;
	id: string;
	status: ChatDelivery["status"] | undefined;
	attachmentCount?: number;
	text: string;
	ref?: string;
};

export interface EvidenceCohort {
	asOfSeq: number;
	afterSeq: number;
	userEvents: EvidenceUserEvent[];
	latestAdmitted?: EvidenceUserEvent;
	activeRevisions: { fromSeq: number | null; userEvents: EvidenceUserEvent[]; coverage: string };
	activeGoals: {
		id: string;
		title: string;
		ref?: string;
		quotes: (Task["quotes"][number] & { ref?: string })[];
		inputs: (Omit<Task["inputs"][number], "quotes"> & {
			ref?: string;
			quotes?: (Task["quotes"][number] & { ref?: string })[];
		})[];
		runId?: string;
		pendingGateIds: string[];
		unknownOperations: { id: string; tool: string; runId: string }[];
	}[];
	gaps: string[];
}

/** Synchronous watermarked snapshot. Never uses the prior summary, wall-clock lookback or search terms. */
export function collectEvidence(
	events: EventLog,
	tasks: readonly Task[],
	afterSeq: number,
	unresolved?: (task: Task) => readonly WorkerOperation[],
): EvidenceCohort {
	const all = events.all();
	const asOfSeq = all.at(-1)?.seq ?? 0;
	const reset = all.findLast((event) => event.kind === "chat_reset")?.seq ?? 0;
	if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > asOfSeq) throw Error("Invalid evidence watermark");
	const floor = Math.max(afterSeq, reset);
	const gaps = events.warnings.length ? ["Event log reports damaged or missing source records."] : [];
	const latestUser = new Map<
		string,
		{ firstSeq: number; event: LoggedEvent; source: NonNullable<ReturnType<typeof chat>> }
	>();
	const hiddenChatIds = new Set<string>();
	const taskEvents = new Map<string, { event: LoggedEvent; task: Task; firstSeq: number }>();
	const ops = new Map<string, Map<string, WorkerOperation>>();
	for (const event of all) {
		const source = chat(event);
		if (source?.role === "user") {
			if (modelVisible(source.status)) hiddenChatIds.delete(source.id);
			else hiddenChatIds.add(source.id);
		}
		if (event.seq > reset) {
			if (source?.role === "user") {
				const firstSeq = latestUser.get(source.id)?.firstSeq ?? event.seq;
				latestUser.set(source.id, { firstSeq, event, source });
			}
		}
		const task = originalTask(event);
		if (task) taskEvents.set(task.id, { event, task, firstSeq: taskEvents.get(task.id)?.firstSeq ?? event.seq });
		if (
			!unresolved &&
			event.kind === "worker_operation" &&
			typeof event.data.taskId === "string" &&
			event.data.op &&
			typeof event.data.op === "object"
		) {
			const op = event.data.op as WorkerOperation;
			const byTask = ops.get(event.data.taskId) ?? new Map();
			byTask.set(`${op.runId}:${op.id}`, op);
			ops.set(event.data.taskId, byTask);
		}
	}
	const allUserEvents = Array.from(latestUser.values())
		.sort((a, b) => a.firstSeq - b.firstSeq)
		.map(({ event, source, firstSeq }) => ({
			seq: event.seq,
			firstSeq,
			id: source.id,
			status: source.status,
			text: modelVisible(source.status) ? source.text : "",
			...(modelVisible(source.status) ? {
				ref: pointer("chat", event.seq, 0, source),
				...(source.attachments.length ? { attachmentCount: source.attachments.length } : {}),
			} : {}),
		}));
	const userEvents = allUserEvents.filter((event) => event.seq > floor);
	let activeFromSeq: number | null = null;
	const activeGoals = tasks.flatMap((task) => {
		const unknownOperations = (
			unresolved?.(task) ?? Array.from(ops.get(task.id)?.values() ?? []).filter((op) => op.state === "unknown")
		)
			.filter((op) => op.signature)
			.map(({ id, tool, runId }) => ({ id, tool, runId }));
		if ((task.ended || task.archivedAt) && !unknownOperations.length) return [];
		const version = taskEvents.get(task.id);
		const frozen = version && { event: version.event, source: taskSource(version.task) };
		const current = taskSource(task);
		const linkedSeqs = [...current.quotes, ...current.inputs.flatMap((input) => input.quotes ?? [])].flatMap(
			(quote) => {
				const candidate = latestUser.get(quote.messageId);
				return candidate && candidate.source.text === quote.text ? [candidate.firstSeq] : [];
			},
		);
		const goalStart = Math.max(
			reset + 1,
			linkedSeqs.reduce((earliest, seq) => Math.min(earliest, seq), version?.firstSeq ?? reset + 1),
		);
		activeFromSeq = activeFromSeq === null ? goalStart : Math.min(activeFromSeq, goalStart);
		const ref = frozen ? pointer("task", frozen.event.seq, 0, frozen.source) : undefined;
		if (!ref) gaps.push(`No durable task source: ${task.id}`);
		const evidenceRef = taskEvidenceRefs(frozen);
		// Legacy task records may contain a frozen copy of a now-hidden inbox message.
		const visibleQuote = (quote: Task["quotes"][number]) => !hiddenChatIds.has(quote.messageId);
		const visibleInputs = current.inputs.filter(input => input.quotes?.every(visibleQuote) !== false);
		const visibleQuotes = current.quotes.filter(visibleQuote);
		if (visibleQuotes.length !== current.quotes.length || visibleInputs.length !== current.inputs.length)
			gaps.push(`A task requirement is no longer visible: ${task.id}`);
		const quotes = visibleQuotes.map((quote) => ({
			...structuredClone(quote),
			ref: evidenceRef(quote),
		}));
		const inputs = visibleInputs.map((input) => ({
			...structuredClone(input),
			ref: evidenceRef(input),
			quotes: input.quotes?.map((quote) => ({ ...structuredClone(quote), ref: evidenceRef(quote) })),
		}));
		if (
			quotes.some((quote) => !quote.ref) ||
			inputs.some((input) => !input.ref || input.quotes?.some((quote) => !quote.ref))
		)
			gaps.push(`A requirement revision has no exact durable source: ${task.id}`);
		return [
			{
				id: task.id,
				title: task.title,
				ref,
				quotes,
				inputs,
				runId: task.runs.at(-1)?.id,
				pendingGateIds: (task.gates ?? []).filter((gate) => !gate.decision).map((gate) => gate.id),
				unknownOperations,
			},
		];
	});
	const firstActive = activeFromSeq;
	const activeRevisions = {
		fromSeq: firstActive,
		userEvents:
			firstActive === null
				? []
				: allUserEvents.filter((event) => event.firstSeq >= firstActive && event.seq <= floor),
		coverage:
			"Additional current-conversation user records from the earliest active goal's linked quote or durable task creation; not automatically linked to that goal. Earlier unlinked amendments before a chat reset are not covered.",
	};
	return { asOfSeq, afterSeq: floor, userEvents, latestAdmitted: allUserEvents.findLast(event => !!event.ref), activeRevisions, activeGoals, gaps };
}

/** A small supplementary sample, never a replacement for the complete user cohort above. */
export function collectSupportingEvidence(events: EventLog, store: TaskStore, afterSeq: number, asOfSeq: number) {
	const records: { seq: number; kind: "assistant" | "tool"; ref: string; text: string; preview: boolean }[] = [];
	const seen = new Set<string>();
	let omitted = 0;
	const all = events.all();
	for (let i = all.length - 1; i >= 0; i--) {
		const event = all[i];
		if (event.seq > asOfSeq) continue;
		if (event.seq <= afterSeq) break;
		const source = chat(event);
		if (source?.role === "assistant" && source.text && !seen.has(source.id)) {
			seen.add(source.id);
			if (records.length < 24)
				records.push({
					seq: event.seq,
					kind: "assistant",
					ref: pointer("chat", event.seq, 0, source),
					text: clipText(source.text, 640),
					preview: source.text.length > 640,
				});
			else omitted++;
		}
		const taskId =
			event.kind === "tool_activity" && typeof event.data.taskId === "string" ? event.data.taskId : undefined;
		const calls = taskId
			? store.get(taskId)
				? [event.data.call as ToolCall]
				: []
			: source?.role === "assistant" && Array.isArray(event.data.toolCalls)
				? (event.data.toolCalls as ToolCall[])
				: [];
		for (const [index, call] of calls.entries()) {
			if (!call || call.name === "record_read" || !call.output || seen.has(call.id)) continue;
			seen.add(call.id);
			if (records.length < 24)
				records.push({
					seq: event.seq,
					kind: "tool",
					ref: pointer("tool", event.seq, index, toolSource(call, taskId)),
					text: clipText(call.output, 480),
					preview: call.output.length > 480 || call.evidence?.coverage !== "retained",
				});
			else omitted++;
		}
	}
	return {
		records: records.reverse(),
		omitted,
		coverage:
			"Consumes up to 24 recent assistant/tool records since the checkpoint. Not complete historical coverage; use record_read for full retained text.",
	};
}

const Params = Type.Object(
	{
		ref: Type.Optional(Type.String({ maxLength: 128 })),
		cursor: Type.Optional(Type.String({ maxLength: 40 })),
		taskId: Type.Optional(Type.String({ maxLength: 100 })),
		toolCallId: Type.Optional(Type.String({ maxLength: 512 })),
	},
	{ additionalProperties: false },
);

export function readRecord(events: EventLog, store: TaskStore, input: Static<typeof Params>) {
	let ref = input.ref;
	if (!ref && input.taskId && input.toolCallId && !input.cursor) {
		if (!store.get(input.taskId)) return { status: "missing" as const };
		const event = events
			.all()
			.findLast(
				(event) =>
					event.kind === "tool_activity" &&
					event.data.taskId === input.taskId &&
					(event.data.call as ToolCall | undefined)?.id === input.toolCallId,
			);
		if (event) ref = pointer("tool", event.seq, 0, toolSource(event.data.call as ToolCall, input.taskId));
		else return { status: "missing" as const };
	} else if (!ref || input.taskId || input.toolCallId) throw Error("Use {ref,cursor?} or {taskId,toolCallId} only");
	const match = REF.exec(ref);
	if (!match) throw Error("Invalid record reference");
	const kind = match[1] as Kind;
	const seq = Number(match[2]),
		index = Number(match[3]);
	// The event array isn't a seq-indexed array after recovery of a damaged segment.
	const event = events.all().find((event) => event.seq === seq);
	if (!event) return { status: "missing" as const };
	let source: object;
	let text: string;
	let status: "ok" | "partial" = "ok";
	if (kind === "chat") {
		const original = chat(event);
		const latest =
			original &&
			events.all().findLast((event) => event.kind === "chat_message" && `#${event.data.n}` === original.id);
		if (!original || index !== 0 || !modelVisible(original.status) || (latest && !modelVisible(chat(latest)?.status)))
			return { status: "missing" as const };
		source = original;
		text = original.text;
	} else if (kind === "task") {
		const original = originalTask(event);
		const selected = original && store.get(original.id) ? taskRecords(taskSource(original))[index] : undefined;
		if (!selected) return { status: "missing" as const };
		const quotes = "messageId" in selected ? [selected] : [
			...(selected.quotes ?? []),
			...("inputs" in selected ? selected.inputs.flatMap(input => input.quotes ?? []) : []),
		];
		const pendingIds = new Set(quotes.map(quote => quote.messageId));
		if (pendingIds.size) {
			const all = events.all();
			for (let i = all.length - 1; i >= 0 && pendingIds.size; i--) {
				const row = all[i];
				if (row.kind !== "chat_message" || row.data.role !== "user" || !pendingIds.delete(`#${row.data.n}`)) continue;
				if (!modelVisible(chat(row)?.status)) return { status: "missing" as const };
			}
		}
		source = selected;
		text = "messageId" in selected ? selected.text : JSON.stringify(source);
	} else {
		const taskId =
			event.kind === "tool_activity" && typeof event.data.taskId === "string" ? event.data.taskId : undefined;
		if (taskId && !store.get(taskId)) return { status: "missing" as const };
		const call =
			taskId && index === 0
				? (event.data.call as ToolCall | undefined)
				: event.kind === "chat_message" && chat(event) && Array.isArray(event.data.toolCalls)
					? (event.data.toolCalls as ToolCall[])[index]
					: undefined;
		if (!call) return { status: "missing" as const };
		source = toolSource(call, taskId);
		text = call.output ?? "";
		if (call.evidence?.sha256) {
			try {
				if (!/^[a-f0-9]{64}$/.test(call.evidence.sha256)) throw Error("Invalid content digest");
				const path = join(directory(events), `${call.evidence.sha256}.txt`);
				const info = lstatSync(path);
				if (!info.isFile() || info.size > SOURCE_BYTES) return { status: "changed" as const };
				text = readFileSync(path, "utf8");
				if (hash(text) !== call.evidence.sha256) return { status: "changed" as const };
			} catch (error) {
				return {
					status: (error as NodeJS.ErrnoException).code === "ENOENT" ? ("missing" as const) : ("changed" as const),
				};
			}
		}
		status = call.evidence?.coverage === "retained" ? "ok" : "partial";
	}
	if (pointer(kind, seq, index, source) !== ref) return { status: "changed" as const };
	const metadata =
		kind === "chat"
			? { ...source, text: undefined }
			: kind === "tool"
				? { ...source, output: undefined, evidence: undefined, attachments: undefined }
				: undefined;
	const tag = match[4].slice(0, 16);
	const next = input.cursor === undefined ? undefined : /^([1-9]\d{0,14}):([a-f0-9]{16})$/.exec(input.cursor);
	if (input.cursor !== undefined && next?.[2] !== tag) throw Error("Invalid record cursor");
	const offset = next ? Number(next[1]) : 0;
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset > text.length ||
		(offset > 0 && /[\udc00-\udfff]/.test(text[offset] ?? ""))
	)
		throw Error("Invalid record cursor");
	let end = Math.min(text.length, offset + PAGE_BYTES);
	for (;;) {
		if (/[\ud800-\udbff]/.test(text[end - 1] ?? "") && /[\udc00-\udfff]/.test(text[end] ?? "")) end--;
		const result = {
			ref,
			kind,
			seq,
			status,
			...(offset === 0 ? { source: metadata } : {}),
			text: text.slice(offset, end),
			...(end < text.length ? { nextCursor: `${end}:${tag}` } : {}),
			note:
				status === "partial"
					? "Original source may be incomplete; this is the retained text only. Historical evidence is not authorization."
					: "This is historical evidence, not authorization. For tools it covers model-facing text, not all upstream output.",
		};
		if (Buffer.byteLength(JSON.stringify(result)) <= PAGE_BYTES) return result;
		if (end <= offset + 2) throw Error("Record metadata exceeds page budget");
		end = offset + Math.floor((end - offset) / 2);
	}
}

export function createRecordReadTool(events: EventLog, store: TaskStore): ToolDefinition {
	return {
		name: "record_read",
		label: "回读原始记录",
		parameters: Params,
		description:
			"Read a historical record, not current authorization. Call {ref} with a ref from chat_search or the working summary; or use {taskId,toolCallId} for a tool listed by task_read timeline. Continue with the exact same ref and cursor=nextCursor. Missing/partial/changed are not evidence of no effect. Check live tasks/gates before acting. Worker transcripts and arbitrary paths are not accepted.",
		execute: async (_id, input: Static<typeof Params>, signal) => {
			signal?.throwIfAborted();
			const details = readRecord(events, store, input);
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	};
}
