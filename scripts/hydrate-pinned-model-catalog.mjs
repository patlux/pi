#!/usr/bin/env node

// Hydrates the checkout's model data from the catalog revision pinned in
// nix/model-catalog.json, as the Nix build does.
//
// `npm run build` refreshes the model data from the live provider catalogs.
// Those change daily, so a release's type checks and tests stop passing once a
// model they name leaves a catalog. CI therefore runs this script and then
// `npm run build:offline`, which builds with the catalog the release was made
// with. Pass another checkout's root to hydrate that checkout from its own pin,
// e.g. the upstream checkout a benchmark compares against.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hydrateModelCatalogBytes } from "./update-model-catalog-pin.mjs";

// Request the typed catalog; its bytes are what a revision hashes.
const MODEL_TYPES = "types=chat,image,classifier";
const REVISION_RE = /^sha256-[0-9a-f]{64}$/;

/** Fetch the pinned catalog revision, verify its hash, and hydrate the checkout. Returns the revision. */
export async function hydratePinnedModelCatalog(root) {
	const pinPath = join(root, "nix/model-catalog.json");
	const { revision } = JSON.parse(readFileSync(pinPath, "utf8"));
	if (typeof revision !== "string" || !REVISION_RE.test(revision)) throw new Error(`Invalid pin in ${pinPath}`);

	const response = await fetch(`https://pi.dev/api/models/revisions/${revision}?${MODEL_TYPES}`);
	if (!response.ok) throw new Error(`Catalog revision ${revision} is unavailable: HTTP ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const actual = `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
	if (actual !== revision) throw new Error(`Catalog revision ${revision} does not match its content`);

	hydrateModelCatalogBytes(root, bytes);
	return revision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (process.argv.length > 3) throw new Error("Usage: node scripts/hydrate-pinned-model-catalog.mjs [checkout-root]");
	const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
	console.log(`Hydrated model catalog ${await hydratePinnedModelCatalog(root)} in ${root}`);
}
