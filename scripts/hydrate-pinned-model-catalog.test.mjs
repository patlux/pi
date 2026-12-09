import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { hydratePinnedModelCatalog } from "./hydrate-pinned-model-catalog.mjs";

const model = {
	type: "chat",
	id: "model-a",
	name: "Model A",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "https://example.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};
const pinnedBody = `${JSON.stringify({ "test-provider": [model] })}\n`;
const pinnedRevision = `sha256-${createHash("sha256").update(pinnedBody).digest("hex")}`;
const dataFile = "packages/ai/src/providers/data/test-provider.json";

let root;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-pinned-catalog-"));
	mkdirSync(join(root, "packages/ai/src/providers"), { recursive: true });
	mkdirSync(join(root, "nix"));
	writeFileSync(
		join(root, "packages/ai/src/models.generated.ts"),
		'import { TEST_PROVIDER_CLASSIFIER_MODELS, TEST_PROVIDER_IMAGE_MODELS, TEST_PROVIDER_MODELS } from "./providers/test-provider.models.ts";\n',
	);
	writeFileSync(join(root, "packages/ai/src/providers/test-provider.models.ts"), "");
	writeFileSync(join(root, "nix/model-catalog.json"), `${JSON.stringify({ revision: pinnedRevision }, null, 2)}\n`);
});
afterEach(() => {
	mock.restoreAll();
	rmSync(root, { recursive: true, force: true });
});

function mockPiDev(respond) {
	const requests = [];
	mock.method(globalThis, "fetch", async (url) => {
		requests.push(url);
		return respond();
	});
	return requests;
}

test("hydrates the checkout from the pinned revision's immutable URL", async () => {
	const requests = mockPiDev(() => new Response(pinnedBody));
	assert.equal(await hydratePinnedModelCatalog(root), pinnedRevision);
	assert.deepEqual(requests, [`https://pi.dev/api/models/revisions/${pinnedRevision}?types=chat,image,classifier`]);
	const data = JSON.parse(readFileSync(join(root, dataFile), "utf8"));
	assert.equal(JSON.stringify(data).includes('"model-a"'), true);
});

test("rejects a catalog whose bytes do not match the pinned revision", async () => {
	mockPiDev(() => new Response("wrong"));
	await assert.rejects(hydratePinnedModelCatalog(root), /does not match its content/);
	assert.equal(existsSync(join(root, dataFile)), false);
});

test("rejects an unavailable revision", async () => {
	mockPiDev(() => new Response(null, { status: 503 }));
	await assert.rejects(hydratePinnedModelCatalog(root), /is unavailable: HTTP 503/);
	assert.equal(existsSync(join(root, dataFile)), false);
});

test("rejects an invalid pin without fetching", async () => {
	writeFileSync(join(root, "nix/model-catalog.json"), '{ "revision": "latest" }\n');
	const requests = mockPiDev(() => new Response(pinnedBody));
	await assert.rejects(hydratePinnedModelCatalog(root), /Invalid pin/);
	assert.deepEqual(requests, []);
});
