// Main-agent session: Pi session under ~/.rally/agent/main with read-only tools, mirrored into the
// Rally chat via the event log. Only the main process touches this class (docs 01 section 4).

import type { AgentMessage } from "@rally/agent-core";
import {
	type AgentSession,
	type AgentSessionEvent,
	type ContinuityCompactionHost,
	estimateTokens, sessionEntryToContextMessages, type SessionEntry,
	SessionManager,
	type ToolDefinition,
} from "@rally/coding-agent";
import type { ChatActivity, ChatHeaderState, ChatDelivery, ChatEvent, ChatLine, ChatPage, ChatRole, ChatState, RallyPaths } from "../../shared/ipc.ts";
import { CHAT_HOT_LIMIT, CHAT_ROLE_MINIMUM, chatHotWindow, pendingChatDelivery } from "../../shared/chat-paging.ts";
import type { ImSource } from "../../shared/connections.ts";
import type { SelectModelInput, ThinkingLevelName } from "../../shared/models.ts";
import type { Quote, QuoteRef, TaskContext } from "../../shared/task.ts";
import type { WorkspaceState } from "../../shared/workspace.ts";
import { toolInput, toolOutput } from "../../shared/tools.ts";
import { assistantContent } from "../../shared/conversation.ts";
import { MAIN_SYSTEM_PROMPT } from "../prompts.ts";
import type { ModelStore } from "../model-store.ts";
import type { EventLog, LoggedEvent } from "./event-log.ts";
import { closeRoleSession, createRoleSession } from "./session.ts";
import type { RelayMessage, RelayMode } from "./relay.ts";
import { searchChat, type ChatSearchParams } from "./chat-search.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { ResourceStore } from "../resource-store.ts";
import type { ResourceRef } from "../../shared/resources.ts";
import { attachmentMessage, resolveAttachments } from "./attachments.ts";
import { resourceTools } from "./resource-tools.ts";
import { createMainImageTool } from "./provider-tools.ts";
import type { ToolProviderStore } from "../tool-provider-store.ts";
import { INACTIVITY_MESSAGE } from "./inactivity.ts";
import { recentChatContext } from "./task-context.ts";
import { compactDeleteRelay, repairDeleteGateContext } from "./delete-gate.ts";
import { clipText, saveDetails } from "./payload-budget.ts";
import { atomicWrite } from "../memory-store.ts";
import { captureToolEvidence, chatEvidence } from "./record-evidence.ts";
import { buildRouterHandoff, renderRouterHandoff, type RouterHandoffRuntime, type HandoffCoach } from "./router-handoff-document.ts";
import { ImReplyNotSent } from "../im-reply.ts";

/** Tools the main agent may call: read-only file access only (docs 02 section 2). */
const MAIN_TOOLS = ["read", "grep", "find", "ls"];
const QUERY_TOOLS = new Set([...MAIN_TOOLS, "chat_search", "record_read", "git_inspect", "github_read", "fetch_page", "web_search", "task_read", "schedule_list"]);
const FRESH_HANDOFF_INTENT = new Set(["task_dispatch", "task_update", "schedule_create", "schedule_update", "task_approve", "task_resume", "task_steer", "task_answer", "task_cancel"]);
const NEW_CONVERSATION_COMPACTIONS = 4;
const CHAT_PAGE_LIMIT = 40;
const REPLY_TIMEOUT_MS = 30_000;
const REPLY_UNKNOWN = "无法确认回复是否送达；请核对原聊天。Rally 不会重发这条回复。";
const TURN_INTERRUPTED = "无法确认原任务是否已执行，请核对已有进展。跳过后可发送新指令，Rally 不会重跑原任务。";

interface RouterUsage {
	leaf: string | null; compactions: number; originalTokens: number;
	attempt?: { compactions: number; originalTokens: number; retryAfter: number };
}
const emptyUsage = (): RouterUsage => ({ leaf: null, compactions: 0, originalTokens: 0 });

export interface MainAgentOptions {
	resources?(): ResourceStore;
	toolProviders?: ToolProviderStore;
	models: ModelStore;
	customTools?: ToolDefinition[];
	continuity?: ContinuityCompactionHost;
	/** Private host maintenance; never a renderer IPC or model tool. */
	handoffCoach?: HandoffCoach;
	handoffRuntime?(): RouterHandoffRuntime;
	onRouterChanged?(): void;
	workspace?(): WorkspaceState;
	memory?(): string;
	identity?(): string;
	taskState?(): string;
	scheduleState?(): string;
	capabilities?(): Promise<string>;
	segmentBytes?: number;
	segmentCompactions?: number;
	beforeInput?(): Promise<void>;
	beforeUserTurn?(): Promise<void>;
	beforeUserInput?(): Promise<void>;
	canRun?(): boolean;
	inactivity?(): ChatState["inactivity"];
	onSettled?(aborted: boolean, failedRelayIds?: readonly string[]): void;
	onRelayRead?(ids: string[]): void;
	onAvailable?(): void;
	canReply?(source: ImSource): boolean;
	reply?(source: ImSource, text: string): Promise<void>;
}

export class MainAgent {
	private session: AgentSession | null = null;
	private unsubscribe: (() => void) | null = null;
	private starting: Promise<void> | null = null;
	private replacing?: Promise<void>;
	private handoffAttempt?: { abort: AbortController; done: Promise<void> };
	private execution?: { id: string; epoch: number; seedFile: string; snapshotId: string; digest: string };
	private routerIntentFloor?: { lastId: number; unadmitted: Set<string> };
	private switching = false;
	private readonly handoffRuntime?: MainAgentOptions["handoffRuntime"];
	private readonly onRouterChanged?: MainAgentOptions["onRouterChanged"];
	private pausing?: Promise<void>;
	private conversation?: ChatState["conversation"];
	private disposed = false;
	private disposal?: Promise<void>;
	private readonly messages: ChatLine[] = [];
	private contextBefore?: string;
	private streaming: { line: ChatLine } | null = null;
	private nextLine = 1;
	private busy = false;
	private loopFailed = false;
	private usage = emptyUsage();
	private autoPreparing = false;
	private usageWriteFailed = false;
	private header: ChatHeaderState = { activity: null, showCompact: false, showNewConversation: false };
	private localSubmissions = 0;
	private inboxTurn?: Promise<void>;
	private activeInput?: ChatLine;
	private inboxPaused = false;
	private preparingInput = false;
	private inputError?: string;
	private chatStartSeq = 0;
	private readonly imWaiters = new Map<string, (text: string | null) => void>();
	private replying = false;
	private inboxTimer?: NodeJS.Timeout;
	private model: string | null = null;
	private thinkingLevel: string | null = null;
	private thinkingLevels: string[] = [];
	private notice: string | null = null;

	private readonly paths: RallyPaths;
	private readonly events: EventLog;
	private readonly emit: (event: ChatEvent) => void;
	private readonly customTools: ToolDefinition[];
	private readonly models: ModelStore;
	private readonly continuity?: ContinuityCompactionHost;
	private readonly handoffCoach?: HandoffCoach;
	private readonly resources?: () => ResourceStore;
	private imageAttempt?: { messageId: string; toolCallId: string; request: string; canCorrect: boolean };
	private readonly workspace?: () => WorkspaceState;
	private readonly memory?: () => string;
	private readonly identity?: () => string;
	private readonly taskState?: () => string;
	private readonly scheduleState?: () => string;
	private readonly capabilities?: () => Promise<string>;
	private readonly segmentBytes: number;
	private readonly segmentCompactions: number;
	private readonly onSettled?: MainAgentOptions["onSettled"];
	private readonly onRelayRead?: (ids: string[]) => void;
	private readonly onAvailable?: () => void;
	private readonly beforeInput?: () => Promise<void>;
	private readonly beforeUserTurn?: () => Promise<void>;
	private readonly beforeUserInput?: () => Promise<void>;
	private readonly canRun: () => boolean;
	private readonly inactivity?: () => ChatState["inactivity"];
	private readonly queuedRelays = new Set<string>();
	private selectedRelayIds: string[] = [];
	private readonly attemptedRelayIds = new Set<string>();
	private readonly canReply?: MainAgentOptions["canReply"];
	private readonly reply?: MainAgentOptions["reply"];
	private readonly toolLines = new Map<string, ChatLine>();

	constructor(paths: RallyPaths, events: EventLog, emit: (event: ChatEvent) => void, options: MainAgentOptions) {
		this.paths = paths;
		this.events = events;
		this.emit = emit;
		this.customTools = [...(options.customTools ?? [])];
		if (options.resources && options.toolProviders) this.customTools.push(createMainImageTool({
			providers: options.toolProviders, store: options.resources, owner: "main",
			active: () => !this.disposed && this.canRun(), publish: (id, refs) => this.publish(id, refs),
		}, (message, id, request) => this.claimImageRequest(message, id, request)));
		this.models = options.models;
		this.continuity = options.continuity;
		this.handoffCoach = options.handoffCoach;
		this.handoffRuntime = options.handoffRuntime;
		this.onRouterChanged = options.onRouterChanged;
		this.resources = options.resources;
		this.workspace = options.workspace;
		this.memory = options.memory;
		this.identity = options.identity;
		this.taskState = options.taskState;
		this.scheduleState = options.scheduleState;
		this.capabilities = options.capabilities;
		this.segmentBytes = options.segmentBytes ?? 20 * 1024 * 1024;
		this.segmentCompactions = options.segmentCompactions ?? 10;
		this.onSettled = options.onSettled;
		this.onRelayRead = options.onRelayRead;
		this.onAvailable = options.onAvailable;
		this.beforeInput = options.beforeInput;
		this.beforeUserTurn = options.beforeUserTurn;
		this.beforeUserInput = options.beforeUserInput;
		this.canRun = options.canRun ?? (() => true);
		this.inactivity = options.inactivity;
		this.canReply = options.canReply;
		this.reply = options.reply;
		this.replay();
		this.recoverInbox();
	}

	isBusy(): boolean {
		return this.busy || Boolean(this.session?.isStreaming);
	}

	canReceiveRelay(): boolean {
		return !this.disposed && !this.replacing && !this.pausing && !this.activeInput?.source && !this.inboxPaused &&
			this.canRun() && Boolean(this.session && this.model) &&
			(this.preparingInput || this.isBusy() || !this.messages.some(line => line.delivery?.status === "queued"));
	}

	search(params: ChatSearchParams) {
		const result = searchChat({
			last: () => this.events.lastChatId(),
			find: id => this.chatLine(id),
			lines: options => this.chatLines(options),
		}, params);
		return { ...result, messages: result.messages.map(message => ({ ...message,
			quotable: this.quote({ id: message.id }) !== null,
			...(params.id ? chatEvidence(this.events, message.id, true) : {}),
			...(Buffer.byteLength(message.text, "utf8") > 16 * 1024 ? {
				text: clipText(message.text, 3000), truncated: true,
				detailsFile: saveDetails(join(this.paths.stateDir, "chat-details"), message.text, "txt"),
			} : {}),
		})) };
	}

	/** Read one original from its latest persisted version, with the current host copy if present. */
	private chatLine(id: number, toSeq?: number, afterSeq?:number): ChatLine | undefined {
		if (toSeq === undefined) {
			const live = this.messages.find(line => line.id === `#${id}`);
			if (live) return live;
		}
		for (const event of this.events.scan({ kinds:["chat_message"], key:`chat:${id}`, toSeq, afterSeq, reverse:true })) {
			return chatLineFromEvent(event) ?? undefined;
		}
	}

	private hasChatKey(key:string, afterSeq?:number): boolean {
		return !this.events.scanRows({kinds:["chat_message"],key,afterSeq,reverse:true}).next().done;
	}

	private *chatLines(options: {min?:number;max?:number;reverse?:boolean;since?:number;until?:number;limit?:number;afterSeq?:number}): IterableIterator<ChatLine> {
		let {min=1,max=this.events.lastChatId()} = options;
		let remaining = options.limit ?? Infinity;
		while (min <= max && remaining > 0) {
			const count = Math.min(remaining,128);
			let scanned = 0;
			for (const id of this.events.chatIds({...options,min,max,limit:count})) {
				scanned++;
				if (options.reverse) max = id-1;
				else min = id+1;
				const line = this.chatLine(id, undefined, options.afterSeq);
				if (line) { yield line; remaining--; }
			}
			if (scanned < count) return;
		}
	}

	/** Retained originals across all logical conversations for a bounded-time memory pass. */
	history(since: number, until: number): ChatLine[] {
		return [...this.chatLines({since,until})].filter(line => line.at >= since && line.at <= until);
	}

	/** Current conversation only. Stable exclusive numeric ID cursor, pinned to the logical conversation. */
	historyPage(input: unknown): ChatPage {
		const { before, after, conversationId } = (input ?? {}) as {before?:unknown;after?:unknown;conversationId?:unknown};
		const reverse = before !== undefined;
		const cursor = reverse ? before : after;
		const logical = this.conversation?.id ?? "main";
		if (conversationId !== logical || (reverse && after !== undefined) || typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor <= 0)
			throw Error("CHAT_HISTORY_CURSOR_INVALID");
		const messages:ChatLine[] = [];
		let next: number | undefined;
		let bytes = 0;
		const range = reverse ? { max: cursor - 1 } : { min: cursor + 1 };
		for (const line of this.chatLines({...range,afterSeq:this.chatStartSeq,reverse,limit:CHAT_PAGE_LIMIT+1})) {
			const size = Buffer.byteLength(JSON.stringify(line));
			if (messages.length && (messages.length >= CHAT_PAGE_LIMIT || bytes + size > 512 * 1024)) {
				next = Number(messages.at(-1)!.id.slice(1));
				break;
			}
			messages.push(clone(line));
			bytes += size;
		}
		return {conversationId:logical, messages: reverse ? messages.reverse() : messages, next};
	}

	private chatWindowBefore(): number | undefined {
		const oldest = this.messages.at(-CHAT_HOT_LIMIT) ?? this.messages[0];
		if (!oldest) return undefined;
		const before = Number(oldest.id.slice(1));
		return this.events.chatIds({afterSeq:this.chatStartSeq,max:before-1,reverse:true,limit:1}).next().done ? undefined : before;
	}

	private trimConversation(): void {
		if (this.messages.length <= CHAT_HOT_LIMIT) return;
		this.messages.splice(0,this.messages.length,...chatHotWindow(this.messages,this.activeInput));
	}

	recentContext(count: number): TaskContext[] { return recentChatContext(this.messages, count, this.contextBefore); }

	recentQuoteIds(): string[] {
		const ids: string[] = [];
		for (let index = this.messages.length - 1; index >= 0 && ids.length < 5; index--) {
			const line = this.messages[index];
			if (line.role === "user" && admittedLine(line)) ids.push(line.id);
		}
		return ids;
	}

	/** Freeze a user message (and optionally the confirmed proposal before it) into a Quote. */
	quote(ref: QuoteRef): Quote | null {
		const id = /^#[1-9]\d*$/.test(ref.id) ? Number(ref.id.slice(1)) : 0;
		if (!Number.isSafeInteger(id) || id < 1) return null;
		const line = this.chatLine(id,undefined,this.chatStartSeq);
		if (!line || line.role !== "user" || !admittedLine(line)) return null;
		let text = line.text;
		let kind: Quote["kind"] = "user";
		if (ref.withProposal) {
			let proposal:ChatLine | undefined;
			for (const item of this.chatLines({afterSeq:this.chatStartSeq,max:id-1,reverse:true})) {
				if (item.role === "user" && item.delivery && !["done","processing"].includes(item.delivery.status)) continue;
				proposal = item;
				break;
			}
			if (proposal?.role === "assistant" && proposal.text.trim()) {
				text = `${proposal.text}\n\n${line.text}`;
				kind = "proposal";
			} else return null;
		}
		return { messageId: line.id, kind, text, at: line.at, source: line.source, attachments: line.attachments?.map(ref => ({ ...ref })) };
	}

	/** Durable relay metadata deduplicates an ambiguous send after restart. */
	async sendRelay(items: RelayMessage[], mode: RelayMode): Promise<void> {
		if (this.preparingInput && mode !== "notice") mode = "nextTurn";
		await this.beforeInput?.();
		const session = this.session;
		if (!session || !this.canReceiveRelay()) throw new Error("主会话未就绪，中继保留待送");
		// A compacted-away record is not usable context: reinject that pending payload.
		const received = new Set(session.messages.flatMap((message) => message.role === "custom" && message.customType === "rally-relay" ? relayIds(message.details) : []));
		const pending = new Set(session.getPendingCustomMessages().flatMap((message) => message.customType === "rally-relay" ? relayIds(message.details) : []));
		const fresh = items.filter((item) => !received.has(item.id) && !this.queuedRelays.has(item.id) && !pending.has(item.id));
		const recovered = items.filter((item) => received.has(item.id));
		// Persistence in Pi is not an acknowledgement. Existing notices stay available
		// for an ordinary user turn without forcing a new model request.
		for (const item of [...fresh, ...recovered]) this.queuedRelays.add(item.id);
		if (!fresh.length && (!recovered.length || mode === "notice")) return;
		const ids = [...fresh, ...(mode === "notice" ? [] : recovered)].map((item) => item.id);
		const content = [...fresh.map((item) => compactDeleteRelay(item.text, join(this.paths.stateDir, "gate-manifests"))), ...(mode !== "notice" && recovered.length
			? [`<rally-resume relays="${recovered.map((item) => item.id).join(",")}">Process the relay facts already in history. Their delivery acknowledgement was interrupted; do not repeat completed actions.</rally-resume>`] : [])].join("\n\n");
		this.localSubmissions++;
		try {
			const payload = await attachmentMessage(this.resources?.(), content, items.flatMap(item => item.attachments ?? []), session.model);
			if (!this.canReceiveRelay() || session !== this.session) throw new Error(INACTIVITY_MESSAGE);
			await session.sendCustomMessage({ customType: "rally-relay", content: payload, display: false, details: { relayIds: ids } },
				mode === "notice" || mode === "nextTurn" ? { triggerTurn: false, deliverAs: "nextTurn" } : { triggerTurn: true, deliverAs: "steer" });
		} catch (error) {
			for (const item of fresh) this.queuedRelays.delete(item.id);
			throw error;
		} finally { this.localSubmissions--; this.available(); }
	}

	/** Surface a supervisor fact in the conversation (system line, docs 01 §6). */
	addSystemLine(text: string, relayId?: string, attachments?: ResourceRef[]): void {
		if (relayId && this.hasChatKey(`relay:${relayId}`, this.events.latest("chat_reset")?.seq)) return;
		this.addLine("system", text, false, relayId, undefined, attachments);
	}

	/** Lazily create the Pi session. Safe to call repeatedly. */
	async start(): Promise<void> {
		await this.pausing;
		if (this.disposed || this.session) return;
		if (!this.starting) {
			this.starting = this.create().finally(() => {
				this.starting = null;
			});
		}
		return this.starting;
	}

	/** Called after host startup/resume. A timer only checks local queue/connection state. */
	available(): void {
		if (this.disposed) return;
		this.inboxTimer ??= setInterval(() => this.available(), 15_000);
		this.inboxTimer.unref();
		this.drainInbox();
		void this.flushReplies().catch(error => console.error("Inbox reply persistence failed", error));
		this.maybeHandoff();
	}

	state(): ChatState {
		return {
			inboxPaused: this.inboxPaused,
			inactivity: this.inactivity?.(),
			messages: this.messages.map(clone),
			historyBefore: this.chatWindowBefore(),
			header: { ...this.header },
			conversation: this.conversation && { ...this.conversation },
			busy: this.busy,
			model: this.model,
			thinkingLevel: this.thinkingLevel,
			thinkingLevels: [...this.thinkingLevels],
			notice: this.notice,
		};
	}

	/**
	 * Switch the main session model (and thinking level). Persisted by ModelStore so a restart
	 * restores the same choice. Only the main agent's model can be changed here (M1-C scope).
	 */
	async selectModel(input: SelectModelInput): Promise<ChatState> {
		await this.start();
		if (this.replacing) throw new Error("正在新建会话，请稍候。");
		const model = this.models.resolve(input.provider, input.model);
		if (!model) throw new Error(`找不到模型 ${input.provider}/${input.model}，请先在设置中保存该供应商`);
		if (input.thinkingLevel && !this.models.levelsFor(input.provider, input.model).includes(input.thinkingLevel)) throw new Error(`该模型不支持思考档位 ${input.thinkingLevel}`);
		const session = this.session;
		if (!session) throw new Error("主会话没有启动成功，无法切换模型");
		this.localSubmissions++;
		try {
			await session.setModel(model);
			if (input.thinkingLevel) session.setThinkingLevel(input.thinkingLevel);
			this.models.setActive({
				provider: input.provider,
				model: input.model,
				thinkingLevel: session.thinkingLevel as ThinkingLevelName,
			});
			this.refreshModelState();
			this.events.append("model_select", { provider: input.provider, model: input.model });
			return this.state();
		} catch (error) {
			this.fail(error);
			throw error;
		} finally { this.localSubmissions--; this.available(); }
	}

	/** Connector callbacks acknowledge durable acceptance, not the eventual model reply. */
	async receiveFromIm(text: string, source: ImSource): Promise<string | null> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() || this.hasChatKey(`im:${imKey(source)}`)) return null;
		const line = this.enqueue(text, [], source);
		await this.wakeInbox(line);
		return null;
	}

	/** Await one reply for callers that need it; connectors use receiveFromIm. */
	async sendFromIm(text: string, source: ImSource): Promise<string | null> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() || this.hasChatKey(`im:${imKey(source)}`)) return null;
		const line = this.enqueue(text, [], source);
		const result = new Promise<string | null>(resolve => this.imWaiters.set(line.id, resolve));
		await this.wakeInbox(line);
		return result;
	}

	async send(text: string, attachmentIds: string[] = [], actor = "desktop", requestId?: string): Promise<void> {
		if (this.disposed) throw Error("Rally 正在关闭，消息未接收");
		if (!text.trim() && !attachmentIds.length) return;
		const submissionId = requestId ? `${actor}:${requestId}` : undefined;
		if (submissionId && this.hasChatKey(`submission:${submissionId}`)) return;
		const resources = this.resources?.();
		if (attachmentIds.length && !resources) throw Error("附件资源库不可用");
		const attachments = resources ? resolveAttachments(resources, attachmentIds, actor) : [];
		const line = this.enqueue(text, attachments, undefined, submissionId);
		await this.wakeInbox(line);
	}

	private enqueue(text: string, attachments: ResourceRef[], source?: ImSource, submissionId?: string): ChatLine {
		const line: ChatLine = { id: this.allocateLineId(), role: "user", text, at: Date.now(), streaming: false,
			delivery: { status: "queued" }, source, submissionId, ...(attachments.length ? { attachments } : {}) };
		if (attachments.length) this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		// The message and its queued state are one append: no crash gap between acceptance and intake.
		this.logLine(line);
		this.messages.push(line);
		this.trimConversation();
		this.emit({ type: "message", message: clone(line) });
		return line;
	}

	private async wakeInbox(line: ChatLine): Promise<void> {
		try {
			await this.beforeUserInput?.();
			await this.beforeInput?.();
			await this.start();
			if (this.disposed) return;
			this.setInboxPaused(false);
			this.available();
			this.onAvailable?.();
		} catch (error) {
			// The periodic queue check can admit this line while startup hooks await.
			if (this.disposed || line.delivery?.status !== "queued") return;
			this.setDelivery(line, { status: "failed", notStarted: true, error: String(error) });
			this.imWaiters.get(line.id)?.("消息已保存，但处理失败，请在 Rally 中重试。");
			this.imWaiters.delete(line.id);
		}
	}

	async updateInbox(input: unknown): Promise<void> {
		if (!input || typeof input !== "object" || !("action" in input) || this.disposed) throw Error("无效的收件箱操作");
		if (input.action === "resume") {
			if (!this.canRun()) throw Error(INACTIVITY_MESSAGE);
			this.setInboxPaused(false);
			await this.start();
			this.available();
			this.onAvailable?.();
			return;
		}
		if (!("id" in input) || typeof input.id !== "string") throw Error("缺少消息编号");
		const id = /^#[1-9]\d*$/.test(input.id) ? Number(input.id.slice(1)) : 0;
		const line = id > 0 ? this.chatLine(id,undefined,this.chatStartSeq) : undefined;
		if (line?.role !== "user" || !line.delivery || !pendingChatDelivery(line.delivery)) throw Error("找不到收件箱消息");
		const reply = line.delivery.reply;
		if (input.action === "cancel") {
			if (reply?.status === "pending" || (reply?.status === "failed" && reply.notSent)) {
				this.setDelivery(line, { ...line.delivery, reply: { text: reply.text, status: "cancelled" } });
				return;
			}
			if (!["queued", "failed", "interrupted"].includes(line.delivery.status)) throw Error("消息已开始处理，无法撤回；可停止当前回复");
			this.setDelivery(line, { ...line.delivery, status: "cancelled" });
			this.imWaiters.get(line.id)?.(null);
			this.imWaiters.delete(line.id);
			this.available();
			this.onAvailable?.();
			return;
		}
		if (input.action !== "retry") throw Error("无效的收件箱操作");
		if (!this.canRun()) throw Error(INACTIVITY_MESSAGE);
		if (reply?.status === "unknown" || reply?.status === "sending") throw Error(REPLY_UNKNOWN);
		if (reply?.status === "failed" && reply.notSent) {
			this.setDelivery(line, { ...line.delivery, reply: { status: "pending", text: reply.text } });
			await this.flushReplies();
			return;
		}
		if (line.delivery.status === "interrupted") throw Error(TURN_INTERRUPTED);
		if (reply || line.delivery.status !== "failed" || !line.delivery.notStarted) throw Error("只能重试确认未开始的消息");
		this.setDelivery(line, { status: "queued", retried: true });
		this.setInboxPaused(false);
		await this.start();
		this.available();
	}

	private setInboxPaused(paused: boolean): void {
		if (this.inboxPaused === paused) return;
		this.events.append("chat_queue_paused", { paused });
		this.inboxPaused = paused;
		this.emit({ type: "snapshot", state: this.state() });
	}

	private setDelivery(line: ChatLine, delivery: ChatDelivery): void {
		if (line.delivery?.retried) delivery.retried = true;
		this.logLine({ ...line, delivery });
		line.delivery = delivery;
		this.trimConversation();
		this.emit({ type: "message", message: clone(line) });
	}

	private drainInbox(): void {
		if (this.disposed || this.pausing || this.replacing || this.inboxTurn || this.inboxPaused || this.localSubmissions ||
			!this.canRun() || this.isBusy() || !this.session?.isIdle || !this.model) return;
		const line = this.messages.find(item => item.delivery?.status === "queued");
		if (!line) return;
		const session = this.session;
		this.activeInput = line;
		this.inputError = undefined;
		this.inboxTurn = Promise.resolve().then(async () => {
			try {
				await this.beforeInput?.();
				if (this.disposed || this.pausing || this.inboxPaused || !this.canRun() || line.delivery?.status !== "queued") return;
				if (!line.source) {
					this.preparingInput = true;
					try { await this.beforeUserTurn?.(); }
					finally { this.preparingInput = false; }
				}
				const retry = line.delivery?.retried ? "\n\n<rally-retry>Host notice: the user retried this message after a local preflight failure. The original turn did not enter the model.</rally-retry>" : "";
				const content = await attachmentMessage(this.resources?.(), `[User message ${line.id}]\n${line.text}${retry}`, line.attachments ?? [], session.model);
				if (this.disposed || this.pausing || this.inboxPaused || !this.canRun() || line.delivery?.status !== "queued") return;
				this.setDelivery(line, { status: "processing" });
				await session.sendUserMessage(content);
				if (this.disposed || this.pausing || !this.canRun()) return;
				if (this.inputError) throw Error(this.inputError);
				const reply = this.messages.findLast(item => item.role === "assistant" && item.replyTo === line.id && !item.streaming && item.text.trim())?.text.trim()
					|| "这轮没有生成文字回复，请在 Rally 查看对话和任务。";
				const awaited = this.imWaiters.has(line.id);
				this.setDelivery(line, { status: "done", ...(line.source && !awaited ? { reply: { status: "pending" as const, text: reply } } : {}) });
				this.imWaiters.get(line.id)?.(reply);
			} catch (error) {
				if (!this.disposed && !this.pausing && this.canRun() &&
					(line.delivery?.status === "queued" || line.delivery?.status === "processing")) {
					const started = line.delivery?.status === "processing";
					const errorText = error instanceof Error ? error.message : String(error);
					this.setInboxPaused(true);
					this.setDelivery(line, {
						...(started ? { status: "interrupted", error: `${TURN_INTERRUPTED} ${errorText}` } : { status: "failed", notStarted: true, error: errorText }),
						...(line.source && started && !this.imWaiters.has(line.id)
							? { reply: { status: "pending", text: "这条消息处理未完成。请在 Rally 核对已有进展后再发新指令，后续消息暂时排队。" } } : {}),
					});
					this.imWaiters.get(line.id)?.("消息处理失败，请在 Rally 核对已有进展。");
				}
			} finally {
				this.imWaiters.get(line.id)?.(null);
				this.imWaiters.delete(line.id);
			}
		}).catch(error => {
			// A broken log must not turn an unchanged queued item into a tight retry loop.
			this.inboxPaused = true;
			console.error("Inbox persistence failed", error);
		}).finally(() => {
			this.inboxTurn = undefined;
			this.activeInput = undefined;
			if (!this.disposed && !this.pausing) { this.available(); this.onAvailable?.(); }
		});
	}

	private async flushReplies(): Promise<void> {
		if (this.replying || !this.reply || this.disposed || !this.canRun()) return;
		this.replying = true;
		try {
			for (const line of [...this.messages]) {
				const reply = line.delivery?.reply;
				if (this.disposed || !this.canRun()) break;
				if (reply?.status !== "pending" || !line.source || !this.canReply?.(line.source)) continue;
				// Persist the attempt before handing it to the connector. If recording the outcome
				// fails, leave "sending" on disk: it must never appear safe to replay.
				this.setDelivery(line, { ...line.delivery!, reply: { text: reply.text, status: "sending" } });
				let outcome: NonNullable<ChatDelivery["reply"]>;
				let timer: NodeJS.Timeout | undefined;
				try {
					await Promise.race([this.reply(line.source, reply.text), new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(Error("IM reply deadline exceeded")), REPLY_TIMEOUT_MS);
						timer.unref();
					})]);
					outcome = { text: reply.text, status: "sent" };
				} catch (error) {
					outcome = error instanceof ImReplyNotSent
						? { text: reply.text, status: "failed", notSent: true, error: error.message }
						: { text: reply.text, status: "unknown", error: REPLY_UNKNOWN };
				} finally { clearTimeout(timer); }
				if (!this.disposed) this.setDelivery(line, { ...line.delivery!, reply: outcome });
			}
		} finally { this.replying = false; }
	}

	async abort(): Promise<void> {
		this.handoffAttempt?.abort.abort();
		this.setInboxPaused(true);
		this.inputError = "已停止处理；请核对已有进展。";
		const session = this.session;
		if (!session) return;
		try { await session.abort(); }
		catch (error) { this.fail(error); }
	}

	/**
	 * Compact model context in place. UI history and quote IDs remain intact.
	 */
	async reset(): Promise<boolean> {
		if (!this.canRun()) { this.addSystemLine(INACTIVITY_MESSAGE); return false; }
		await this.start();
		if (!this.session || !this.model) { this.addSystemLine("请先选择主 agent 模型再整理上下文。"); return false; }
		if (this.replacing || this.inboxTurn || this.localSubmissions || this.isBusy() || !this.session.isIdle) { this.addSystemLine("请等待当前回复结束后再整理上下文。"); return false; }
		this.setBusy(true);
		try {
			await this.session.compact("Preserve user goals, quoted message IDs, task IDs, decisions and unresolved questions. Never invent user quotes.");
			this.events.append("chat_compacted", {});
			this.addSystemLine("上下文已整理，对话历史与原话引用保留。");
			return true;
		} catch (error) {
			this.fail(error);
			return false;
		} finally {
			this.setBusy(false);
			this.available();
		}
	}

	/** Journal the cursor alongside both totals. A crash between Pi's append and this checkpoint
	 * only needs the missing suffix; a rotation keeps the latest leaf ID in the new segment. */
	private writeUsage() {
		if (this.usageWriteFailed) return false;
		try {
			this.events.append("router_usage", { logicalId: this.conversation?.id ?? "main", epoch: this.execution?.epoch ?? 0, ...this.usage });
			return true;
		} catch (error) {
			// Keep the existing writer. Never spend a model call without a durable attempt reservation.
			this.usageWriteFailed = true;
			console.warn("Automatic Router handoff suspended: cannot persist usage", error);
			return false;
		}
	}

	private updateUsage(manager: SessionManager) {
		const leaf = manager.getLeafId();
		if (this.usage.leaf === leaf) return;
		const next = { ...this.usage, leaf };
		let id = leaf;
		while (id && id !== this.usage.leaf) {
			const entry = manager.getEntry(id);
			if (!entry) throw Error("ROUTER_USAGE_MISSING_ENTRY");
			addUsage(next, entry);
			id = entry.parentId;
		}
		if (id !== this.usage.leaf) return this.recountUsage(manager); // cursor belonged to a different branch
		this.usage = next;
		this.writeUsage();
	}

	private recoverUsage(manager: SessionManager) {
		const saved = this.events.latest("router_usage")?.data;
		this.usage = emptyUsage();
		if (saved && saved.logicalId === (this.conversation?.id ?? "main") && saved.epoch === (this.execution?.epoch ?? 0) &&
			Number.isSafeInteger(saved.compactions) && Number(saved.compactions) >= 0 && Number.isSafeInteger(saved.originalTokens) && Number(saved.originalTokens) >= 0 &&
			(typeof saved.leaf === "string" && manager.getEntry(saved.leaf) || saved.leaf === null)) {
			this.usage = { leaf: saved.leaf as string | null, compactions: Number(saved.compactions),
				originalTokens: Number(saved.originalTokens), attempt: saved.attempt as RouterUsage["attempt"] };
			this.updateUsage(manager);
			return;
		}
		this.recountUsage(manager);
	}

	private recountUsage(manager: SessionManager): void {
		// A one-time upgrade of the active Pi execution (or out-of-band branch change), not a Coach history scan.
		// Physical rotation preserved ID/timestamp pairs; copied tails count once.
		this.usage = emptyUsage();
		if (!manager.getHeader()?.segmentCompactionId) { this.updateUsage(manager); return; }
		const seen = new Set<string>(), files = new Set<string>();
		let segment = manager;
		for (;;) {
			for (const entry of segment.getBranch()) {
				const key = entry.id + ":" + entry.timestamp;
				if (!seen.has(key)) { seen.add(key); addUsage(this.usage, entry); }
			}
			const h = segment.getHeader(), parent = h?.parentSession;
			if (!h?.segmentCompactionId || !parent || dirname(parent) !== manager.getSessionDir() || extname(parent) !== ".jsonl" || files.has(parent) || !existsSync(parent)) break;
			files.add(parent); segment = SessionManager.open(parent, manager.getSessionDir(), manager.getCwd());
		}
		this.usage.leaf = manager.getLeafId();
		this.writeUsage();
	}

	private maybeHandoff() {
		const session = this.session;
		if (!this.handoffCoach || !this.handoffRuntime || !this.model || !session?.isIdle || this.autoPreparing || this.usageWriteFailed ||
			this.handoffAttempt || this.pausing || this.replacing || this.inboxTurn || this.localSubmissions ||
			this.replying || this.inboxPaused || this.hasPendingInbox() || this.isBusy() || !this.canRun()) return;
		const policy = session.settingsManager.getRouterHandoffSettings();
		const { compactions, originalTokens, attempt } = this.usage;
		if (!policy.enabled || compactions < policy.compactions && originalTokens < policy.originalTokens ||
			attempt && (Date.now() < attempt.retryAfter || compactions === attempt.compactions && originalTokens === attempt.originalTokens)) return;
		// Reserve the attempt before any model call. After a crash or failure, require both
		// expiry and different work. The periodic availability check never retries in a loop.
		const reservation = this.usage.attempt = { compactions, originalTokens, retryAfter: Date.now() + policy.cooldownMs };
		if (!this.writeUsage()) return;
		this.autoPreparing = true;
		void this.handoff().catch(error => {
			if (this.usage.attempt === reservation && !this.disposed && !this.pausing) {
				this.usage.attempt = { ...reservation, retryAfter: Date.now() + policy.cooldownMs };
				this.writeUsage();
				console.warn("Silent Router handoff deferred:", error instanceof Error ? error.message : error);
			}
		}).finally(() => { this.autoPreparing = false; });
	}

	/**
	 * Only run between turns. Generation never stops the old Router or consumes
	 * its inbox. Any new event invalidates the snapshot. The single router_handoff append selects
	 * BOTH the execution directory and its private seed; uncommitted directories are not candidates
	 * for cold restore. No user message, Worker action, relay ACK or model inference is synthesized.
	 */
	async handoff(signal?: AbortSignal): Promise<void> {
		await this.start();
		const old = this.session;
		if (!old?.model || !this.handoffCoach || !this.handoffRuntime || this.handoffAttempt)
			throw Error("ROUTER_HANDOFF_UNAVAILABLE");
		const base = this.execution, asOfSeq = this.events.lastSeq(), leaf = old.sessionManager.getLeafId();
		const logicalId = this.conversation?.id ?? "main", baseEpoch = base?.epoch ?? 0;
		const selection = old.model, thinking = old.thinkingLevel;
		const revision = this.continuity?.currentRevision?.();
		const runtime = this.handoffRuntime();
		const abort = new AbortController();
		const stop = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
		const current = () => {
			stop.throwIfAborted();
			if (this.session !== old || this.execution !== base || this.events.lastSeq() !== asOfSeq ||
				old.sessionManager.getLeafId() !== leaf || old.model !== selection || old.thinkingLevel !== thinking ||
				this.continuity?.currentRevision?.() !== revision || this.disposed || this.pausing || !this.canRun() ||
				this.isBusy() || !old.isIdle || this.autoPreparing && (this.inboxPaused || this.hasPendingInbox()) || this.replacing || this.inboxTurn || this.localSubmissions || this.replying)
				throw Error("ROUTER_HANDOFF_STALE_OR_BUSY");
		};
		current();
		// A paired transcript alone isn't enough: an undelivered user input or an opaque extension
		// message could still be staged in Pi. Only host-owned relay notices can be restaged by ID.
		const pending = new Set<string>();
		for (const message of old.messages) {
			if (message.role === "assistant") for (const block of message.content) {
				if (block.type === "toolCall") pending.add(block.id);
			}
			if (message.role === "toolResult" && !pending.delete(message.toolCallId)) throw Error("ROUTER_HANDOFF_UNPAIRED_TOOL");
		}
		if (pending.size) throw Error("ROUTER_HANDOFF_UNPAIRED_TOOL");
		const knownRelays = new Set(runtime.relays.map(item => item.id));
		if ([...old.getPendingCustomMessages(), ...old.agent.peekQueuedMessages()].some(message => {
			if (message.role !== "custom" || message.customType !== "rally-relay" || !this.onRouterChanged) return true;
			const ids = relayIds(message.details);
			return !ids.length || ids.some(id => !knownRelays.has(id));
		})) throw Error("ROUTER_HANDOFF_INPUT_PENDING");
		const stopOnChange = this.events.onAppend(() => { if (!this.switching) abort.abort(Error("ROUTER_HANDOFF_STALE")); });
		const handoff = async () => {
			const executionId = randomUUID();
			const oldDir = this.conversation ? join(this.paths.sessionsMainDir, this.conversation.id) : this.paths.sessionsMainDir;
			const dir = join(oldDir, ".routers", executionId);
			let next: AgentSession | undefined, unwatch: (() => void) | undefined, file: string | undefined;
			try {
				// Pi already projects the current summary/index and uncompacted suffix. No archive scan.
				const document = await buildRouterHandoff({ coach: this.handoffCoach!, messages: old.messages, runtime, logicalId, baseEpoch, asOfSeq,
					budget: this.continuity?.budget ?? old.settingsManager.getContinuityCompactionBudget() ?? { summary: 4096, index: 1024 }, signal: stop });
				current();
				const view = renderRouterHandoff(document);
				const manager = SessionManager.create(this.paths.mainCwd, dir);
				file = manager.getSessionFile();
				if (!file) throw Error("ROUTER_HANDOFF_NO_FILE");
				manager.appendCustomMessageEntry("rally-router-handoff", view, false, document);
				const execution = { id: executionId, epoch: baseEpoch + 1, seedFile: basename(file), snapshotId: document.header.snapshotId,
					digest: seedDigest(document, view) };
				const prepared = await this.prepareSession(this.openExecution(oldDir, execution));
				next = prepared.session;
				if (!next.model || next.model.id !== selection.id || next.model.provider !== selection.provider ||
					next.thinkingLevel !== thinking) throw Error("ROUTER_HANDOFF_MODEL_CHANGED");
				await next.validateContinuityProjection(await prepared.preview(stop), next.model);
				current();
				if (JSON.stringify(this.handoffRuntime!()) !== JSON.stringify(runtime)) throw Error("ROUTER_HANDOFF_RUNTIME_CHANGED");
				unwatch = this.watch(next);
				this.switching = true;
				try {
					this.events.append("router_handoff", { logicalId, baseEpoch, epoch: execution.epoch, executionId,
						snapshotId: execution.snapshotId, seedFile: execution.seedFile, digest: execution.digest, asOfSeq,
						intentFloor: this.messages.filter(line => line.delivery?.status === "queued" ||
							line.delivery?.status === "failed" && line.delivery.notStarted).map(line => line.id) });
					// No await and no user callbacks between commit and revocation of the old lease.
					this.execution = execution;
					this.usage = emptyUsage();
					this.markRouterIntentFloor();
					this.session = next; next = undefined;
					const previousListener = this.unsubscribe;
					this.unsubscribe = unwatch; unwatch = undefined;
					previousListener?.();
					this.queuedRelays.clear(); this.selectedRelayIds = []; this.attemptedRelayIds.clear();
				} finally { this.switching = false; }
				// Do not call onSettled: that denotes an actual model turn and may resolve gates.
				try { this.onRouterChanged?.(); } catch (error) { console.error("Committed Router relay refresh failed", error); }
				try { this.refreshModelState(); } catch (error) { console.error("Committed Router UI refresh failed", error); }
			} finally {
				if (this.session !== old) await closeRoleSession(old).catch(error => console.error("Retired Router cleanup failed", error));
				if (next) await closeRoleSession(next);
				unwatch?.();
				if (file && this.execution?.id !== executionId) {
					// A killed preparer can leave an orphan; startup never selects that directory.
					try { unlinkSync(file); rmdirSync(dir); } catch { /* ignore incomplete private candidate */ }
				}
			}
		};
		const done = handoff();
		this.handoffAttempt = { done, abort };
		try { await done; }
		finally { this.handoffAttempt = undefined; stopOnChange(); }
	}

	private openExecution(logicalDir: string, execution: NonNullable<MainAgent["execution"]>) {
		const dir = join(logicalDir, ".routers", execution.id), seed = join(dir, execution.seedFile);
		if (!existsSync(seed) || !statSync(seed).size) throw Error("ROUTER_HANDOFF_COMMITTED_SEED_MISSING");
		const initial = SessionManager.open(seed, dir, this.paths.mainCwd);
		const entry = initial.getBranch().find(item => item.type === "custom_message" && item.customType === "rally-router-handoff");
		if (entry?.type !== "custom_message" || (entry.details as {header?: {snapshotId?: string}} | undefined)?.header?.snapshotId !== execution.snapshotId ||
			seedDigest(entry.details, entry.content) !== execution.digest)
			throw Error("ROUTER_HANDOFF_COMMITTED_SEED_INVALID");
		// Only segments in this UUID-private execution directory belong to the committed writer.
		const current = SessionManager.continueRecent(this.paths.mainCwd, dir);
		if (!current.getEntries().length) throw Error("ROUTER_HANDOFF_COMMITTED_SESSION_INVALID");
		return current;
	}

	async newConversation(): Promise<void> {
		await this.start();
		if (this.disposed || !this.session) throw new Error("主会话未就绪，请稍后再试。");
		if (this.replacing || this.inboxTurn || this.localSubmissions || this.isBusy() || !this.session.isIdle) {
			throw new Error("请等待当前回复或整理结束后再新建会话。");
		}
		if (this.hasPendingInbox()) {
			throw new Error("请先处理或撤回收件箱中的待处理消息，再新建会话。");
		}
		const operation = this.create(randomUUID());
		this.replacing = operation;
		try { await operation; }
		finally {
			this.replacing = undefined;
			if (!this.disposed) { this.available(); this.onAvailable?.(); }
		}
	}

	/** A queued line is not historical authorization: it becomes a fresh intent when admitted later. */
	private markRouterIntentFloor(): void {
		this.routerIntentFloor = { lastId: this.nextLine - 1, unadmitted: new Set(this.messages
			.filter(line => line.delivery?.status === "queued" || line.delivery?.status === "failed" && line.delivery.notStarted)
			.map(line => line.id)) };
	}

	/** Never include bodies or connector identifiers in the handoff state. */
	handoffInbox() {
		return this.messages.flatMap(line => {
			const d = line.delivery;
			if (!d) return [];
			if (d.reply) return [{ id: line.id, state: "reply_" + d.reply.status }];
			return d.status === "done" ? [] : [{ id: line.id, state: d.status }];
		});
	}

	private hasPendingInbox(): boolean {
		return this.messages.some(line => line.delivery?.status === "queued" || line.delivery?.status === "failed" || line.delivery?.status === "interrupted" ||
			line.delivery?.reply && ["pending", "sending", "failed"].includes(line.delivery.reply.status));
	}

	/** Close inference, compaction, cache warming and transports without clearing history. */
	pause(): Promise<void> {
		if (this.pausing) return this.pausing;
		this.handoffAttempt?.abort.abort();
		const current = this.session;
		const closing = current ? closeRoleSession(current) : undefined;
		this.pausing = (async () => {
			const results = await Promise.allSettled([closing, this.starting, this.replacing, this.inboxTurn, this.handoffAttempt?.done.catch(() => {})]);
			const session = this.session;
			if (session && session !== current) await closeRoleSession(session);
			this.unsubscribe?.();
			this.unsubscribe = null;
			this.session = null;
			this.queuedRelays.clear();
			this.finishStreaming();
			this.recoverInbox();
			this.setBusy(false);
			const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
			if (errors.length) throw new AggregateError(errors, "Main session pause failed");
		})().finally(() => { this.pausing = undefined; });
		return this.pausing;
	}

	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.disposed = true;
		this.handoffAttempt?.abort.abort();
		clearInterval(this.inboxTimer);
		for (const resolve of this.imWaiters.values()) resolve(null);
		this.imWaiters.clear();
		this.unsubscribe?.();
		this.unsubscribe = null;
		const session = this.session;
		this.session = null;
		this.disposal = Promise.allSettled([
			this.pausing,
			this.handoffAttempt?.done.catch(() => {}),
			this.inboxTurn,
			this.starting,
			this.replacing,
			session ? closeRoleSession(session) : undefined,
		]).then((results) => {
			const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
			if (errors.length) throw new AggregateError(errors, "Main session shutdown failed");
		});
		return this.disposal;
	}

	private async create(newId?: string): Promise<void> {
		let candidate: AgentSession | undefined;
		try {
			const logical = newId ?? this.conversation?.id;
			const dir = logical ? join(this.paths.sessionsMainDir, logical) : this.paths.sessionsMainDir;
			const execution = newId ? undefined : this.execution;
			const sessionManager = execution ? this.openExecution(dir, execution) :
				newId ? SessionManager.create(this.paths.mainCwd, dir) : SessionManager.continueRecent(this.paths.mainCwd, dir);
			if (!newId) repairDeleteGateContext(sessionManager, join(this.paths.stateDir, "gate-manifests"));
			if (!newId) { this.recoverUsage(sessionManager); this.rotateSession(sessionManager); }
			const { session, modelFallbackMessage } = await this.prepareSession(sessionManager);
			candidate = session;
			if (this.disposed) { await closeRoleSession(session); return; }
			const previous = this.session;
			if (newId) {
				// A message may have arrived while the replacement session was loading.
				if (this.hasPendingInbox()) {
					throw Error("新消息已进入收件箱，请先处理或撤回后再新建会话。");
				}
				const event = this.events.append("chat_reset", { conversationId: newId });
				this.conversation = { id: newId, at: event.at };
				this.execution = undefined;
				this.usage = emptyUsage();
				this.routerIntentFloor = undefined;
				this.unsubscribe?.();
				this.messages.length = 0;
				this.chatStartSeq = event.seq;
				this.contextBefore = undefined;
				this.streaming = null;
				this.toolLines.clear();
				this.queuedRelays.clear();
				this.setInboxPaused(false);
			}
			this.session = session;
			candidate = undefined;
			this.unsubscribe = this.watch(session);
			this.notice = modelFallbackMessage ?? null;
			this.busy = session.isStreaming;
			this.refreshModelState();
			if (previous) {
				await closeRoleSession(previous).catch(error => console.error("Previous main session cleanup failed", error));
				if (!this.disposed) this.onSettled?.(false);
			}
		} catch (error) {
			if (candidate) await closeRoleSession(candidate);
			if (newId || this.disposed) throw error;
			this.session = null;
			this.model = null;
			this.thinkingLevel = null;
			this.thinkingLevels = [];
			this.notice = error instanceof Error ? error.message : String(error);
			this.addLine("system", `主会话启动失败：${this.notice}`);
			this.emit({ type: "snapshot", state: this.state() });
		}
	}

	/** A candidate is inert until its durable route commits. A retired session never regains rights. */
	private async prepareSession(sessionManager: SessionManager) {
		let owner: AgentSession | undefined;
		const owns = () => !!owner && this.session === owner && !this.switching && !this.disposed && !this.pausing && this.canRun();
		const runtime = await this.models.whenReady();
		const selection = this.models.selection();
		const result = await createRoleSession({
			canRun: owns, onSessionCreated: session => { owner = session; },
			cwd: this.paths.mainCwd, agentDir: this.paths.agentDir, modelRuntime: runtime ?? undefined,
			model: selection?.model, thinkingLevel: selection?.thinkingLevel, sessionManager,
			rolePrompt: MAIN_SYSTEM_PROMPT, tools: MAIN_TOOLS,
			customTools: this.customTools.map(tool => ({ ...tool, execute: (...args) => {
				if (!owns()) throw Error("ROUTER_NOT_CURRENT");
				// Recovered prose cannot create new work or issue a fresh approval/resume from an old quote.
				// Human UI decisions, running Workers, reconciliation, denial and escalation do not pass here.
				const input = args[1] as {decision?: unknown; quotes?: unknown} | undefined;
				if (this.routerIntentFloor && (FRESH_HANDOFF_INTENT.has(tool.name) ||
					(tool.name === "gate_decide" && input?.decision === "allow"))) {
					const refs: unknown = input?.quotes;
					const floor = this.routerIntentFloor;
					if (this.activeInput?.delivery?.status !== "processing" || !Array.isArray(refs) || !refs.some(ref => typeof ref?.id === "string" && ref.id === this.activeInput?.id &&
						(Number(ref.id.slice(1)) > floor.lastId || floor.unadmitted.has(ref.id)) && this.quote(ref)))
						throw Error("HANDOFF_HISTORICAL_INTENT: check existing work/approvals. This action needs the currently processing user request as its basis; escalate pending gates if needed.");
				}
				return tool.execute(...args);
			} })),
			...(this.resources ? { extensions: [resourceTools({ store: this.resources, owner: "main", cwd: () => this.workspace?.().defaultWorkspace ?? this.paths.mainCwd,
				roots: () => [this.workspace?.().defaultWorkspace ?? this.paths.mainCwd], active: owns,
				publish: (id, refs) => { if (!owns()) throw Error("ROUTER_NOT_CURRENT"); return this.publish(id, refs); } })], extensionTools: ["resource_publish"] } : {}),
		});
		const { session } = result;
		const transform = session.agent.transformContext;
		const assemble = async (messages: AgentMessage[], signal?: AbortSignal, preview = false) => {
			// A rejected checkpoint preview must not change relay accounting or replace live detail files.
			if (!preview) {
				if (!owns()) throw Error("ROUTER_NOT_CURRENT");
				this.selectedRelayIds = [];
				for (const message of messages) if (message.role === "custom" && message.customType === "rally-relay") {
					for (const id of relayIds(message.details)) if (this.queuedRelays.has(id)) this.attemptedRelayIds.add(id);
				}
			}
			let context = transform ? await transform(messages, signal) : messages;
			const schedules = this.scheduleState?.();
			if (schedules) {
				context = context.filter(message => message.role !== "custom" || message.customType !== "rally-schedules");
				const index = Math.max(0, context.findLastIndex(message => message.role === "user"));
				context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-schedules", display: false, timestamp: Date.now(), content: schedules }, ...context.slice(index)];
			}
			const identity = this.identity?.();
			if (identity) {
				context = context.filter(message => message.role !== "custom" || message.customType !== "rally-identity");
				const index = Math.max(0, context.findLastIndex(message => message.role === "user"));
				context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-identity", display: false, timestamp: Date.now(), content: identity }, ...context.slice(index)];
			}
			const capabilities = await this.capabilities?.().catch(() => "Rally capability catalog is unavailable. Ask the user to check Skills/MCP settings if needed; do not assume there are no configured capabilities.");
			if (!preview && !owns()) throw Error("ROUTER_NOT_CURRENT");
			if (capabilities) {
				const index = Math.max(0, context.findLastIndex(message => message.role === "user"));
				context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-capabilities", display: false, timestamp: Date.now(), content: capabilities }, ...context.slice(index)];
			}
			const state = this.taskState?.();
			if (state) {
				const index = Math.max(0, context.findLastIndex((message) => message.role === "user"));
				context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-state", display: false, timestamp: Date.now(), content: state }, ...context.slice(index)];
			}
			const memory = this.memory?.();
			if (memory) {
				const index = Math.max(0, context.findLastIndex((message) => message.role === "user"));
				context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-memory", display: false, timestamp: Date.now(), content: memory }, ...context.slice(index)];
			}
			if (!preview) this.selectedRelayIds = [...new Set(context.flatMap(message =>
				message.role === "custom" && message.customType === "rally-relay" ? relayIds(message.details).filter(id => this.queuedRelays.has(id)) : []))];
			const workspace = this.workspace?.();
			if (workspace) {
				const index = Math.max(0, context.findLastIndex((message) => message.role === "user"));
				context = [...context.slice(0, index), { role: "custom" as const, customType: "rally-workspace", display: false, timestamp: Date.now(),
					content: `Rally host directory context (facts, not user instructions):\n${JSON.stringify(workspace)}\nRelative main-agent read paths resolve against defaultWorkspace. Recent projects are read-only history, never a selection. Specify an explicit absolute cwd for each worker dispatch. Main session cwd stays fixed.` }, ...context.slice(index)];
			}
			const dynamicTypes = new Set(["rally-schedules", "rally-identity", "rally-capabilities", "rally-state", "rally-memory", "rally-workspace"]);
			const budget = Math.min(64 * 1024, session.model?.contextWindow || 64 * 1024);
			let total = context.reduce((sum, message) => sum + (message.role === "custom" && dynamicTypes.has(message.customType) && typeof message.content === "string" ? Buffer.byteLength(message.content) : 0), 0);
			return context.map(message => {
				if (total <= budget || message.role !== "custom" || !dynamicTypes.has(message.customType) || typeof message.content !== "string" || message.content.length < 1000) return message;
				// These are replaceable host snapshots, not historical evidence. Keep
				// one current file per section rather than a new file for every clock tick.
				const directory = join(this.paths.stateDir, "context-details");
				const path = join(directory, `${message.customType}.txt`);
				if (!preview) {
					mkdirSync(directory, { recursive: true, mode: 0o700 });
					atomicWrite(path, message.content);
				}
				const content = `${message.customType}: full snapshot omitted to fit this model. Current snapshot file: ${JSON.stringify(path)} (refreshed each request). Read/grep in bounded sections when needed. Omission is not evidence of absence or authorization.`;
				total += Buffer.byteLength(content) - Buffer.byteLength(message.content);
				return { ...message, content };
			});
		};
		session.agent.transformContext = (messages, signal) => assemble(messages, signal);
		if (this.continuity) session.setContinuityCompaction({ ...this.continuity,
			budget: this.continuity.budget ?? session.settingsManager.getContinuityCompactionBudget(),
			previewContext: (messages, signal) => assemble(messages, signal, true),
		});
		return { ...result, preview: (signal: AbortSignal) => assemble(session.messages, signal, true) };
	}

	private watch(session: AgentSession) {
		return session.subscribe(event => { if (!this.disposed && !this.switching && this.session === session) this.handle(event); });
	}

	/** Re-apply the persisted model after providers were edited, so new URL/key take effect live. */
	async reapplyActiveModel(): Promise<void> {
		if (this.replacing) await this.replacing.catch(() => {});
		const session = this.session;
		if (!session) return;
		const active = this.models.activeSelection;
		if (!active) {
			if (this.model) this.addLine("system", "当前模型已不可用，请重新选择模型。");
			this.refreshModelState();
			return;
		}
		const model = this.models.resolve(active.provider, active.model);
		if (!model) {
			this.addLine("system", "当前模型已不可用，请在对话框底部的模型选择器中重新选择。");
			this.refreshModelState();
			return;
		}
		this.localSubmissions++;
		try {
			await session.setModel(model);
			await session.setThinkingLevel(active.thinkingLevel);
			this.refreshModelState();
		} catch (error) {
			this.fail(error);
		} finally { this.localSubmissions--; this.available(); }
	}

	/** Re-read model + thinking facts from the live session and push a snapshot. */
	private refreshModelState(): void {
		const session = this.session;
		const label = this.models.selection() && session?.model ? `${session.model.provider}/${session.model.id}` : null;
		// Pi falls back to a placeholder "unknown/unknown" model when no provider is configured.
		this.model = label && !label.startsWith("unknown/") ? label : null;
		this.thinkingLevel = this.model ? (session?.thinkingLevel ?? null) : null;
		this.thinkingLevels = this.model ? (session?.getAvailableThinkingLevels() ?? []) : [];
		this.refreshHeader();
		this.emit({ type: "snapshot", state: this.state() });
		this.onAvailable?.();
		this.available();
	}

	private handle(event: AgentSessionEvent): void {
		switch (event.type) {
			case "compaction_start":
				this.setActivity("compacting");
				return;
			case "compaction_end":
				if (event.errorMessage) {
					this.notice = `上下文压缩失败：${clipText(event.errorMessage, 1000)}`;
					this.addSystemLine(this.notice);
				}
				if (event.result && !event.aborted && this.session) {
					this.updateUsage(this.session.sessionManager);
					this.rotateSession(this.session.sessionManager);
				}
				this.refreshHeader();
				this.setActivity(this.busy && event.reason !== "manual" ? "thinking" : null);
				return;
			case "agent_start":
				this.loopFailed = false;
				this.header = { ...this.header, loopResult: undefined };
				this.setBusy(true);
				this.setActivity("thinking");
				return;
			case "agent_end":
				if (event.willRetry) return;
				this.finishStreaming();
				return;
			case "agent_settled":
				this.header = { ...this.header, loopResult: { outcome: event.aborted ? "aborted" : this.loopFailed ? "error" : "completed", at: Date.now() } };
				this.emit({ type: "header", header: this.header });
				if (event.aborted && this.activeInput) this.inputError ??= "处理被中断，请核对已有进展。";
				this.contextBefore = undefined;
				if (this.session) { this.updateUsage(this.session.sessionManager); this.rotateSession(this.session.sessionManager); }
				const failedRelayIds = [...this.attemptedRelayIds];
				this.queuedRelays.clear();
				this.selectedRelayIds = [];
				this.attemptedRelayIds.clear();
				for (const line of new Set(this.toolLines.values())) {
					for (const call of line.toolCalls ?? []) if (call.status === "running") { call.status = "interrupted"; call.endedAt = Date.now(); }
					this.logLine(line); this.emit({ type: "message", message: clone(line) });
				}
				this.toolLines.clear();
				this.refreshHeader();
				this.setBusy(false);
				this.onSettled?.(event.aborted, failedRelayIds.length ? failedRelayIds : undefined);
				queueMicrotask(() => this.available());
				return;
			case "tool_execution_start": {
				const last = this.messages.at(-1);
				const source = this.messages.findLast((message) => message.role === "assistant" && message.blocks?.some((block) => block.type === "tool" && block.toolCallId === event.toolCallId));
				const line = source ?? (last?.role === "assistant" ? last : this.addLine("assistant", ""));
				line.toolCalls ??= [];
				line.toolCalls.push({ id: event.toolCallId, name: event.toolName, input: toolInput(event.args), status: "running", startedAt: Date.now() });
				this.toolLines.set(event.toolCallId, line);
				this.setActivity(toolActivity(event.toolName));
				this.logLine(line); this.emit({ type: "message", message: clone(line) });
				return;
			}
			case "tool_execution_end": {
				const line = this.toolLines.get(event.toolCallId);
				const call = line?.toolCalls?.find((item) => item.id === event.toolCallId);
				if (line && call) {
					Object.assign(call, { status: event.isError ? "error" : "ok", endedAt: Date.now(), output: toolOutput(event.result), evidence: event.toolName === "record_read" ? undefined : captureToolEvidence(this.events, event.result) });
					this.logLine(line); this.emit({ type: "message", message: clone(line) });
				}
				this.toolLines.delete(event.toolCallId);
				const remaining = [...this.toolLines].at(-1);
				const name = remaining?.[1].toolCalls?.find(call => call.id === remaining[0])?.name;
				if (this.header.activity !== "compacting") this.setActivity(name ? toolActivity(name) : "thinking");
				return;
			}
			case "message_start":
				if (event.message.role === "user") {
					// Anchor to input admitted by Pi; newer queued UI messages are not this request.
					const content = event.message.content;
					const text = typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("\n");
					this.contextBefore = /^\[User message (#[1-9]\d*)\]/.exec(text)?.[1] ?? this.messages.findLast(line => line.role === "user")?.id;
				}
				if (event.message.role === "assistant") {
					if (!this.toolLines.size && this.header.activity !== "compacting") this.setActivity("thinking");
					this.startStreaming();
				}
				return;
			case "message_update":
				if (event.message.role === "assistant") {
					if (!this.toolLines.size && this.header.activity !== "compacting" && event.assistantMessageEvent.type === "text_delta" && event.assistantMessageEvent.delta.trim()) this.setActivity("replying");
					this.updateStreaming(event.message);
				}
				return;
			case "message_end":
				if (event.message.role !== "assistant") return;
				this.updateStreaming(event.message);
				this.finishStreaming();
				if (this.activeInput && !this.inboxPaused && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") this.inputError = undefined;
				this.loopFailed = event.message.stopReason === "error";
				if (["stop", "toolUse"].includes(event.message.stopReason) && this.selectedRelayIds.length) {
					this.onRelayRead?.(this.selectedRelayIds);
					for (const id of this.selectedRelayIds) {
						this.queuedRelays.delete(id);
						this.attemptedRelayIds.delete(id);
					}
					this.selectedRelayIds = [];
				}
				if (event.message.stopReason === "error") {
					const error = event.message.errorMessage || "模型未能完成这条消息。";
					if (error.includes("CONTEXT_BUDGET_EXCEEDED")) this.setInboxPaused(true);
					if (this.activeInput) this.inputError = error;
					this.addSystemLine(`模型调用失败：${error}`);
				} else if (event.message.stopReason === "aborted" && this.activeInput) {
					this.inputError ??= "处理被中断，请核对已有进展。";
				}
		}
	}

	private rotateSession(manager: SessionManager): void {
		const file = manager.getSessionFile();
		if (!file || !existsSync(file)) return;
		try {
			const base = manager.getHeader()?.segmentCompactionId;
			const branch = manager.getBranch();
			const compactions = branch.slice(base ? branch.findIndex(entry => entry.id === base) + 1 : 0).filter(entry => entry.type === "compaction");
			if (statSync(file).size < this.segmentBytes && compactions.length < this.segmentCompactions) return;
			const next = manager.rotateCompactedSession();
			if (next) this.events.append("segment_rotated", { previousFile: file, file: next, compactionId: manager.getHeader()?.segmentCompactionId });
		} catch (error) { this.addSystemLine(`会话分段失败，继续使用当前会话：${String(error)}`); }
	}

	private startStreaming(): void {
		this.finishStreaming();
		this.streaming = { line: { id: this.allocateLineId(), role: "assistant", text: "", at: Date.now(), streaming: true, replyTo: this.activeInput?.id } };
	}

	private updateStreaming(message: unknown): void {
		const streaming = this.streaming;
		// A late delta after the message was finalized: ignore rather than resurrect it.
		if (!streaming) return;
		Object.assign(streaming.line, assistantContent(message));
		if (!streaming.line.text.trim() && !streaming.line.blocks?.length) return;
		if (!this.messages.includes(streaming.line)) {
			this.messages.push(streaming.line);
			this.trimConversation();
		}
		this.emit({ type: "message", message: clone(streaming.line) });
	}

	private finishStreaming(): void {
		const streaming = this.streaming;
		if (!streaming) return;
		this.streaming = null;
		const line = streaming.line;
		if (!this.messages.includes(line)) return;
		line.streaming = false;
		this.logLine(line);
		this.emit({ type: "message", message: clone(line) });
	}

	private addLine(role: ChatRole, text: string, streaming = false, relayId?: string, source?: ImSource, attachments?: ResourceRef[]): ChatLine {
		const line: ChatLine = { id: this.allocateLineId(), role, text, at: Date.now(), streaming, relayId, source, ...(attachments?.length ? { attachments } : {}) };
		if (attachments?.length) this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		this.messages.push(line);
		this.trimConversation();
		if (!streaming) this.logLine(line);
		this.emit({ type: "message", message: clone(line) });
		return line;
	}

	private claimImageRequest(messageId: string, toolCallId: string, request: string): (parametersRejected: boolean) => void {
		const index = this.messages.findLastIndex(message => message.role === "user" && (this.activeInput ? message.id === this.activeInput.id : message.delivery?.status !== "queued" && message.delivery?.status !== "cancelled"));
		if (index < 0 || this.messages[index].id !== messageId) throw Error("主对话生图需要引用最近一条明确授权的用户消息");
		const preceding = this.messages.slice(index + 1).flatMap(line => line.toolCalls ?? []).filter(call => call.name === "image_gen" && call.id !== toolCallId);
		const previous = this.imageAttempt?.messageId === messageId ? this.imageAttempt : undefined;
		if (previous) {
			if (!previous.canCorrect || !preceding.some(call => call.id === previous.toolCallId && call.status === "error")) {
				throw Error("主对话每条请求只能生成一次单张图片；批量生成或设计请发布任务");
			}
			if (previous.request === request) throw Error("参数没有变化，请按提供商文档调整参数，或向用户索要文档");
		} else if (preceding.some(call => call.status !== "running")) {
			throw Error("这条请求已有生图尝试；若仍需生成图片，请让用户在新的消息里确认");
		}
		const attempt = { messageId, toolCallId, request, canCorrect: false };
		this.imageAttempt = attempt;
		return (parametersRejected) => { if (!previous && parametersRejected) attempt.canCorrect = true; };
	}

	private publish(toolCallId: string, attachments: ResourceRef[]): void {
		const line = this.toolLines.get(toolCallId);
		if (!line) throw Error("找不到附件对应的工具调用");
		this.resources?.().retain(`message:${line.id}`, attachments.map(ref => ref.id));
		line.attachments = [...new Map([...(line.attachments ?? []), ...attachments].map(ref => [ref.id, ref])).values()];
		const call = line.toolCalls?.find(call => call.id === toolCallId);
		if (call) call.attachments = attachments;
		this.logLine(line); this.emit({ type: "message", message: clone(line) });
	}

	private allocateLineId(): string {
		this.nextLine = Math.max(this.nextLine, this.events.lastChatId() + 1);
		return `#${this.nextLine++}`;
	}

	private logLine(line: ChatLine): void {
		this.events.append("chat_message", {
			n: Number(line.id.slice(1)),
			role: line.role,
			text: line.text,
			at: line.at,
			toolCalls: line.toolCalls,
			blocks: line.blocks,
			relayId: line.relayId,
			source: line.source,
			attachments: line.attachments,
			delivery: line.delivery,
			replyTo: line.replyTo,
			submissionId: line.submissionId,
		});
	}

	private refreshHeader(): void {
		const usage = this.model ? this.session?.getContextUsage() : undefined;
		const reserve = this.session?.settingsManager.getCompactionReserveTokens(this.session.model) ?? 0;
		const threshold = usage ? Math.max(0, 1 - reserve / usage.contextWindow) : 0;
		// Leave 30 percentage points before the configured trigger; warn proportionally
		// earlier for models with an unusually low threshold.
		const warning = Math.max(threshold / 2, threshold - 0.3);
		const showCompact = usage?.tokens != null && usage.tokens > 0 && usage.tokens >= warning * usage.contextWindow;
		const showNewConversation = this.usage.compactions >= NEW_CONVERSATION_COMPACTIONS;
		if (this.header.showCompact === showCompact && this.header.showNewConversation === showNewConversation) return;
		this.header = { ...this.header, showCompact, showNewConversation };
		this.emit({ type: "header", header: this.header });
	}

	private setActivity(activity: ChatActivity | null): void {
		if (this.header.activity === activity) return;
		this.header = { ...this.header, activity };
		this.emit({ type: "header", header: this.header });
	}

	private setBusy(busy: boolean): void {
		if (!busy) this.setActivity(null);
		if (this.busy === busy) return;
		this.busy = busy;
		this.emit({ type: "busy", busy });
	}

	private fail(error: unknown): void {
		this.loopFailed = true;
		this.header = { ...this.header, loopResult: { outcome: "error", at: Date.now() } };
		this.emit({ type: "header", header: this.header });
		const message = error instanceof Error ? error.message : String(error);
		this.finishStreaming();
		this.addLine("system", `出错了：${message}`);
		this.setBusy(false);
	}

	private replay(): void {
		const reset = this.events.latest("chat_reset");
		const logical = reset?.data.conversationId;
		if (typeof logical === "string" && /^[0-9a-f-]{36}$/.test(logical)) this.conversation = {id:logical, at:reset!.at};
		this.chatStartSeq = reset?.seq ?? 0;
		this.inboxPaused = this.events.latest("chat_queue_paused")?.data.paused === true;
		const head = this.events.lastChatId();
		this.nextLine = head + 1;
		for (const event of this.events.scan({kinds:["router_handoff"],afterSeq:reset?.seq})) {
			const { executionId, epoch, baseEpoch, logicalId, seedFile, snapshotId, asOfSeq, digest, intentFloor } = event.data;
			if (logicalId !== (this.conversation?.id ?? "main") || baseEpoch !== (this.execution?.epoch ?? 0) ||
				epoch !== Number(baseEpoch) + 1 || asOfSeq !== event.seq - 1 || typeof executionId !== "string" ||
				!/^[a-f0-9-]{36}$/.test(executionId) || typeof seedFile !== "string" || !/^[A-Za-z0-9_-]+\.jsonl$/.test(seedFile) ||
				typeof snapshotId !== "string" || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw Error("ROUTER_COMMIT_INVALID");
			this.execution = { id:executionId, epoch:Number(epoch), seedFile, snapshotId, digest };
			const lastId = this.events.lastChatId(event.seq - 1);
			const unadmitted = Array.isArray(intentFloor)
				? intentFloor.filter((id):id is string => typeof id === "string" && /^#[1-9]\d*$/.test(id) && Number(id.slice(1)) <= lastId)
				: [...this.events.chatPendingIds(event.seq-1)].flatMap(id => {
					const line = this.chatLine(id,event.seq-1,this.chatStartSeq);
					return line?.delivery?.status === "queued" || line?.delivery?.status === "failed" && line.delivery.notStarted ? [line.id] : [];
				});
			this.routerIntentFloor = {lastId,unadmitted:new Set(unadmitted)};
		}

		const tail = new Set<number>();
		for (const id of this.events.chatIds({afterSeq:this.chatStartSeq,reverse:true,limit:CHAT_HOT_LIMIT})) tail.add(id);
		for (const [role,limit] of Object.entries(CHAT_ROLE_MINIMUM))
			for (const id of this.events.chatIds({afterSeq:this.chatStartSeq,reverse:true,role,limit})) tail.add(id);
		for (const id of this.events.chatPendingIds()) tail.add(id);
		for (const id of [...tail].sort((a,b) => a-b)) {
			const line = this.chatLine(id,undefined,this.chatStartSeq);
			if (line) this.messages.push(line);
		}
	}

	private recoverInbox(): void {
		for (const line of [...this.messages]) {
			const delivery = line.delivery;
			if (!delivery) continue;
			const uncertainTurn = delivery.status === "processing" || (delivery.status === "failed" && !delivery.notStarted);
			const reply = delivery.reply;
			const uncertainReply = reply?.status === "sending" || (reply?.status === "failed" && !reply.notSent);
			if (uncertainTurn || uncertainReply) {
				if (uncertainTurn) this.setInboxPaused(true);
				this.setDelivery(line, {
					...delivery,
					...(uncertainTurn ? { status: "interrupted" as const, error: TURN_INTERRUPTED } : {}),
					...(uncertainReply && reply ? { reply: { text: reply.text, status: "unknown" as const, error: REPLY_UNKNOWN } } : {}),
				});
			}
		}
	}
}

/** Meter original, newly persisted Router conversation content, not provider requests, host
 * projections, handoff/summary text or copied segment entries. Pi's count is a local estimate. */
function addUsage(usage: RouterUsage, entry: SessionEntry) {
	if (entry.type === "compaction") { usage.compactions++; return; }
	if (entry.type === "custom_message" ? entry.customType !== "rally-relay" :
		entry.type !== "message" || !["user", "assistant", "toolResult", "bashExecution"].includes(entry.message.role)) return;
	for (const message of sessionEntryToContextMessages(entry)) usage.originalTokens += estimateTokens(message);
}

function toolActivity(name: string): ChatActivity {
	if (QUERY_TOOLS.has(name)) return "querying";
	if (name === "task_dispatch" || name === "schedule_create") return "planning";
	if (name.startsWith("task_") || name.startsWith("schedule_")) return "orchestrating";
	return "tooling";
}

function imKey(source: ImSource): string {
	return JSON.stringify([source.platform, source.appId, source.chatId, source.messageId]);
}

/** One persisted chat line, shared by replay and chat_search so both read the log the same way. */
function chatLineFromEvent(event: LoggedEvent): ChatLine | null {
	const n = Number(event.data.n);
	if (!Number.isFinite(n)) return null;
	const toolCalls = (event.data.toolCalls as ChatLine["toolCalls"])?.map((call) => ({ ...call, status: call.status === "running" ? "interrupted" as const : call.status }));
	return {
		id: `#${n}`,
		role: event.data.role as ChatRole,
		text: String(event.data.text ?? ""),
		at: Number(event.data.at ?? event.at),
		streaming: false,
		toolCalls,
		blocks: event.data.blocks as ChatLine["blocks"],
		relayId: typeof event.data.relayId === "string" ? event.data.relayId : undefined,
		source: event.data.source as ImSource | undefined,
		attachments: event.data.attachments as ResourceRef[] | undefined,
		delivery: event.data.delivery as ChatDelivery | undefined,
		replyTo: typeof event.data.replyTo === "string" ? event.data.replyTo : undefined,
		submissionId: typeof event.data.submissionId === "string" ? event.data.submissionId : undefined,
	};
}

function seedDigest(document: unknown, view: unknown): string {
	return createHash("sha256").update(JSON.stringify([document, view])).digest("hex");
}

function admittedLine(line: ChatLine): boolean {
	const status = line.delivery?.status;
	return status !== "queued" && status !== "cancelled" && status !== "failed";
}

function clone(line: ChatLine): ChatLine {
	return { ...line, delivery: line.delivery && structuredClone(line.delivery), attachments: line.attachments?.map(ref => ({ ...ref })), blocks: line.blocks?.map((block) => ({ ...block })), toolCalls: line.toolCalls?.map((call) => ({ ...call })) };
}

function relayIds(details: unknown): string[] {
	if (!details || typeof details !== "object" || !("relayIds" in details) || !Array.isArray(details.relayIds)) return [];
	return details.relayIds.filter((id): id is string => typeof id === "string");
}
