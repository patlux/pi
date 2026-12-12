// Two-tier benchmark validation gate evaluator.
//
// Tier A ("structural"): deterministic invariants (SHA-256 equivalence, cold entry counts,
// heap bounds, cache eviction, V8 sampling allocation churn, lazy module graph). Suitable
// for every CI run with zero wall-clock flakiness.
//
// Tier B ("relative"): performance ratio checks against upstream + regression/retirement
// classification against an optional saved snapshot, with host-noise awareness.

/**
 * Determine the runtime profile key used to look up relative ratio thresholds.
 * @param {{ runtime?: string, nativeActive?: boolean }} env
 */
export function resolveRuntimeBudgetKey(env) {
	const rt = String(env?.runtime ?? "node").toLowerCase();
	if (rt.startsWith("bun")) {
		return env?.nativeActive ? "bun-native" : "bun";
	}
	return "node";
}

function getMinRatio(rule, runtimeKey) {
	if (typeof rule.minRatio === "number") return rule.minRatio;
	if (rule.minRatio && typeof rule.minRatio === "object") {
		return rule.minRatio[runtimeKey] ?? rule.minRatio.node ?? 1.0;
	}
	return 1.0;
}

/**
 * Evaluate Tier A (structural) and optionally Tier B (relative) benchmark gates.
 *
 * @param {{
 *   results: Record<string, { baseline: Record<string, any>, candidate: Record<string, any>, eqHash?: string, spreadPct?: Record<string, number> }>,
 *   fixtures?: Record<string, any>,
 *   environment?: { runtime?: string, loadAvgRatio?: number, nativeActive?: boolean },
 *   budgets: Record<string, any>,
 *   tier?: "none" | "structural" | "all",
 *   requireNative?: boolean,
 *   snapshot?: { results?: Record<string, { baseline?: Record<string, any>, candidate?: Record<string, any> }> } | null,
 * }} input
 */
export function evaluateGates({
	results,
	fixtures = {},
	environment = {},
	budgets,
	tier = "all",
	requireNative = false,
	snapshot = null,
}) {
	const checks = [];
	const maxSpreadPct = budgets?.noise?.maxSpreadPct ?? 20;
	const maxLoadRatio = budgets?.noise?.maxLoadRatio ?? 0.75;
	const hostNoisy = typeof environment.loadAvgRatio === "number" && environment.loadAvgRatio > maxLoadRatio;

	// Always verify SHA-256 equivalence on every executed workload.
	for (const [workload, entry] of Object.entries(results)) {
		const baseHash = entry.baseline?.eqHash;
		const candHash = entry.candidate?.eqHash;
		if (!baseHash || !candHash || baseHash !== candHash) {
			checks.push({
				id: `${workload}-eqHash`,
				tier: "equivalence",
				workload,
				status: "FAIL",
				code: "EQUIVALENCE_MISMATCH",
				message: `eqHash mismatch: baseline=${baseHash} vs candidate=${candHash}`,
			});
		}
	}

	if (tier === "none") {
		return summarize(checks, hostNoisy);
	}

	// Tier A: deterministic structural & memory invariants.
	for (const rule of budgets?.structural ?? []) {
		const entry = results[rule.workload];
		if (!entry) continue;
		const baseVal = entry.baseline?.[rule.metric];
		const candVal = entry.candidate?.[rule.metric];

		if (rule.kind === "requireNative") {
			if (!requireNative) continue;
			const ok = candVal === true;
			checks.push({
				id: rule.id,
				tier: "structural",
				workload: rule.workload,
				metric: rule.metric,
				status: ok ? "PASS" : "FAIL",
				code: ok ? "OK" : "NATIVE_INACTIVE",
				message: ok ? "nativeActive=true" : `Expected nativeActive=true, got ${String(candVal)} (${rule.reason})`,
			});
			continue;
		}

		if (rule.skipIfNull && (candVal === null || candVal === undefined || (rule.kind === "maxFractionOfBaseline" && (baseVal === null || baseVal === undefined)))) {
			checks.push({
				id: rule.id,
				tier: "structural",
				workload: rule.workload,
				metric: rule.metric,
				status: "SKIP",
				code: "METRIC_UNAVAILABLE",
				message: `${rule.metric} unavailable on this runtime`,
			});
			continue;
		}

		if (rule.kind === "candidateMin") {
			const ok = typeof candVal === "number" && candVal >= rule.min;
			checks.push({
				id: rule.id,
				tier: "structural",
				workload: rule.workload,
				metric: rule.metric,
				status: ok ? "PASS" : "FAIL",
				code: ok ? "OK" : "BELOW_MIN",
				message: ok
					? `${rule.metric}=${candVal} >= ${rule.min}`
					: `${rule.metric}=${candVal} < ${rule.min} (${rule.reason})`,
			});
		} else if (rule.kind === "candidateMax") {
			const ok = typeof candVal === "number" && candVal <= rule.max;
			const extra =
				!ok && rule.metric === "forbiddenCount" && Array.isArray(entry.candidate?.forbiddenLoadedModules)
					? ` [loaded: ${entry.candidate.forbiddenLoadedModules.join(", ")}]`
					: "";
			checks.push({
				id: rule.id,
				tier: "structural",
				workload: rule.workload,
				metric: rule.metric,
				status: ok ? "PASS" : "FAIL",
				code: ok ? "OK" : "ABOVE_MAX",
				message: ok
					? `${rule.metric}=${candVal} <= ${rule.max}`
					: `${rule.metric}=${candVal} > ${rule.max}${extra} (${rule.reason})`,
			});
		} else if (rule.kind === "candidateEquals") {
			const ok = candVal === rule.expected;
			checks.push({
				id: rule.id,
				tier: "structural",
				workload: rule.workload,
				metric: rule.metric,
				status: ok ? "PASS" : "FAIL",
				code: ok ? "OK" : "NOT_EQUAL",
				message: ok
					? `${rule.metric}=${String(candVal)}`
					: `${rule.metric}=${String(candVal)}, expected ${String(rule.expected)} (${rule.reason})`,
			});
		} else if (rule.kind === "candidateEqualsFixture") {
			const expected = fixtures[rule.fixtureKey];
			if (expected === undefined) continue;
			const ok = candVal === expected;
			checks.push({
				id: rule.id,
				tier: "structural",
				workload: rule.workload,
				metric: rule.metric,
				status: ok ? "PASS" : "FAIL",
				code: ok ? "OK" : "FIXTURE_COUNT_MISMATCH",
				message: ok
					? `${rule.metric}=${candVal} (matches fixture ${rule.fixtureKey})`
					: `${rule.metric}=${candVal}, expected fixture ${rule.fixtureKey}=${expected} (${rule.reason})`,
			});
		} else if (rule.kind === "maxFractionOfBaseline") {
			const fraction = typeof baseVal === "number" && baseVal > 0 && typeof candVal === "number" ? candVal / baseVal : Number.POSITIVE_INFINITY;
			const ok = fraction <= rule.maxFraction;
			checks.push({
				id: rule.id,
				tier: "structural",
				workload: rule.workload,
				metric: rule.metric,
				status: ok ? "PASS" : "FAIL",
				code: ok ? "OK" : "ABOVE_BASELINE_FRACTION",
				message: ok
					? `${rule.metric}=${candVal} (${(fraction * 100).toFixed(1)}% of baseline ${baseVal} <= ${(rule.maxFraction * 100).toFixed(0)}%)`
					: `${rule.metric}=${candVal} is ${(fraction * 100).toFixed(1)}% of baseline ${baseVal} (> ${(rule.maxFraction * 100).toFixed(0)}%: ${rule.reason})`,
			});
		}
	}

	if (tier === "structural") {
		return summarize(checks, hostNoisy);
	}

	// Tier B: relative speedup, regression, and upstream-caught-up classification.
	const anyNative = Boolean(
		environment.nativeActive ??
			(results.B1_session_open_giant?.candidate?.nativeActive ||
				results.B2_resume_session_list?.candidate?.nativeActive),
	);
	const runtimeKey = resolveRuntimeBudgetKey({ runtime: environment.runtime, nativeActive: anyNative });

	for (const rule of budgets?.relative ?? []) {
		const entry = results[rule.workload];
		if (!entry) continue;
		const baseVal = entry.baseline?.[rule.metric];
		const candVal = entry.candidate?.[rule.metric];
		if (typeof baseVal !== "number" || typeof candVal !== "number" || baseVal <= 0 || candVal <= 0) {
			continue;
		}

		const minRatio = getMinRatio(rule, runtimeKey);
		const maxRegressionVsBaseline = rule.maxRegressionVsBaseline ?? 1.15;
		const snapshotTolerance = rule.snapshotTolerance ?? 1.3;
		const ratio = baseVal / candVal;
		const spread = entry.spreadPct?.[rule.metric] ?? 0;
		const noisy = hostNoisy || spread > maxSpreadPct;

		const snapEntry = snapshot?.results?.[rule.workload];
		const snapBase = snapEntry?.baseline?.[rule.metric];
		const snapCand = snapEntry?.candidate?.[rule.metric];
		const hasSnap = typeof snapBase === "number" && snapBase > 0 && typeof snapCand === "number" && snapCand > 0;
		const candVsSnap = hasSnap ? candVal / snapCand : null;
		const baseVsSnap = hasSnap ? baseVal / snapBase : null;

		// 1. Hard guard: fork must not be significantly slower/larger than upstream.
		if (candVal > baseVal * maxRegressionVsBaseline) {
			checks.push({
				id: rule.id,
				tier: "relative",
				workload: rule.workload,
				metric: rule.metric,
				ratio: +ratio.toFixed(2),
				status: "FAIL",
				code: "SLOWER_THAN_UPSTREAM",
				message: `${rule.metric}: fork ${candVal} is worse than upstream ${baseVal} (${ratio.toFixed(2)}x)`,
			});
			continue;
		}

		// 2. Snapshot regression check (did the fork itself regress vs saved reference?).
		if (hasSnap && candVsSnap > snapshotTolerance) {
			const severe = candVsSnap > Math.max(1.5, snapshotTolerance * 1.2);
			const status = noisy && !severe ? "WARN_NOISY" : "FAIL";
			checks.push({
				id: rule.id,
				tier: "relative",
				workload: rule.workload,
				metric: rule.metric,
				ratio: +ratio.toFixed(2),
				status,
				code: status === "WARN_NOISY" ? "NOISY_REGRESSION" : "FORK_REGRESSION",
				message: `${rule.metric}: fork ${candVal} regressed ${((candVsSnap - 1) * 100).toFixed(1)}% vs snapshot ${snapCand} (ratio vs upstream ${ratio.toFixed(2)}x${noisy ? `, spread ${spread.toFixed(1)}%` : ""})`,
			});
			continue;
		}

		// 3. Speedup effectiveness check (is the optimization still beating upstream by minRatio?).
		if (ratio < minRatio) {
			if (hasSnap && candVsSnap <= snapshotTolerance && baseVsSnap < 0.8) {
				checks.push({
					id: rule.id,
					tier: "relative",
					workload: rule.workload,
					metric: rule.metric,
					ratio: +ratio.toFixed(2),
					status: "UPSTREAM_CAUGHT_UP",
					code: "UPSTREAM_CAUGHT_UP",
					message: `${rule.metric}: ratio ${ratio.toFixed(2)}x < ${minRatio}x because upstream improved ${((1 - baseVsSnap) * 100).toFixed(1)}% (${snapBase} -> ${baseVal}) while fork stayed steady (${snapCand} -> ${candVal}); consider retiring in FORK.md`,
				});
			} else if (noisy && ratio >= minRatio * 0.8) {
				checks.push({
					id: rule.id,
					tier: "relative",
					workload: rule.workload,
					metric: rule.metric,
					ratio: +ratio.toFixed(2),
					status: "WARN_NOISY",
					code: "NOISY_BELOW_RATIO",
					message: `${rule.metric}: ratio ${ratio.toFixed(2)}x < ${minRatio}x on noisy host (spread ${spread.toFixed(1)}%)`,
				});
			} else {
				checks.push({
					id: rule.id,
					tier: "relative",
					workload: rule.workload,
					metric: rule.metric,
					ratio: +ratio.toFixed(2),
					status: "FAIL",
					code: "BELOW_MIN_RATIO",
					message: `${rule.metric}: ratio ${ratio.toFixed(2)}x < required ${minRatio}x (${runtimeKey}; upstream=${baseVal}, fork=${candVal})`,
				});
			}
			continue;
		}

		checks.push({
			id: rule.id,
			tier: "relative",
			workload: rule.workload,
			metric: rule.metric,
			ratio: +ratio.toFixed(2),
			status: "PASS",
			code: "OK",
			message: `${rule.metric}: ${ratio.toFixed(2)}x >= ${minRatio}x (${runtimeKey})`,
		});
	}

	return summarize(checks, hostNoisy);
}

function summarize(checks, hostNoisy) {
	const counts = { PASS: 0, FAIL: 0, UPSTREAM_CAUGHT_UP: 0, WARN_NOISY: 0, SKIP: 0 };
	for (const c of checks) {
		counts[c.status] = (counts[c.status] ?? 0) + 1;
	}
	return {
		ok: counts.FAIL === 0,
		hostNoisy,
		counts,
		checks,
	};
}
