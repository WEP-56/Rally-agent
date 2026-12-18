// Renderer-side mirror of the main conversation. Main owns the truth; this only applies pushed updates.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatLine, ChatPage, ChatState } from "../../shared/ipc";
import { IpcChannel } from "../../shared/ipc";
import { applyChat } from "../../shared/cloud-state";
import { cloudRead } from "./cloud-cache";

const ARCHIVE_WINDOW = 240; // Six explicit backscroll pages; the host is the durable copy.
const EMPTY: ChatState = {
	messages: [],
	header: { activity: null, showCompact: false, showNewConversation: false },
	busy: false,
	model: null,
	thinkingLevel: null,
	thinkingLevels: [],
	notice: null,
};

export interface ChatController {
	inboxPaused?: boolean;
	inactivity?: ChatState["inactivity"];
	messages: ChatLine[];
	moreHistory: boolean;
	loadHistory(): Promise<void>;
	clearHistory?: () => void;
	header: ChatState["header"];
	conversation?: ChatState["conversation"];
	busy: boolean;
	model: string | null;
	thinkingLevel: string | null;
	thinkingLevels: string[];
	notice: string | null;
	send(text: string, attachments?: string[]): Promise<void>;
	abort(): void;
	reset(): Promise<boolean>;
	newConversation(): Promise<void>;
}

export function useChat(): ChatController {
	const [state, setState] = useState<ChatState>(() => cloudRead<ChatState>(IpcChannel.chatState) ?? EMPTY);

	useEffect(() => {
		let alive = true;
		let snapshotReceived = false;
		const unsubscribe = window.rally.chat.onEvent((event) => {
			if (event.type === "snapshot") snapshotReceived = true;
			if (alive) setState((current) => applyChat(current, event));
		});
		void window.rally.chat
			.getState()
			.then((snapshot) => {
				if (alive && !snapshotReceived) setState(snapshot);
			})
			.catch(() => {});
		return () => {
			alive = false;
			unsubscribe();
		};
	}, []);

	const logical = state.conversation?.id ?? "main";
	const [older, setOlder] = useState<ChatPage>();
	const loading = useRef(false);
	const currentLogical = useRef(logical);
	currentLogical.current = logical;
	const history = older?.conversationId === logical ? older : undefined;
	const before = history ? history.next : state.historyBefore;
	const loadHistory = useCallback(async () => {
		if (!before || loading.current) return;
		loading.current = true;
		try {
			const page = await window.rally.chat.history({ conversationId: logical, before });
			if (currentLogical.current !== page.conversationId) return;
			setOlder((previous) => ({
				...page,
				messages: [...page.messages, ...(previous?.conversationId === logical ? previous.messages : [])].slice(
					0,
					ARCHIVE_WINDOW,
				),
			}));
		} finally {
			loading.current = false;
		}
	}, [before, logical]);
	const clearHistory = useCallback(() => setOlder(undefined), []);
	const messages = history
		? [...new Map([...history.messages, ...state.messages].map((line) => [line.id, line])).values()].sort(
				(a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)),
			)
		: state.messages;

	// The backend records failures as system lines, so these only guard IPC transport errors.
	const send = useCallback((text: string, attachments?: string[]) => {
		return window.rally.chat.send(text, attachments);
	}, []);
	const abort = useCallback(() => {
		void window.rally.chat.abort().catch((error: unknown) => console.error("chat.abort failed", error));
	}, []);
	const reset = useCallback(() => {
		return window.rally.chat.reset();
	}, []);

	return {
		...state,
		messages,
		moreHistory: !!before,
		loadHistory,
		clearHistory: history ? clearHistory : undefined,
		send,
		abort,
		reset,
		newConversation: window.rally.chat.newConversation,
	};
}
