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

/** IDs are stable across rotations; exact lookups do not hydrate whole conversation history. */
function chatById(events: EventLog, messageId: string, reverse = true, afterSeq = 0) {
	return firstMatching(
		events.scan({ kinds: ["chat_message"], key: `chat:${messageId.slice(1)}`, reverse, afterSeq }),
		event => chat(event)?.id === messageId,
	);
}

function firstMatching<T>(items: Iterable<T>, predicate: (item: T) => boolean): T | undefined {
	for (const item of items) if (predicate(item)) return item;
}

export function chatEvidence(events: EventLog, messageId: string, tools: boolean) {
	const event = chatById(events, messageId);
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
	const asOfSeq = events.lastSeq();
	const reset = events.latest("chat_reset")?.seq ?? 0;
	if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > asOfSeq) throw Error("Invalid evidence watermark");
	const floor = Math.max(afterSeq, reset);
	const gaps = events.warnings.length ? ["Event log reports damaged or missing source records."] : [];
	const starts = new Map<string, number>();
	function firstSeq(id: string, fallback: number) {
		const cached = starts.get(id);
		if (cached !== undefined) return cached;
		const found = chatById(events, id, false, reset)?.seq ?? fallback;
		starts.set(id, found);
		return found;
	}
	function userEvidence(event: LoggedEvent, source: NonNullable<ReturnType<typeof chat>>): EvidenceUserEvent {
		const admitted = modelVisible(source.status);
		return {
			seq: event.seq,
			firstSeq: event.seq,
			id: source.id,
			status: source.status,
			text: admitted ? source.text : "",
			...(admitted ? { ref: pointer("chat", event.seq, 0, source),
				...(source.attachments.length ? { attachmentCount: source.attachments.length } : {}) } : {}),
		};
	}
	function operationFacts(task: Task) {
		if (unresolved) return unresolved(task);
		const seen = new Map<string, WorkerOperation>();
		for (const event of events.scan({ kinds: ["worker_operation"], key: "task:" + task.id })) {
			const op = event.data.op as WorkerOperation | undefined;
			if (op && event.data.taskId === task.id) seen.set(`${op.runId}:${op.id}`, op);
		}
		return [...seen.values()].filter(op => op.state === "unknown");
	}
	const activeRange: { first: number | null } = { first: null };
	const activeGoals = tasks.flatMap((task) => {
		const unknownOperations = operationFacts(task)
			.filter((op) => op.signature)
			.map(({ id, tool, runId }) => ({ id, tool, runId }));
		if ((task.ended || task.archivedAt) && !unknownOperations.length) return [];
		const own = (reverse: boolean) => firstMatching(events.scan({ key: "task:" + task.id, reverse }), event =>
			originalTask(event)?.id === task.id);
		const latest = own(true);
		const frozen = latest && { event: latest, source: taskSource(originalTask(latest)!) };
		const current = taskSource(task);
		const linked = new Map<string, LoggedEvent | undefined>();
		for (const { messageId } of [...current.quotes, ...current.inputs.flatMap(input => input.quotes ?? [])]) {
			if (!linked.has(messageId)) linked.set(messageId, chatById(events, messageId));
		}
		let goalStart = Math.max(reset + 1, own(false)?.seq ?? reset + 1);
		for (const quote of [...current.quotes, ...current.inputs.flatMap(input => input.quotes ?? [])]) {
			const candidate = linked.get(quote.messageId);
			if (candidate && candidate.seq > reset && chat(candidate)?.text === quote.text)
				goalStart = Math.min(goalStart, firstSeq(quote.messageId, candidate.seq));
		}
		activeRange.first = activeRange.first === null ? goalStart : Math.min(activeRange.first, goalStart);
		const ref = frozen ? pointer("task", frozen.event.seq, 0, frozen.source) : undefined;
		if (!ref) gaps.push(`No durable task source: ${task.id}`);
		const evidenceRef = taskEvidenceRefs(frozen);
		// Legacy task records may contain a frozen copy of a now-hidden inbox message.
		const visibleQuote = (quote: Task["quotes"][number]) => {
			const row = linked.get(quote.messageId);
			return !row || modelVisible(chat(row)?.status);
		};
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
	const firstActive = activeRange.first;
	// The delta and an active goal's original revision range are intentional reads,
	// but nothing requires opening the rest of the archival payloads.
	const from = Math.max(reset, firstActive === null ? floor : Math.min(floor, firstActive - 1));
	const rows = new Map<string, EvidenceUserEvent>();
	let maxAdmittedId = 0;
	// Visit newest first: save the final (possibly withdrawn) state once, and update only
	// firstSeq on each earlier occurrence. Never look up a message ID inside this loop.
	function collectRange(afterSeq: number, toSeq: number) {
		for (const event of events.scan({ kinds: ["chat_message"], key: "chat:role:user", afterSeq, toSeq, reverse: true })) {
			const source = chat(event);
			if (source?.role !== "user") continue;
			const latest = rows.get(source.id);
			if (latest) { latest.firstSeq = event.seq; continue; }
			const row = userEvidence(event, source);
			rows.set(source.id, row);
			if (row.ref) maxAdmittedId = Math.max(maxAdmittedId, Number(event.data.n));
		}
	}
	collectRange(from, asOfSeq);
	let cursor = from;
	let priorMax = cursor > reset ? events.lastChatId(cursor) : 0;
	// A late update does not make an older request the latest original. A fresh ID
	// above the prefix high-water proves that nothing before the cursor can win.
	for (let span = 64; cursor > reset && maxAdmittedId <= priorMax; span *= 2) {
		const next = Math.max(reset, cursor - span);
		collectRange(next, cursor);
		cursor = next;
		priorMax = cursor > reset ? events.lastChatId(cursor) : 0;
	}
	// Some touched IDs may predate even that range. Resolve their original positions
	// together from compact prefix metadata; only hydrate a matching source to validate it.
	const pending = new Map<string, EvidenceUserEvent>();
	if (cursor > reset) for (const row of rows.values()) {
		const id = Number(row.id.slice(1));
		if (id <= priorMax) pending.set("chat:" + id, row);
	}
	if (pending.size) for (const entry of events.scanRows({ kinds: ["chat_message"], key: "chat:role:user", afterSeq: reset, toSeq: cursor })) {
		const key = entry.keys.find(key => pending.has(key));
		if (!key) continue;
		const row = pending.get(key)!;
		const original = events.at(entry.seq);
		if (!original || chat(original)?.id !== row.id) continue;
		row.firstSeq = entry.seq;
		pending.delete(key);
		if (!pending.size) break;
	}
	const userEvents = [...rows.values()].filter(row => row.seq > floor).sort((a, b) => a.firstSeq - b.firstSeq);
	let latestAdmitted: EvidenceUserEvent | undefined;
	for (const row of rows.values()) {
		if (row.ref && (!latestAdmitted || row.firstSeq > latestAdmitted.firstSeq)) latestAdmitted = row;
	}
	const activeRevisions = {
		fromSeq: firstActive,
		userEvents:
			firstActive === null
				? []
				: [...rows.values()].filter(event => event.firstSeq >= firstActive && event.seq <= floor).sort((a, b) => a.firstSeq - b.firstSeq),
		coverage:
			"Additional current-conversation user records from the earliest active goal's linked quote or durable task creation; not automatically linked to that goal. Earlier unlinked amendments before a chat reset are not covered.",
	};
	return { asOfSeq, afterSeq: floor, userEvents, latestAdmitted, activeRevisions, activeGoals, gaps };
}

/** A small supplementary sample, never a replacement for the complete user cohort above. */
export function collectSupportingEvidence(events: EventLog, store: TaskStore, afterSeq: number, asOfSeq: number) {
	const records: { seq: number; kind: "assistant" | "tool"; ref: string; text: string; preview: boolean }[] = [];
	const seen = new Set<string>();
	let omitted = 0;
	let visited = 0;
	for (const event of events.scan({ kinds: ["chat_message", "tool_activity"], afterSeq, toSeq: asOfSeq, reverse: true })) {
		if (++visited > 256) break;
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
			"Samples up to 24 recent assistant/tool records within the last 256 chat/tool events since the checkpoint. Older records may not be counted; use record_read for full retained text.",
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
		const event = firstMatching(
			events.scan({ kinds: ["tool_activity"], key: `tool:${input.toolCallId}`, reverse: true }),
			event => event.data.taskId === input.taskId && (event.data.call as ToolCall | undefined)?.id === input.toolCallId,
		);
		if (event) ref = pointer("tool", event.seq, 0, toolSource(event.data.call as ToolCall, input.taskId));
		else return { status: "missing" as const };
	} else if (!ref || input.taskId || input.toolCallId) throw Error("Use {ref,cursor?} or {taskId,toolCallId} only");
	const match = REF.exec(ref);
	if (!match) throw Error("Invalid record reference");
	const kind = match[1] as Kind;
	const seq = Number(match[2]),
		index = Number(match[3]);
	const event = events.at(seq);
	if (!event) return { status: "missing" as const };
	let source: object;
	let text: string;
	let status: "ok" | "partial" = "ok";
	if (kind === "chat") {
		const original = chat(event);
		const latest = original && chatById(events, original.id);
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
		for (const id of pendingIds) {
			const row = chatById(events, id);
			if (row && !modelVisible(chat(row)?.status)) return { status: "missing" as const };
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
