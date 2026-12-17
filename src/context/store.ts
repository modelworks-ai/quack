/**
 * Durable shadow-transcript store: JSONL files plus an atomic JSON index.
 *
 * Layout under `<configHome>/context/`:
 *   index.json            — the session registry (atomic tmp→rename writes)
 *   stats.json            — global cumulative ledger (atomic, debounced; survives purge)
 *   sessions/<uid>/messages.jsonl — the verbatim raw transcript (kept forever)
 *   sessions/<uid>/turns.jsonl    — per-request wire bookkeeping
 *   sessions/<uid>/compartments.jsonl — frozen compact compartments
 *
 * No native dependencies: xrouter ships as a single-file esbuild bundle
 * for Node ≥18, so there is deliberately no SQLite here. One proxy
 * process serves one session, so cross-process locking is not needed;
 * all mutation goes through the in-memory session object which is
 * flushed synchronously to JSONL (append) or atomically (index/stats).
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";

import { newRequestId } from "./fingerprint.js";
import type {
  Compartment,
  ContextStats,
  SessionRecord,
  StoredMessage,
  TurnRecord,
  UpstreamRecord,
} from "./types.js";

/** Root of the context store inside the xrouter config home. */
export function contextRoot(configHome: string): string {
  return path.join(configHome, "context");
}

function sessionsRoot(configHome: string): string {
  return path.join(contextRoot(configHome), "sessions");
}

function sessionDir(configHome: string, uid: string): string {
  return path.join(sessionsRoot(configHome), uid);
}

function indexPath(configHome: string): string {
  return path.join(contextRoot(configHome), "index.json");
}

function statsPath(configHome: string): string {
  return path.join(contextRoot(configHome), "stats.json");
}

/**
 * Atomic write: serialize to a temp file in the same directory, then
 * rename over the target. A crash leaves either the old or the new
 * file, never a torn one.
 */
export function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, filePath);
}

/** Append one JSONL line, creating the file and its directory. */
function appendJsonl(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(value) + "\n");
}

/**
 * Read a JSONL file into an array (missing file = empty). A crash
 * mid-append can tear the final line; a torn tail is skipped rather
 * than failing the whole file. Corruption before the final line is a
 * real error and propagates.
 */
export function readJsonl<T>(filePath: string): T[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const lines = raw.split("\n");
  const out: T[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch (err) {
      if (i === lines.length - 1) break; // torn tail — tolerate
      throw err;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Index (session registry)
// ---------------------------------------------------------------------------

/** Read the session index. Missing file = empty registry. */
export function readIndex(configHome: string): SessionRecord[] {
  try {
    const raw = fs.readFileSync(indexPath(configHome), "utf8");
    return JSON.parse(raw) as SessionRecord[];
  } catch {
    return [];
  }
}

/** Write the session index atomically. */
export function writeIndex(configHome: string, sessions: SessionRecord[]): void {
  atomicWriteJson(indexPath(configHome), sessions);
}

/** Look up a session record by uid. */
export function findSession(
  configHome: string,
  uid: string,
): SessionRecord | null {
  return readIndex(configHome).find((s) => s.session_uid === uid) ?? null;
}

// ---------------------------------------------------------------------------
// Global stats ledger
// ---------------------------------------------------------------------------

/** Read the global ledger. Missing file = zeroed ledger. */
export function readStats(configHome: string): ContextStats {
  try {
    const raw = fs.readFileSync(statsPath(configHome), "utf8");
    // Older ledgers predate the ops-health counters — zero the absents.
    return normalizeStats(JSON.parse(raw) as ContextStats);
  } catch {
    return {
      turns: 0,
      agent_tokens: 0,
      wire_tokens: 0,
      tokens_saved: 0,
      cache_busts: 0,
      cache_stable_turns: 0,
      historian_calls: 0,
      historian_in_tokens: 0,
      historian_out_tokens: 0,
      sessions_purged: 0,
      historian_failures: 0,
      triggers_dropped: 0,
      compacted_source_tokens: 0,
      compacted_tier_tokens: 0,
      updated_at: new Date().toISOString(),
    };
  }
}

/**
 * Normalize a stats ledger read from disk: older ledgers predate the
 * ops-health counters, so absent keys are zeroed rather than `undefined`
 * (which would poison arithmetic in the stats summary).
 */
export function normalizeStats(raw: ContextStats): ContextStats {
  return {
    ...raw,
    historian_failures: raw.historian_failures ?? 0,
    triggers_dropped: raw.triggers_dropped ?? 0,
    compacted_source_tokens: raw.compacted_source_tokens ?? 0,
    compacted_tier_tokens: raw.compacted_tier_tokens ?? 0,
  };
}

/**
 * Merge a partial bump into the global ledger and write it back
 * atomically. The ledger is cumulative: purge deletes a session's files
 * but never its contribution to these numbers.
 */
export function bumpStats(
  configHome: string,
  bump: Partial<Omit<ContextStats, "updated_at">>,
): void {
  const stats = readStats(configHome);
  for (const [key, value] of Object.entries(bump)) {
    if (typeof value === "number" && key in stats) {
      (stats as unknown as Record<string, number>)[key] += value;
    }
  }
  stats.updated_at = new Date().toISOString();
  atomicWriteJson(statsPath(configHome), stats);
}

// ---------------------------------------------------------------------------
// Session store (in-memory hot state + JSONL durability)
// ---------------------------------------------------------------------------

/**
 * One live session: the raw messages, frozen compartments, and turn log,
 * with the durable files under `context/sessions/<uid>/`.
 *
 * The optimizer owns at most one SessionStore per proxy process (one
 * proxy = one session), created lazily on the first recognized request.
 */
export class SessionStore {
  readonly uid: string;
  readonly dir: string;
  private readonly configHome: string;
  private record: SessionRecord;
  private messages: StoredMessage[];
  private compartments: Compartment[];
  private turnCount = 0;

  constructor(configHome: string, record: SessionRecord, load: boolean) {
    this.configHome = configHome;
    this.uid = record.session_uid;
    this.dir = sessionDir(configHome, this.uid);
    this.record = record;
    this.messages = load ? readJsonl<StoredMessage>(this.messagesPath) : [];
    this.compartments = load
      ? readJsonl<Compartment>(this.compartmentsPath)
      : [];
    // Resume the turn counter across proxy restarts so tier aging
    // (a function of turns since creation) stays monotonic.
    this.turnCount = load ? readJsonl<TurnRecord>(this.turnsPath).length : 0;
  }

  get messagesPath(): string {
    return path.join(this.dir, "messages.jsonl");
  }

  get turnsPath(): string {
    return path.join(this.dir, "turns.jsonl");
  }

  get compartmentsPath(): string {
    return path.join(this.dir, "compartments.jsonl");
  }

  /** The in-memory raw messages (verbatim, in seq order). */
  get rawMessages(): readonly StoredMessage[] {
    return this.messages;
  }

  /** The frozen compartments (immutable once appended). */
  get frozenCompartments(): readonly Compartment[] {
    return this.compartments;
  }

  /** Highest seq covered by a compartment (0 when none). */
  get compactedUpto(): number {
    return this.compartments.length > 0
      ? this.compartments[this.compartments.length - 1].end_seq
      : 0;
  }

  get sessionRecord(): SessionRecord {
    return this.record;
  }

  /** Create a brand-new session directory and registry entry. */
  static create(
    configHome: string,
    record: Omit<SessionRecord, "message_count" | "compacted_upto" | "mc_active">,
  ): SessionStore {
    const sessions = readIndex(configHome);
    const full: SessionRecord = {
      ...record,
      message_count: 0,
      compacted_upto: 0,
      mc_active: false,
    };
    sessions.push(full);
    writeIndex(configHome, sessions);
    fs.mkdirSync(sessionDir(configHome, full.session_uid), {
      recursive: true,
    });
    return new SessionStore(configHome, full, false);
  }

  /** Append one verbatim message. Assigns the next seq. */
  pushMessage(content: unknown, contentHash: string, approxTokens: number): StoredMessage {
    const role = (content as { role?: unknown } | null)?.role;
    const message: StoredMessage = {
      seq: this.messages.length + 1,
      role: typeof role === "string" ? role : "unknown",
      content_hash: contentHash,
      content,
      approx_tokens: approxTokens,
    };
    this.messages.push(message);
    appendJsonl(this.messagesPath, message);

    this.record.message_count = this.messages.length;
    this.record.last_activity = new Date().toISOString();
    this.saveRecord();
    return message;
  }

  /**
   * Splice the transcript to a prefix length: keep seqs 1..keep, drop
   * the rest. Used only on mutated-resync (the host rewrote its
   * history; the incoming list is the new truth). The dropped tail is
   * moved to `orphaned.jsonl` first — raw material is never destroyed
   * (#3772), it just stops being served. Durably truncates the JSONL
   * file.
   */
  truncateTo(keep: number): void {
    if (keep >= this.messages.length) return;
    const orphanPath = path.join(this.dir, "orphaned.jsonl");
    for (const dropped of this.messages.slice(keep)) {
      appendJsonl(orphanPath, dropped);
    }
    this.messages = this.messages.slice(0, keep);
    this.record.message_count = this.messages.length;
    this.saveRecord();
    const remaining = this.messages.map((m) => JSON.stringify(m)).join("\n");
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.messagesPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, remaining + (remaining ? "\n" : ""));
    fs.renameSync(tmp, this.messagesPath);
  }

  /**
   * Drop compartments whose range extends past `maxSeq` — called after
   * {@link truncateTo} on mutated-resync, since compartments covering
   * dropped seqs no longer describe live history. Dropped compartments
   * are moved to `orphaned.jsonl` (they remain auditable; the raw
   * transcript they were derived from is intact, so a manual
   * re-compact can rebuild coverage).
   */
  truncateCompartmentsTo(maxSeq: number): void {
    const kept = this.compartments.filter((c) => c.end_seq <= maxSeq);
    if (kept.length === this.compartments.length) return;
    const orphanPath = path.join(this.dir, "orphaned.jsonl");
    for (const dropped of this.compartments) {
      if (dropped.end_seq > maxSeq) appendJsonl(orphanPath, dropped);
    }
    this.compartments = kept;
    const remaining = this.compartments.map((c) => JSON.stringify(c)).join("\n");
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.compartmentsPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, remaining + (remaining ? "\n" : ""));
    fs.renameSync(tmp, this.compartmentsPath);
    this.record.compacted_upto = this.compactedUpto;
    this.saveRecord();
  }

  /** Append a validated compartment (frozen — never rewritten). */
  addCompartment(compartment: Compartment): void {
    this.compartments.push(compartment);
    appendJsonl(this.compartmentsPath, compartment);

    this.record.compacted_upto = this.compactedUpto;
    this.record.last_activity = new Date().toISOString();
    this.saveRecord();
  }

  /** Append one turn record to turns.jsonl. */
  logTurn(
    turn: number,
    record: Omit<TurnRecord, "turn" | "at">,
  ): TurnRecord {
    const full: TurnRecord = {
      turn,
      at: new Date().toISOString(),
      ...record,
    };
    appendJsonl(this.turnsPath, full);
    this.turnCount += 1;
    return full;
  }

  get upstreamPath(): string {
    return path.join(this.dir, "upstream.jsonl");
  }

  /**
   * Append one upstream timing record to the sidecar. Joined to
   * turns.jsonl by request_id; written when the response stream ends —
   * later than the turn record, hence a separate append-only file.
   */
  logUpstream(record: Omit<UpstreamRecord, "at">): UpstreamRecord {
    const full: UpstreamRecord = {
      at: new Date().toISOString(),
      ...record,
    };
    appendJsonl(this.upstreamPath, full);
    return full;
  }

  get turns(): TurnRecord[] {
    return readJsonl<TurnRecord>(this.turnsPath);
  }

  get turnNumber(): number {
    return this.turnCount;
  }

  /** Persist the mutable registry fields (message count, activity). */
  saveRecord(): void {
    const sessions = readIndex(this.configHome);
    const idx = sessions.findIndex((s) => s.session_uid === this.uid);
    if (idx >= 0) {
      sessions[idx] = this.record;
      writeIndex(this.configHome, sessions);
    }
  }

  /** Mark this session as magic-context active (pass through forever). */
  markMcActive(): void {
    this.record.mc_active = true;
    this.saveRecord();
  }

  /** All turn records ever written for this session (for `context show`). */
  static readTurns(configHome: string, uid: string): TurnRecord[] {
    return readJsonl<TurnRecord>(path.join(sessionDir(configHome, uid), "turns.jsonl"));
  }

  /** All upstream timing records (sidecar joined to turns by request_id). */
  static readUpstream(configHome: string, uid: string): UpstreamRecord[] {
    return readJsonl<UpstreamRecord>(path.join(sessionDir(configHome, uid), "upstream.jsonl"));
  }

  /** All compartments (for `context show`). */
  static readCompartments(configHome: string, uid: string): Compartment[] {
    return readJsonl<Compartment>(path.join(sessionDir(configHome, uid), "compartments.jsonl"));
  }
}

// ---------------------------------------------------------------------------
// Purge (the only deletion path)
// ---------------------------------------------------------------------------

export interface PurgeResult {
  removed: string[];
  missing: string[];
}

/**
 * Delete one session's files and registry entry, bumping the purge
 * counter in the global ledger. The ledger's cumulative numbers survive.
 */
export function purgeSession(configHome: string, uid: string): PurgeResult {
  const sessions = readIndex(configHome);
  const idx = sessions.findIndex((s) => s.session_uid === uid);
  if (idx === -1) {
    return { removed: [], missing: [uid] };
  }
  sessions.splice(idx, 1);
  writeIndex(configHome, sessions);
  fs.rmSync(sessionDir(configHome, uid), { recursive: true, force: true });
  bumpStats(configHome, { sessions_purged: 1 });
  return { removed: [uid], missing: [] };
}

/** New request id (exported for the optimizer and tests). */
export { newRequestId };
