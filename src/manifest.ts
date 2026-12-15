/**
 * Bundled model manifest: loading, validation, lookup, and search.
 *
 * @module
 */

import manifestJson from "./manifest.json" with { type: "json" };
import type {
  Manifest,
  ManifestCircuit,
  ManifestFamily,
} from "./types.js";

/** Load the manifest bundled with this version of xrouter. */
export function loadManifest(): Manifest {
  const manifest = manifestJson as Manifest;
  validateManifest(manifest);
  return manifest;
}

/** Validate the parts of the manifest xrouter relies on. */
export function validateManifest(manifest: Manifest): void {
  if (!manifest || !Array.isArray(manifest.families)) {
    throw new Error("Invalid manifest: missing families array");
  }
  const seen = new Set<string>();
  for (const family of manifest.families) {
    if (!family.id || !family.name) {
      throw new Error("Invalid manifest: every family needs an id and name");
    }
    if (seen.has(family.id)) {
      throw new Error(`Invalid manifest: duplicate family id '${family.id}'`);
    }
    seen.add(family.id);
    if (!Array.isArray(family.circuit_versions) || family.circuit_versions.length === 0) {
      throw new Error(`Invalid manifest: family '${family.id}' has no circuits`);
    }
    for (const circuit of family.circuit_versions) {
      if (!circuit.circuit_uid?.startsWith("c-")) {
        throw new Error(
          `Invalid manifest: family '${family.id}' has a bad circuit_uid`,
        );
      }
    }
  }
}

/** Find a manifest family + circuit by circuit UID. */
export function findManifestCircuit(
  manifest: Manifest,
  circuitUid: string,
): { family: ManifestFamily; circuit: ManifestCircuit } | null {
  for (const family of manifest.families) {
    const circuit = family.circuit_versions.find(
      (c) => c.circuit_uid === circuitUid,
    );
    if (circuit) return { family, circuit };
  }
  return null;
}

/** The family used when no project default is set. */
export function defaultFamily(manifest: Manifest): ManifestFamily {
  return manifest.families.find((f) => f.default) ?? manifest.families[0];
}

export interface ManifestSearchResult {
  family: ManifestFamily;
  circuits: ManifestCircuit[];
}

/** Minimal family shape that {@linkcode searchFamilies} can search over. */
export interface SearchableFamily {
  id: string;
  name: string;
  vendor?: string | null;
  description?: string | null;
  circuits: Array<{ circuit_uid: string }>;
}

export interface SearchResult<F extends SearchableFamily> {
  family: F;
  circuits: F["circuits"];
}

/**
 * Case-insensitive search over family metadata and circuit UIDs.
 * Returns matching families with the matching circuits (or all circuits
 * when the family itself matched).
 *
 * Works over both manifest families (via {@linkcode searchManifest}) and
 * resolved catalog families (`CatalogFamily` is structurally compatible).
 */
export function searchFamilies<F extends SearchableFamily>(
  families: F[],
  query: string,
): SearchResult<F>[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  const results: SearchResult<F>[] = [];
  for (const family of families) {
    const familyHaystack = [
      family.id,
      family.name,
      family.vendor ?? "",
      family.description ?? "",
    ]
      .join(" ")
      .toLowerCase();

    if (familyHaystack.includes(q)) {
      results.push({ family, circuits: family.circuits });
      continue;
    }

    const circuits = family.circuits.filter((c) =>
      c.circuit_uid.toLowerCase().includes(q),
    );
    if (circuits.length > 0) {
      results.push({ family, circuits });
    }
  }
  return results;
}

/** Search the bundled manifest. See {@linkcode searchFamilies}. */
export function searchManifest(
  manifest: Manifest,
  query: string,
): ManifestSearchResult[] {
  const families = manifest.families.map((family) => ({
    ...family,
    circuits: family.circuit_versions,
  }));
  return searchFamilies(families, query);
}