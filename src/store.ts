import type {
  AliveEntry,
  Candidate,
  IpClass,
  JunkEntry,
  Proto,
  Stats,
} from "./types";

export const K_STATE = "pool:state";
export const K_CAND = "pool:cand"; // 旧版全局池（迁移用）
export const K_ALIVE = "pool:alive";
export const K_JUNK = "pool:junk";
export const K_STATS = "pool:stats";
export const K_META = "pool:meta";

/** 分片 key：cand:0..N / cand:imp */
export function shardKey(src: number): string {
  return `cand:${src < 0 ? "imp" : src}`;
}

export const C2T: Record<string, Proto> = {
  h: "http",
  t: "https",
  "5": "socks5",
  "4": "socks4",
};
export const T2C: Record<Proto, string> = {
  http: "h",
  https: "t",
  socks5: "5",
  socks4: "4",
};

export const DEFAULT_STATS: Stats = {
  lastRun: 0,
  lastRunMs: 0,
  runs: 0,
  checked: 0,
  ok: 0,
  candidates: 0,
  alive: 0,
  junk: 0,
  cursor: 0,
  srcCursor: 0,
  shards: {},
  cursors: {},
  checkRot: 0,
  shardRot: 0,
  debt: {},
  sources: {},
};

/** ---------------- 紧凑行格式（省 CPU / 省 KV） ---------------- */

export function decodeCandidates(raw: string): Candidate[] {
  if (!raw) return [];
  const out: Candidate[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const f = line.split("|");
    if (f.length < 4) continue;
    const t = C2T[f[1]];
    if (!t) continue;
    out.push({
      p: f[0],
      t,
      seen: Number(f[2]) || 0,
      src: Number(f[3]) || 0,
    });
  }
  return out;
}

export function encodeCandidates(list: Candidate[]): string {
  const out: string[] = [];
  for (const c of list) out.push(`${c.p}|${T2C[c.t]}|${c.seen}|${c.src}`);
  return out.join("\n");
}

export function decodeAlive(raw: string): AliveEntry[] {
  if (!raw) return [];
  const out: AliveEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const f = line.split("|");
    if (f.length < 6) continue;
    const t = C2T[f[1]];
    if (!t) continue;
    out.push({
      p: f[0],
      t,
      ms: Number(f[2]) || 0,
      at: Number(f[3]) || 0,
      fails: Number(f[4]) || 0,
      cls: (f[5] === "r" ? "r" : "d") as IpClass,
      cc: f[6] || "--",
    });
  }
  return out;
}

export function encodeAlive(list: AliveEntry[]): string {
  const out: string[] = [];
  for (const a of list) {
    out.push(`${a.p}|${T2C[a.t]}|${a.ms}|${a.at}|${a.fails}|${a.cls}|${a.cc}`);
  }
  return out.join("\n");
}

export function decodeJunk(raw: string): JunkEntry[] {
  if (!raw) return [];
  const out: JunkEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const f = line.split("|");
    if (f.length < 5) continue;
    const t = C2T[f[1]];
    if (!t) continue;
    out.push({
      p: f[0],
      t,
      fails: Number(f[2]) || 0,
      at: Number(f[3]) || 0,
      err: f[4] || "",
    });
  }
  return out;
}

export function encodeJunk(list: JunkEntry[]): string {
  const out: string[] = [];
  for (const j of list) out.push(`${j.p}|${T2C[j.t]}|${j.fails}|${j.at}|${j.err}`);
  return out.join("\n");
}

/** ---------------- 合并 / 选批 / 结果 ---------------- */

export function mergeCandidates(
  old: Candidate[],
  incoming: Candidate[],
  max: number,
): Candidate[] {
  const map = new Map<string, Candidate>();
  for (const c of old) map.set(c.p, c);
  for (const c of incoming) {
    const prev = map.get(c.p);
    if (prev) {
      prev.t = c.t;
      prev.src = c.src;
    } else {
      map.set(c.p, c);
    }
  }
  let out = [...map.values()];
  if (out.length > max) {
    // 保留较新的
    out.sort((a, b) => b.seen - a.seen);
    out = out.slice(0, max);
  }
  return out;
}

export interface Pick {
  p: string;
  t: Proto;
  recheck: boolean;
}

export function pickBatch(
  cands: Candidate[],
  alive: AliveEntry[],
  cursor: number,
  batch: number,
  recheckSec: number,
  now: number,
): { picks: Pick[]; nextCursor: number } {
  const picks: Pick[] = [];
  const aliveSet = new Set(alive.map((a) => a.p));
  const cap = Math.floor(batch * 0.6);

  const stale = alive
    .filter((a) => now - a.at >= recheckSec)
    .sort((a, b) => a.at - b.at)
    .slice(0, cap);
  for (const a of stale) picks.push({ p: a.p, t: a.t, recheck: true });

  const n = cands.length;
  let i = n ? cursor % n : 0;
  let scanned = 0;
  while (picks.length < batch && scanned < n) {
    const c = cands[i];
    if (!aliveSet.has(c.p)) picks.push({ p: c.p, t: c.t, recheck: false });
    i = n ? (i + 1) % n : 0;
    scanned++;
  }
  return { picks, nextCursor: i };
}

export interface ResultItem {
  p: string;
  t: Proto;
  ok: boolean;
  ms: number;
  stage: string;
  cls?: IpClass;
  cc?: string;
}

export function applyResults(
  alive: AliveEntry[],
  junk: JunkEntry[],
  results: ResultItem[],
  opts: {
    now: number;
    ttlSec: number;
    junkTtlSec: number;
    maxAlive: number;
    maxJunk: number;
    /** 连续失败多少次才踢出存活池 */
    tolerance?: number;
  },
): { alive: AliveEntry[]; junk: JunkEntry[] } {
  const tol = opts.tolerance ?? 3;
  const aMap = new Map(alive.map((a) => [a.p, a]));
  const jMap = new Map(junk.map((j) => [j.p, j]));

  for (const r of results) {
    if (r.ok) {
      jMap.delete(r.p);
      const prev = aMap.get(r.p);
      aMap.set(r.p, {
        p: r.p,
        t: r.t,
        ms: r.ms,
        at: opts.now,
        fails: 0,
        cls: r.cls || prev?.cls || "d",
        cc: r.cc || prev?.cc || "--",
      });
      continue;
    }
    // 失败：已在存活池的先记一次失败，达到容忍次数才踢出
    const prev = aMap.get(r.p);
    if (prev) {
      prev.fails += 1;
      if (prev.fails < tol) continue;
      aMap.delete(r.p);
    }
    const j = jMap.get(r.p);
    jMap.set(r.p, {
      p: r.p,
      t: r.t,
      fails: (j?.fails || 0) + 1,
      at: opts.now,
      err: (prev ? "alive:" : "") + r.stage.slice(0, 20),
    });
  }

  let aOut = [...aMap.values()].filter(
    (a) => opts.now - a.at <= opts.ttlSec,
  );
  aOut.sort((a, b) => a.ms - b.ms);
  if (aOut.length > opts.maxAlive) aOut = aOut.slice(0, opts.maxAlive);

  let jOut = [...jMap.values()].filter(
    (j) => opts.now - j.at <= opts.junkTtlSec,
  );
  jOut.sort((a, b) => b.fails - a.fails || b.at - a.at);
  if (jOut.length > opts.maxJunk) jOut = jOut.slice(0, opts.maxJunk);

  return { alive: aOut, junk: jOut };
}