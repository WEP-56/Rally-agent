import { describe, expect, it } from "vitest";
import type { ContinuityCompactionHost, ContinuityDraft } from "../../src/index.ts";
import { buildRouterHandoff, renderRouterHandoff } from "../../../../src/main/supervisor/router-handoff-document.ts";

const ref = "chat:3:0:" + "6".repeat(64);
const prior = "chat:1:0:" + "5".repeat(64);
const original = "草稿".repeat(1500);
function fixture() {
	const evidence = [
		{ ref, text: original, role: "user" },
		{ ref: prior, text: "只交本地文件", role: "user" },
	];
	const snap = { through: 4, revision: "r:4", requiredSources: [evidence[0]], evidence };
	const coverage = { since: 1, through: 4, batches: [{ units: 2, digest: "b".repeat(64) }], reviewed: 2 };
	const draft: ContinuityDraft & { coverage: typeof coverage; runtime?: unknown } = {
		coverage,
		sections: {
			focus: [{ text: "接续本地草稿", refs: [prior] }],
			requirements: [{ text: "不要发送", refs: [ref] }],
			state: [],
			decisions: [],
			open: [],
			lookup: [],
		},
		runtime: { gates: [{ id: "invented-approval", state: "approved" }] },
	};
	const host: ContinuityCompactionHost = { readSnapshot: () => snap, rebuild: async () => draft };
	const input = {
		logicalId: "main",
		baseEpoch: 1,
		asOfSeq: 4,
		since: 0,
		continuity: host,
		verifiedRefs: [prior],
		signal: new AbortController().signal,
		budget: { summary: 256, index: 128 },
		runtime: {
			tasks: [{ id: "T1", runId: "R1", state: "working" }],
			gates: [{ id: "G1", taskId: "T1", state: "pending" }],
			operations: [{ id: "O1", state: "unknown", taskId: "T1", runId: "R1", args: "sensitive-args" }],
			inbox: [{ id: "#4", state: "queued", body: "withdrawn-body" }],
			relays: [],
			schedules: [],
		},
	};
	return { draft, input, snap };
}

describe("Router Handoff evidence and read-only seed", () => {
	it("carries host facts + exact sources once, without mutable inbox payloads or model-supplied authority", async () => {
		const { input } = fixture();
		const doc = await buildRouterHandoff(input);
		const view = renderRouterHandoff(doc);
		expect(doc.header).toMatchObject({ logicalId: "main", baseEpoch: 1, asOfSeq: 4, coveredSince: 1 });
		expect(doc.checks.verifiedRefs).toContain(ref);
		expect(doc.sourceMap[doc.originals[0].ref]).toBe(ref);
		expect(doc.originals[0].text).toBe(original);
		expect(view.split(original)).toHaveLength(2);
		expect(view).toContain('"state":"unknown"');
		expect(view).toContain("不要重派");
		expect(JSON.stringify(doc)).not.toMatch(/invented-approval|sensitive-args|withdrawn-body/);
	});
	it("bounds closed receipts only in the prompt, never hides an older unknown or changes the manifest", async () => {
		const { input } = fixture();
		for (let i = 0; i < 80; i++)
			input.runtime.operations.push({
				id: "settled-" + i,
				taskId: "T1",
				runId: "R1",
				state: "succeeded",
				args: "unneeded",
			});
		const doc = await buildRouterHandoff(input);
		expect(doc.runtime.operations).toHaveLength(81);
		const view = renderRouterHandoff(doc);
		expect(view).toContain('"state":"unknown"');
		expect(view).toContain('"operations":68');
		expect(view).toContain("settled-79");
		expect(view).not.toContain('"settled-0"');
	});

	it("requires source-backed claims, protected originals and complete coverage", async () => {
		for (const fault of ["invented", "emptyRef", "lostAnchor", "coverage", "stale"] as const) {
			const { input, draft } = fixture();
			if (fault === "invented") draft.sections.state.push({ text: "声称已送达", refs: ["external:999"] });
			if (fault === "emptyRef") draft.sections.focus[0].refs = [];
			if (fault === "lostAnchor") draft.sections.requirements = [];
			if (fault === "coverage") draft.coverage.reviewed++;
			if (fault === "stale") input.continuity.currentRevision = () => "r:5";
			await expect(buildRouterHandoff(input)).rejects.toThrow(/HANDOFF_/);
		}
	});
	it("does not submit an incomplete source cohort or commit after an aborted rebuild", async () => {
		const f = fixture();
		let called = false;
		f.input.continuity.readSnapshot = () => ({ ...f.snap, incomplete: true });
		f.input.continuity.rebuild = async () => {
			called = true;
			return f.draft;
		};
		await expect(buildRouterHandoff(f.input)).rejects.toThrow("HANDOFF_UNVERIFIED_SNAPSHOT");
		expect(called).toBe(false);
		const g = fixture();
		const ac = new AbortController();
		g.input.continuity.rebuild = async () => {
			ac.abort();
			return g.draft;
		};
		await expect(buildRouterHandoff({ ...g.input, signal: ac.signal })).rejects.toThrow();
	});
	it("moves many protected source pointers into the separately budgeted appendix without losing provenance", async () => {
		const { input, snap, draft } = fixture();
		snap.through = input.asOfSeq = draft.coverage.through = 52;
		const anchors = Array.from({ length: 50 }, (_, i) => ({
			ref: `chat:${i + 2}:0:${i.toString(16).padStart(64, "0")}`,
			text: `原始验收条件 ${i}`,
			role: "user",
		}));
		snap.evidence = [snap.evidence[1], ...anchors];
		snap.requiredSources = anchors;
		draft.coverage.batches[0].units = draft.coverage.reviewed = snap.evidence.length;
		draft.sections.requirements = [{ text: "按全部原始验收条件核对", refs: anchors.map((source) => source.ref) }];
		const doc = await buildRouterHandoff({ ...input, budget: { summary: 4096, index: 1024 } });
		const view = renderRouterHandoff(doc);
		expect(doc.originals).toHaveLength(50);
		for (const [i, { ref: alias, text }] of doc.originals.entries()) {
			const canonical = doc.sourceMap[alias];
			expect(canonical).toBe(anchors[i].ref);
			expect(text).toBe(anchors[i].text);
			expect(view).toContain(`[${alias}] ${canonical} ${JSON.stringify(text)}`);
			expect(view.split(canonical)).toHaveLength(2);
		}
		expect(view.split("## sourceMap（原文回查）")[1]).toContain(prior);
		// The same amount of optional evidence must still respect the hot-index budget.
		snap.requiredSources = [];
		await expect(buildRouterHandoff({ ...input, budget: { summary: 4096, index: 1024 } })).rejects.toThrow(
			"HANDOFF_SEMANTIC_OR_INDEX_TOO_LARGE",
		);
	});

	it("limits model prose and the index but not protected raw strings to the prose cap", async () => {
		const { input, draft } = fixture();
		draft.sections.focus[0].text = "汉".repeat(3000);
		await expect(buildRouterHandoff(input)).rejects.toThrow("HANDOFF_SEMANTIC_OR_INDEX_TOO_LARGE");
		draft.sections.focus[0].text = "短";
		await expect(buildRouterHandoff({ ...input, budget: { ...input.budget, index: 10 } })).rejects.toThrow(
			"HANDOFF_SEMANTIC_OR_INDEX_TOO_LARGE",
		);
	});
});
