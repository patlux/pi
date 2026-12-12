import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateGates, resolveRuntimeBudgetKey } from "../bench/gates.mjs";

const sampleBudgets = {
	noise: { maxSpreadPct: 20, maxLoadRatio: 0.75 },
	structural: [
		{ id: "B1-cold", workload: "B1_session_open_giant", kind: "candidateMin", metric: "coldEntries", min: 500, reason: "cold" },
		{ id: "B1-heap", workload: "B1_session_open_giant", kind: "maxFractionOfBaseline", metric: "heapMb", maxFraction: 0.25, reason: "heap" },
		{ id: "B1-native", workload: "B1_session_open_giant", kind: "requireNative", metric: "nativeActive", reason: "native" },
		{ id: "B15-alloc", workload: "B15_tui_50k_alloc_churn", kind: "maxFractionOfBaseline", metric: "allocatedKiBPerFrame", maxFraction: 0.6, skipIfNull: true, reason: "alloc" },
		{ id: "B16-lazy", workload: "B16_startup_skills_and_lazy_modules", kind: "candidateMax", metric: "forbiddenCount", max: 0, skipIfNull: true, reason: "lazy" },
	],
	relative: [
		{
			id: "B1-open",
			workload: "B1_session_open_giant",
			metric: "openMs",
			minRatio: { node: 2.0, bun: 1.25, "bun-native": 3.0 },
			snapshotTolerance: 1.3,
		},
		{
			id: "B3-tui",
			workload: "B3_tui_main_screen_10k",
			metric: "totalMs",
			minRatio: { node: 2.0, bun: 2.0, "bun-native": 2.0 },
			snapshotTolerance: 1.3,
		},
	],
};

describe("bench/gates.mjs", () => {
	it("resolves runtime budget keys for node, bun pure JS, and bun native", () => {
		assert.equal(resolveRuntimeBudgetKey({ runtime: "node v22.22.0", nativeActive: false }), "node");
		assert.equal(resolveRuntimeBudgetKey({ runtime: "bun 1.4.5", nativeActive: false }), "bun");
		assert.equal(resolveRuntimeBudgetKey({ runtime: "bun 1.4.5", nativeActive: true }), "bun-native");
	});

	it("passes structural and relative gates on healthy results", () => {
		const verdict = evaluateGates({
			results: {
				B1_session_open_giant: {
					baseline: { eqHash: "aaaa", openMs: 400, heapMb: 500, coldEntries: 0, nativeActive: false },
					candidate: { eqHash: "aaaa", openMs: 110, heapMb: 20, coldEntries: 20000, nativeActive: true },
				},
				B3_tui_main_screen_10k: {
					baseline: { eqHash: "bbbb", totalMs: 40 },
					candidate: { eqHash: "bbbb", totalMs: 16 },
				},
				B15_tui_50k_alloc_churn: {
					baseline: { eqHash: "cccc", allocatedKiBPerFrame: 3700 },
					candidate: { eqHash: "cccc", allocatedKiBPerFrame: 1150 },
				},
				B16_startup_skills_and_lazy_modules: {
					baseline: { eqHash: "dddd", forbiddenCount: 4 },
					candidate: { eqHash: "dddd", forbiddenCount: 0, forbiddenLoadedModules: [] },
				},
			},
			environment: { runtime: "node v22.22.0", loadAvgRatio: 0.2 },
			budgets: sampleBudgets,
			tier: "all",
			requireNative: true,
		});
		assert.equal(verdict.ok, true);
		assert.equal(verdict.counts.FAIL, 0);
		assert.equal(verdict.counts.PASS, 7);
	});

	it("fails on SHA-256 mismatch, missing native scanner, and forbidden eager modules", () => {
		const verdict = evaluateGates({
			results: {
				B1_session_open_giant: {
					baseline: { eqHash: "aaaa", openMs: 400, heapMb: 500, coldEntries: 0, nativeActive: false },
					candidate: { eqHash: "zzzz", openMs: 110, heapMb: 20, coldEntries: 20000, nativeActive: false },
				},
				B16_startup_skills_and_lazy_modules: {
					baseline: { eqHash: "dddd", forbiddenCount: 4 },
					candidate: { eqHash: "dddd", forbiddenCount: 1, forbiddenLoadedModules: ["yaml"] },
				},
			},
			environment: { runtime: "bun 1.4.5", loadAvgRatio: 0.1 },
			budgets: sampleBudgets,
			tier: "structural",
			requireNative: true,
		});
		assert.equal(verdict.ok, false);
		const codes = verdict.checks.filter((c) => c.status === "FAIL").map((c) => c.code);
		assert.ok(codes.includes("EQUIVALENCE_MISMATCH"));
		assert.ok(codes.includes("NATIVE_INACTIVE"));
		assert.ok(codes.includes("ABOVE_MAX"));
	});

	it("classifies upstream speedup as UPSTREAM_CAUGHT_UP instead of a fork regression", () => {
		const snapshot = {
			results: {
				B3_tui_main_screen_10k: {
					baseline: { totalMs: 220 },
					candidate: { totalMs: 16 },
				},
			},
		};
		const verdict = evaluateGates({
			results: {
				B3_tui_main_screen_10k: {
					baseline: { eqHash: "bbbb", totalMs: 24 },
					candidate: { eqHash: "bbbb", totalMs: 16 },
				},
			},
			environment: { runtime: "node v22.22.0", loadAvgRatio: 0.1 },
			budgets: sampleBudgets,
			tier: "all",
			snapshot,
		});
		assert.equal(verdict.ok, true);
		assert.equal(verdict.counts.UPSTREAM_CAUGHT_UP, 1);
	});

	it("fails when the fork itself regresses against the saved snapshot", () => {
		const snapshot = {
			results: {
				B3_tui_main_screen_10k: {
					baseline: { totalMs: 40 },
					candidate: { totalMs: 16 },
				},
			},
		};
		const verdict = evaluateGates({
			results: {
				B3_tui_main_screen_10k: {
					baseline: { eqHash: "bbbb", totalMs: 40 },
					candidate: { eqHash: "bbbb", totalMs: 26 },
				},
			},
			environment: { runtime: "node v22.22.0", loadAvgRatio: 0.1 },
			budgets: sampleBudgets,
			tier: "all",
			snapshot,
		});
		assert.equal(verdict.ok, false);
		assert.equal(verdict.checks[0].code, "FORK_REGRESSION");
	});

	it("downgrades mild ratio dip on a noisy host to WARN_NOISY", () => {
		const verdict = evaluateGates({
			results: {
				B3_tui_main_screen_10k: {
					baseline: { eqHash: "bbbb", totalMs: 36 },
					candidate: { eqHash: "bbbb", totalMs: 20 },
					spreadPct: { totalMs: 28 },
				},
			},
			environment: { runtime: "node v22.22.0", loadAvgRatio: 0.9 },
			budgets: sampleBudgets,
			tier: "all",
		});
		assert.equal(verdict.ok, true);
		assert.equal(verdict.counts.WARN_NOISY, 1);
	});

	it("skips null-unavailable metrics cleanly under runtimes without V8 inspector", () => {
		const verdict = evaluateGates({
			results: {
				B15_tui_50k_alloc_churn: {
					baseline: { eqHash: "cccc", allocatedKiBPerFrame: null },
					candidate: { eqHash: "cccc", allocatedKiBPerFrame: null },
				},
			},
			environment: { runtime: "bun 1.4.5", loadAvgRatio: 0.1 },
			budgets: sampleBudgets,
			tier: "structural",
		});
		assert.equal(verdict.ok, true);
		assert.equal(verdict.counts.SKIP, 1);
	});
});
