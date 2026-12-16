/**
 * Model router: resolves OpenCode model keys to ordered circuit targets.
 *
 * @module
 */

import type {
  Catalog,
  CatalogCircuit,
  CatalogFamily,
  ProxyRoutePlan,
  ProxyRouteTarget,
  ProxyRouter,
  RoutingStrategy,
} from "./types.js";

interface BreakerState {
  failures: number;
  openUntil: number;
}

const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

/** Routes family/circuit model keys to circuit adaptor targets. */
export class CatalogRouter implements ProxyRouter {
  private readonly catalog: Catalog;
  private readonly strategyOverride?: RoutingStrategy;
  private readonly zdrOnly: boolean;
  private readonly breakers = new Map<string, BreakerState>();
  private readonly roundRobin = new Map<string, number>();

  constructor(
    catalog: Catalog,
    strategyOverride?: RoutingStrategy,
    zdrOnly?: boolean,
  ) {
    this.catalog = catalog;
    this.strategyOverride = strategyOverride;
    this.zdrOnly = zdrOnly ?? false;
  }

  async resolve(model: string): Promise<ProxyRoutePlan | null> {
    const key = model.replace(/^modelworks\//, "");

    const family = this.catalog.families.find((f) => f.id === key);
    if (family) {
      const strategy = this.strategyOverride ?? family.strategy ?? "balanced";
      const targets = this.orderFamily(family, strategy).map(toTarget);
      return { model: key, targets };
    }

    for (const fam of this.catalog.families) {
      const circuit = fam.circuits.find((c) => c.model_id === key);
      if (circuit) {
        const usable =
          circuit.available &&
          circuit.enabled &&
          circuit.adaptor_uid &&
          (!this.zdrOnly || circuit.zero_data_retention);
        return {
          model: key,
          targets: usable ? [toTarget(circuit)] : [],
        };
      }
    }

    return null;
  }

  report(circuitUid: string, ok: boolean): void {
    if (ok) {
      this.breakers.delete(circuitUid);
      return;
    }
    const state = this.breakers.get(circuitUid) ?? { failures: 0, openUntil: 0 };
    state.failures += 1;
    if (state.failures >= BREAKER_THRESHOLD) {
      state.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
    }
    this.breakers.set(circuitUid, state);
  }

  private isBenched(circuitUid: string): boolean {
    const state = this.breakers.get(circuitUid);
    if (!state) return false;
    if (state.openUntil > Date.now()) return true;
    if (state.openUntil !== 0) {
      // Cooldown elapsed: give it another chance.
      this.breakers.delete(circuitUid);
    }
    return false;
  }

  private orderFamily(
    family: CatalogFamily,
    strategy: RoutingStrategy,
  ): CatalogCircuit[] {
    const usable = family.circuits.filter(
      (c) =>
        c.available &&
        c.enabled &&
        c.adaptor_uid !== null &&
        (!this.zdrOnly || c.zero_data_retention),
    );
    if (usable.length === 0) return [];

    const unbenched = usable.filter((c) => !this.isBenched(c.circuit_uid));
    const candidates = unbenched.length > 0 ? unbenched : usable;

    switch (strategy) {
      case "cheapest":
        return [...candidates].sort(byPrice);
      case "fastest":
        return [...candidates].sort(byLatency);
      case "reliable":
        return [...candidates].sort(byReliability);
      case "weighted":
        return weightedShuffle(candidates);
      case "random":
        return shuffle(candidates);
      case "round-robin":
        return this.rotate(family.id, candidates);
      case "balanced":
      default:
        return [...candidates].sort(
          (a, b) => balancedScore(a, candidates) - balancedScore(b, candidates),
        );
    }
  }

  private rotate(
    familyId: string,
    candidates: CatalogCircuit[],
  ): CatalogCircuit[] {
    const current = this.roundRobin.get(familyId) ?? 0;
    const start = current % candidates.length;
    this.roundRobin.set(familyId, current + 1);
    return [...candidates.slice(start), ...candidates.slice(0, start)];
  }
}

function toTarget(c: CatalogCircuit): ProxyRouteTarget {
  return {
    circuit_uid: c.circuit_uid,
    version_uid: c.version_uid,
    adaptor_uid: c.adaptor_uid!,
    model_id: c.model_id,
  };
}

function priceOf(c: CatalogCircuit): number {
  if (!c.pricing) return Number.POSITIVE_INFINITY;
  return c.pricing.input_per_token + c.pricing.output_per_token;
}

function latencyOf(c: CatalogCircuit): number {
  return c.stats?.avg_response_time_ms ?? Number.POSITIVE_INFINITY;
}

function byPrice(a: CatalogCircuit, b: CatalogCircuit): number {
  return priceOf(a) - priceOf(b);
}

function byLatency(a: CatalogCircuit, b: CatalogCircuit): number {
  const diff = latencyOf(a) - latencyOf(b);
  if (diff !== 0) return diff;
  return (b.stats?.avg_tokens_per_sec ?? 0) - (a.stats?.avg_tokens_per_sec ?? 0);
}

function byReliability(a: CatalogCircuit, b: CatalogCircuit): number {
  const aGreen = a.stats?.availability_status === "green" ? 0 : 1;
  const bGreen = b.stats?.availability_status === "green" ? 0 : 1;
  if (aGreen !== bGreen) return aGreen - bGreen;
  const aErr = a.stats?.error_rate ?? 1;
  const bErr = b.stats?.error_rate ?? 1;
  if (aErr !== bErr) return aErr - bErr;
  return byPrice(a, b);
}

function normalize(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 1;
  if (max <= min) return 0;
  return (value - min) / (max - min);
}

/** Lower is better. Weighted blend of price, latency, and reliability. */
function balancedScore(
  circuit: CatalogCircuit,
  candidates: CatalogCircuit[],
): number {
  const prices = candidates.map(priceOf).filter(Number.isFinite);
  const latencies = candidates.map(latencyOf).filter(Number.isFinite);
  const errors = candidates.map((c) => c.stats?.error_rate ?? 1);

  const price = normalize(
    priceOf(circuit),
    Math.min(...prices, 0),
    Math.max(...prices, 0),
  );
  const latency = normalize(
    latencyOf(circuit),
    Math.min(...latencies, 0),
    Math.max(...latencies, 0),
  );
  const reliability = normalize(
    circuit.stats?.error_rate ?? 1,
    Math.min(...errors, 0),
    Math.max(...errors, 0),
  );

  return price * 0.4 + latency * 0.4 + reliability * 0.2;
}

function shuffle<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function weightedShuffle(items: CatalogCircuit[]): CatalogCircuit[] {
  const remaining = [...items];
  const result: CatalogCircuit[] = [];
  while (remaining.length > 0) {
    const total = remaining.reduce((sum, c) => sum + Math.max(0, c.weight), 0);
    if (total <= 0) {
      result.push(...shuffle(remaining));
      break;
    }
    let pick = Math.random() * total;
    let index = 0;
    for (; index < remaining.length; index++) {
      pick -= Math.max(0, remaining[index].weight);
      if (pick <= 0) break;
    }
    result.push(remaining.splice(Math.min(index, remaining.length - 1), 1)[0]);
  }
  return result;
}