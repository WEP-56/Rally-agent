import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@rally/ai";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { ModelStore } from "../../../../src/main/model-store.ts";
import { ensureRallyDirs, resolveRallyPaths } from "../../../../src/main/paths.ts";
import { EventLog } from "../../../../src/main/supervisor/event-log.ts";
import { Relay } from "../../../../src/main/supervisor/relay.ts";
import { TaskStore } from "../../../../src/main/supervisor/task-store.ts";
import { contextContinuity } from "../../../../src/main/supervisor/context-coach.ts";
import { MainAgent } from "../../../../src/main/supervisor/main-agent.ts";
import { defaultModel } from "../../../../src/shared/models.ts";
import { createHarness, getMessageText } from "./harness.ts";

const clean: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); vi.unstubAllEnvs(); });

async function host(withRelay = false) {
	vi.stubEnv("PI_OFFLINE","1");
	const provider = "router-switch-test", harness = await createHarness({provider,models:[{id:"mock",contextWindow:32768,maxTokens:2048}]});
	clean.push(() => harness.cleanup());
	const paths = resolveRallyPaths(join(harness.tempDir,"rally")); ensureRallyDirs(paths);
	writeFileSync(join(paths.agentDir,"settings.json"), JSON.stringify({compaction:{enabled:false},retry:{enabled:false}}));
	const models = new ModelStore(paths.modelsFile);
	await models.save([{id:provider,name:"Offline",protocol:"messages",baseUrl:"http://localhost:0",apiKey:"faux",models:[defaultModel("mock")]}]);
	(await models.whenReady())!.registerProvider(provider,{api:harness.faux.api,apiKey:"fixture",baseUrl:"http://localhost:0",models:harness.models.map(m=>({...m,type:"chat" as const}))});
	models.setActive({provider,model:"mock",thinkingLevel:"off"});
	const events = new EventLog(paths.eventsFile); clean.push(() => events.close());
	const store = new TaskStore(events,paths.workspaceDir,() => {});
	const continuity = contextContinuity({models,events,tasks:store,cwd:paths.mainCwd,agentDir:paths.agentDir,canRun:()=>true});
	const sideEffect = vi.fn(async () => ({content:[{type:"text" as const,text:"ok"}],details:{}}));
	const schedules: {id:string;state:string}[] = [];
	let relay: Relay | undefined;
	const main = new MainAgent(paths,events,()=>{},{
		models,continuity,customTools:[{name:"test_effect",label:"Fixture",description:"record a local fixture counter",parameters:Type.Object({}),execute:sideEffect},
			...["task_dispatch","task_update","schedule_create","schedule_update","task_resume","task_approve","task_steer","task_answer","task_cancel","gate_decide"].map(name=>({name,label:name,description:"record a local fixture creation",parameters:Type.Object({quotes:Type.Array(Type.Object({id:Type.String()})),decision:Type.Optional(Type.String())}),execute:sideEffect}))],
		handoffRuntime:()=>({tasks:[],jobs:[],operations:[],gates:[],schedules,inbox:main.handoffInbox(),relays:relay?.handoffState() ?? []}),
		onRouterChanged:()=>relay?.routerChanged(), onAvailable:()=>relay?.available(),
		onRelayRead:ids=>relay?.consumed(ids), onSettled:(aborted,ids)=>relay?.settled(aborted,ids),
		beforeUserTurn:()=>relay?.prepareUserTurn() ?? Promise.resolve(),
	}); clean.push(()=>main.dispose());
	const send = async (input:string, reply:string, check?:(text:string)=>void) => {
		harness.setResponses([ctx=>{check?.(ctx.messages.map(getMessageText).join("\n"));return fauxAssistantMessage(reply);}]);
		await main.send(input);
		await vi.waitFor(()=>expect(main.state().messages.findLast(l=>l.role==="user"&&l.text===input)?.delivery?.status).toBe("done"));
	};
	const coachReply = () => harness.setResponses([ctx=>{
		const user = ctx.messages.findLast(m=>m.role==="user")!;
		const page = JSON.parse(getMessageText(user));
		const refs = [...new Set<string>([...page.protectedRefs,...page.evidence.filter((s:{role:string})=>s.role==="user").map((s:{ref:string})=>s.ref)])];
		return fauxAssistantMessage(JSON.stringify({reviewed:page.requiredReview,sections:{focus:[],requirements:[{text:"仅交付草稿，不要发送",refs}],decisions:[],open:[],lookup:[],state:[]}}));
	}]);
	await main.start();
	if(withRelay){relay=new Relay(main,events,store); relay.start(); clean.push(()=>relay?.dispose());}
	const session = () => (main as unknown as {session:AgentSession}).session;
	return {main,events,paths,store,harness,session,sideEffect,send,coachReply,continuity,schedules,relay};
}

it("really changes the Pi session, fences its retired callbacks and tools, and preserves the next reply's constraints",async()=>{
	const {main,session,events,sideEffect,send,coachReply,harness} = await host();
	await main.newConversation(); const logical = main.state().conversation!.id;
	await send("仅交付草稿，不要发送","知道了。");
	const before = main.state().messages, old = session(), oldId = old.sessionManager.getSessionId();
	const oldTool = old.agent.state.tools.find(t=>t.name==="test_effect")!;
	const delayed = (main as unknown as {watch(s:AgentSession):()=>void}).watch;
	const listen = vi.spyOn(old,"subscribe");
	const detach = delayed.call(main, old);
	const staleListener = listen.mock.calls.at(-1)![0];
	detach(); listen.mockRestore();
	coachReply(); await main.handoff();
	expect(session().sessionManager.getSessionId()).not.toBe(oldId);
	expect(events.ofKind("router_handoff")).toHaveLength(1);
	expect(main.state().conversation?.id).toBe(logical);
	expect(main.state().messages).toEqual(before);
	expect(main.quote({id:before[0].id})?.text).toBe("仅交付草稿，不要发送");
	staleListener({type:"agent_start"});
	expect(main.isBusy()).toBe(false);
	await expect(async()=>await oldTool.execute("late",{},new AbortController().signal)).rejects.toThrow(/ROUTER_NOT_CURRENT|停止|保护/);
	for (const name of ["task_dispatch","task_update","schedule_create","schedule_update","task_resume","task_approve","task_steer","task_answer","task_cancel","gate_decide"]) {
		const create = session().agent.state.tools.find(t=>t.name===name)!;
		await expect(async()=>await create.execute("dup-"+name,{quotes:[{id:before[0].id}],...(name==="gate_decide"?{decision:"allow"}:{})},new AbortController().signal)).rejects.toThrow(/HANDOFF_HISTORICAL_INTENT/);
	}
	expect(sideEffect).not.toHaveBeenCalled();
	await send("说说下一步。","核对草稿。",text=>{
		expect(text).toContain("仅交付草稿，不要发送");expect(text).toContain("接续位置");expect(text).toContain("说说下一步。");
	});
	expect(main.state().messages.filter(l=>l.role==="assistant").map(l=>l.text)).toEqual(["知道了。","核对草稿。"]);
	const fresh = main.state().messages.findLast(l=>l.role==="user")!;
	const create=session().agent.state.tools.find(t=>t.name==="task_dispatch")!;
	await expect(async()=>await create.execute("past-fresh",{quotes:[{id:fresh.id}]},new AbortController().signal)).rejects.toThrow("HANDOFF_HISTORICAL_INTENT");
	harness.setResponses([ctx=>{
		const latest=getMessageText(ctx.messages.findLast(m=>m.role==="user")!);
		const id=/^\[User message (#[0-9]+)\]/.exec(latest)![1];
		return fauxAssistantMessage(fauxToolCall("task_dispatch",{quotes:[{id}]}),{stopReason:"toolUse"});
	},fauxAssistantMessage("已按新要求处理。")]);
	await main.send("用这个新要求开一个独立的本地测试任务。");
	await vi.waitFor(()=>expect(main.state().messages.at(-1)?.text).toBe("已按新要求处理。"));
	expect(sideEffect).toHaveBeenCalledTimes(1);

});

it("keeps the old writer serving during reconstruction and rejects the stale candidate on a user correction",async()=>{
	const {main,events,session,send,continuity} = await host();
	await send("第一版要求","已记下。");
	const old = session(), rebuild = continuity.rebuild!;
	let entered!:()=>void, finish!:()=>void;
	const started = new Promise<void>(r=>{entered=r;}), barrier=new Promise<void>(r=>{finish=r;});
	continuity.rebuild=async request=>{entered();await barrier;request.signal.throwIfAborted();return rebuild(request);};
	const pending = main.handoff();
	await started;
	try {await send("改为先停下。","已停止。");} finally {finish();}
	await expect(pending).rejects.toThrow(/STALE/);
	expect(events.ofKind("router_handoff")).toHaveLength(0);expect(session()).toBe(old);
	expect(main.state().messages.filter(l=>l.text==="已停止。")).toHaveLength(1);
});

it("leaves the previous Router unchanged when the final projection exceeds the real model budget",async()=>{
	const {main,events,session,send,coachReply,schedules} = await host();
	await send("仅交付草稿，不要发送","已记下。");
	const previous = session();
	// Coach output is tiny. The host facts in the candidate still count against the total.
	for(let n=0;n<8000;n++) schedules.push({id:"S-"+n,state:"enabled:123"});
	coachReply(); await expect(main.handoff()).rejects.toThrow(/CONTINUITY_BUDGET/);
	expect(events.ofKind("router_handoff")).toHaveLength(0);expect(session()).toBe(previous);
});

it("restages an already-submitted notice on the new Router without an extra turn or early ACK",async()=>{
	const {main,events,session,relay,send,coachReply}=await host(true);
	await send("仅交付草稿，不要发送","收到。");
	relay!.notice("handoff-notice-ba1","fixture:1");
	await vi.waitFor(()=>expect(session().getPendingCustomMessages()).toHaveLength(1));
	const count=main.state().messages.length;
	coachReply();await main.handoff();
	await vi.waitFor(()=>expect(session().getPendingCustomMessages()).toHaveLength(1));
	expect(events.ofKind("relay_delivered")).toHaveLength(0);
	expect(main.state().messages).toHaveLength(count);
	await send("检查进度","已核对。",text=>expect(text.match(/handoff-notice-ba1/g)).toHaveLength(1));
	expect(events.ofKind("relay_delivered")).toHaveLength(1);
});

it("keeps a user-initiated stop effective during candidate generation",async()=>{
	const {main,events,session,send,continuity}=await host();
	await send("只写草稿","好。");
	const old=session();const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
	continuity.rebuild=async request=>{started.resolve();await release.promise;request.signal.throwIfAborted();throw Error("expected cancelled rebuild");};
	const attempting=main.handoff();await started.promise;
	try{await main.abort();}finally{release.resolve();}
	await expect(attempting).rejects.toThrow();expect(session()).toBe(old);
	expect(main.state().inboxPaused).toBe(true);expect(events.ofKind("router_handoff")).toHaveLength(0);
});
