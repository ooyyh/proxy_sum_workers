import { checkProxy } from "./check";
import { classifyMany, lastClassifyError } from "./classify";
import { dashboardHtml } from "./dashboard";
import {
  clearCookieHeader,
  cookieHeader,
  isAuthed,
  loginHtml,
} from "./auth";
import { fetchSource, parseEndpoints, SOURCES } from "./sources";
import {
  applyResults,
  decodeAlive,
  decodeCandidates,
  decodeJunk,
  DEFAULT_STATS,
  encodeAlive,
  encodeCandidates,
  encodeJunk,
  K_ALIVE,
  K_CAND,
  K_JUNK,
  K_STATE,
  K_STATS,
  mergeCandidates,
  shardKey,
  type ResultItem,
} from "./store";
import type {
  AliveEntry,
  Candidate,
  IpClass,
  JunkEntry,
  Pool,
  Proto,
  Stats,
} from "./types";

export interface Env {
  PROXIES: KVNamespace;
  REFRESH_MINUTES: string;
  CHECK_BATCH: string;
  TIMEOUT_MS: string;
  MAX_SHARD: string;
  MAX_ALIVE: string;
  MAX_JUNK: string;
  ALIVE_TTL_HOURS: string;
  ALIVE_TOLERANCE: string;
  JUNK_TTL_HOURS: string;
  SOURCE_BATCH: string;
  FETCH_EVERY: string;
  MAX_SOURCE_CHARS: string;
  CONCURRENCY: string;
  CLASSIFY: string;
  ADMIN_TOKEN: string;
  DB: D1Database;
  SELF?: Fetcher;
  FANOUT: string;
  SELF_URL: string;
  INTERNAL_TOKEN: string;
}

const PROTO_RE = /^(http|https|socks4|socks5)$/;
const EP_RE = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})$/;

function num(v: string | undefined, d: number, min = 0, max = 1e9): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

function text(body: string, type = "text/plain; charset=utf-8") {
  return new Response(body, {
    headers: {
      "content-type": type,
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

function loadStats(raw: string | null): Stats {
  if (!raw) return { ...DEFAULT_STATS };
  try {
    const s = JSON.parse(raw) as Stats;
    return { ...DEFAULT_STATS, ...s, shards: s.shards || {}, cursors: s.cursors || {} };
  } catch {
    return { ...DEFAULT_STATS };
  }
}

function totalCandidates(stats: Stats): number {
  let n = 0;
  for (const v of Object.values(stats.shards)) n += v;
  return n;
}

interface PoolState {
  alive: AliveEntry[];
  junk: JunkEntry[];
  stats: Stats;
  legacy?: boolean;
}

/** 合并读取：pool:state 一个 key 装 alive + junk + stats（省 KV 写额度） */
async function loadPool(env: Env): Promise<PoolState> {
  const raw = await env.PROXIES.get(K_STATE);
  if (raw) {
    try {
      const d = JSON.parse(raw) as {
        a?: string;
        j?: string;
        s?: Partial<Stats>;
      };
      return {
        alive: decodeAlive(d.a || ""),
        junk: decodeJunk(d.j || ""),
        stats: loadStats(JSON.stringify(d.s || {})),
      };
    } catch {
      /* 落到旧格式 */
    }
  }
  const stats = loadStats(await env.PROXIES.get(K_STATS));
  const alive = decodeAlive((await env.PROXIES.get(K_ALIVE)) || "");
  const junk = decodeJunk((await env.PROXIES.get(K_JUNK)) || "");
  return { alive, junk, stats, legacy: true };
}

async function savePool(
  env: Env,
  alive: AliveEntry[],
  junk: JunkEntry[],
  stats: Stats,
): Promise<void> {
  await env.PROXIES.put(
    K_STATE,
    JSON.stringify({ a: encodeAlive(alive), j: encodeJunk(junk), s: stats }),
  );
}

function shardStats(stats: Stats) {
  return Object.entries(stats.shards)
    .map(([k, count]) => ({
      k,
      name: k === "imp" ? "手动导入" : SOURCES[Number(k)]?.note || `源 #${k}`,
      count,
    }))
    .sort((a, b) => b.count - a.count);
}

/** 旧版全局候选池 -> 分片（一次性迁移） */
async function migrateLegacy(env: Env, stats: Stats): Promise<boolean> {
  const legacy = await env.PROXIES.get(K_CAND);
  if (!legacy) return false;
  const items = decodeCandidates(legacy);
  const groups = new Map<string, Candidate[]>();
  for (const c of items) {
    const k = c.src >= 0 && c.src < SOURCES.length ? String(c.src) : "imp";
    (groups.get(k) || groups.set(k, []).get(k)!).push(c);
  }
  const max = num(env.MAX_SHARD, 3000, 100, 20_000);
  for (const [k, arr] of groups) {
    const idx = k === "imp" ? -1 : Number(k);
    const key = shardKey(idx);
    const old = decodeCandidates((await env.PROXIES.get(key)) || "");
    const merged = mergeCandidates(old, arr, max);
    await env.PROXIES.put(key, encodeCandidates(merged));
    stats.shards[k] = merged.length;
  }
  await env.PROXIES.delete(K_CAND);
  return true;
}

interface RunOpts {
  force?: boolean;
  checks?: number;
  sources?: number;
}

export async function runAggregation(
  env: Env,
  opts: RunOpts = {},
): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  const now = Math.floor(t0 / 1000);
  const pool = await loadPool(env);
  const stats = pool.stats;
  const alive = pool.alive;
  const junk = pool.junk;

  const refreshMin = num(env.REFRESH_MINUTES, 10, 1, 1440);
  if (!opts.force && stats.lastRun && now - stats.lastRun < refreshMin * 60) {
    return {
      skipped: true,
      nextInSec: refreshMin * 60 - (now - stats.lastRun),
    };
  }

  const migrated = await migrateLegacy(env, stats);

  // 1) 按源分片抓取（并行 fetch，解析仍串行省 CPU）
  //    免费版 KV 写有限：只有每 FETCH_EVERY 轮才抓源，其余轮次专注测活
  const fetchEvery = num(env.FETCH_EVERY, 4, 1, 24);
  const fetchDue =
    opts.sources !== undefined || stats.runs % fetchEvery === 0;
  const srcCount =
    opts.sources ?? (fetchDue ? num(env.SOURCE_BATCH, 1, 0, 4) : 0);
  const maxChars = num(env.MAX_SOURCE_CHARS, 300_000, 20_000, 1_000_000);
  const maxShard = num(env.MAX_SHARD, 5000, 100, 20_000);
  let shard: Candidate[] | null = null;
  let shardIdx = -1;
  let freshTotal = 0;

  const jobs: { idx: number; note: string }[] = [];
  for (let i = 0; i < srcCount; i++) {
    const idx = (stats.srcCursor + i) % SOURCES.length;
    jobs.push({ idx, note: SOURCES[idx].note });
  }
  const fetched = await Promise.all(
    jobs.map(async (j) => {
      try {
        const body = await fetchSource(SOURCES[j.idx].url, 15_000, maxChars);
        return { ...j, body, err: "" };
      } catch (e) {
        return {
          ...j,
          body: "",
          err: (e instanceof Error ? e.message : String(e)).slice(0, 80),
        };
      }
    }),
  );

  const writes: Promise<void>[] = [];
  for (const f of fetched) {
    if (f.err) {
      stats.sources[f.note] = { at: now, ok: false, count: 0, err: f.err };
      continue;
    }
    const items = parseEndpoints(f.body, f.idx, now, maxChars);
    freshTotal += items.length;
    const key = shardKey(f.idx);
    const old = decodeCandidates((await env.PROXIES.get(key)) || "");
    const merged = mergeCandidates(old, items, maxShard);
    writes.push(env.PROXIES.put(key, encodeCandidates(merged)));
    stats.shards[String(f.idx)] = merged.length;
    stats.sources[f.note] = { at: now, ok: true, count: items.length };
    shard = merged;
    shardIdx = f.idx;
  }
  if (writes.length) await Promise.all(writes);
  if (srcCount > 0) {
    stats.srcCursor = (stats.srcCursor + srcCount) % SOURCES.length;
  }

  // 没抓源（手动 /api/admin/run?sources=0）→ 用当前游标所在分片
  if (!shard) {
    shardIdx = stats.srcCursor % SOURCES.length;
    shard = decodeCandidates(
      (await env.PROXIES.get(shardKey(shardIdx))) || "",
    );
  }

  // 2) 选批次：先复测到期的存活，再按「欠账」比例分片扫描
  const batch = opts.checks ?? num(env.CHECK_BATCH, 120, 1, 200);
  const recheckSec = Math.max(600, refreshMin * 60 * 5);
  const picks: { p: string; t: Proto; recheck: boolean }[] = [];
  const seenPicks = new Set<string>();
  for (const a of alive
    .filter((x) => now - x.at >= recheckSec)
    .sort((x, y) => x.at - y.at)
    .slice(0, Math.floor(batch * 0.6))) {
    picks.push({ p: a.p, t: a.t, recheck: true });
    seenPicks.add(a.p);
  }

  // 按分片大小记「欠账」：大的多测、小的也不会饿死
  const totalC = Math.max(1, totalCandidates(stats));
  const debt = stats.debt || (stats.debt = {});
  for (const [k, n] of Object.entries(stats.shards)) {
    debt[k] = (debt[k] || 0) + 1 + (n / totalC) * batch;
  }
  const order = Object.keys(stats.shards)
    .filter((k) => (stats.shards[k] || 0) > 0)
    .sort((a, b) => (debt[b] || 0) - (debt[a] || 0))
    .slice(0, 3);

  let firstList: Candidate[] | null = null;
  let firstKey = order[0] || String(shardIdx);
  for (const k of order) {
    if (picks.length >= batch) break;
    const idxNum = k === "imp" ? -1 : Number(k);
    const list =
      idxNum === shardIdx && shard
        ? shard
        : decodeCandidates((await env.PROXIES.get(shardKey(idxNum))) || "");
    if (!firstList) firstList = list;
    if (!list.length) continue;
    const want = Math.max(
      1,
      Math.min(Math.floor(debt[k] || 0), batch - picks.length),
    );
    let got = 0;
    let i = (stats.cursors[k] || 0) % list.length;
    let scanned = 0;
    while (got < want && scanned < list.length) {
      const c = list[i];
      if (!seenPicks.has(c.p)) {
        picks.push({ p: c.p, t: c.t, recheck: false });
        seenPicks.add(c.p);
        got++;
      }
      i = (i + 1) % list.length;
      scanned++;
    }
    stats.cursors[k] = i;
    debt[k] = Math.max(0, (debt[k] || 0) - got);
  }

  // 兜底：欠账不足时用第一个分片补齐
  if (picks.length < batch && firstList && firstList.length) {
    const k = firstKey;
    let i = (stats.cursors[k] || 0) % firstList.length;
    let scanned = 0;
    while (picks.length < batch && scanned < firstList.length) {
      const c = firstList[i];
      if (!seenPicks.has(c.p)) {
        picks.push({ p: c.p, t: c.t, recheck: false });
        seenPicks.add(c.p);
      }
      i = (i + 1) % firstList.length;
      scanned++;
    }
    stats.cursors[k] = i;
  }

  // 3) 先分类（在测活消耗 subrequest 预算之前），再测活
  const needIps: string[] = [];
  for (const a of alive) {
    if (a.cc === "--") needIps.push(a.p.slice(0, a.p.lastIndexOf(":")));
  }
  for (const p of picks) {
    needIps.push(p.p.slice(0, p.p.lastIndexOf(":")));
  }
  let infoMap = new Map<string, { cls: IpClass; cc: string }>();
  if (needIps.length && num(env.CLASSIFY, 1, 0, 1) === 1) {
    infoMap = await classifyMany(needIps, 1);
  }

  // 4) 测活
  const timeout = num(env.TIMEOUT_MS, 4000, 500, 15_000);
  const conc = num(env.CONCURRENCY, 6, 1, 6);
  const prevAlive = new Map(alive.map((a) => [a.p, a]));
  const results: ResultItem[] = await mapPool(picks, conc, async (pick) => {
    const r = await checkProxy({ p: pick.p, t: pick.t }, timeout);
    return { p: pick.p, t: pick.t, ok: r.ok, ms: r.ms, stage: r.stage };
  });

  // 5) 应用分类结果
  for (const r of results) {
    if (!r.ok) continue;
    const prev = prevAlive.get(r.p);
    const ip = r.p.slice(0, r.p.lastIndexOf(":"));
    const info = infoMap.get(ip);
    r.cls = prev?.cls || info?.cls || "d";
    r.cc = prev?.cc && prev.cc !== "--" ? prev.cc : info?.cc || "--";
  }

  // 没被本轮复测到的老存活，也补上国家码
  for (const a of alive) {
    if (a.cc !== "--") continue;
    const info = infoMap.get(a.p.slice(0, a.p.lastIndexOf(":")));
    if (info) a.cc = info.cc;
  }

  // 5) 合并三池
  const applied = applyResults(alive, junk, results, {
    now,
    ttlSec: num(env.ALIVE_TTL_HOURS, 6, 1, 168) * 3600,
    junkTtlSec: num(env.JUNK_TTL_HOURS, 24, 1, 720) * 3600,
    maxAlive: num(env.MAX_ALIVE, 1000, 10, 5000),
    maxJunk: num(env.MAX_JUNK, 800, 10, 5000),
    tolerance: num(env.ALIVE_TOLERANCE, 3, 1, 10),
  });

  const okCount = results.filter((r) => r.ok).length;
  stats.lastRun = now;
  stats.lastRunMs = Date.now() - t0;
  stats.runs += 1;
  stats.checked += results.length;
  stats.ok += okCount;
  stats.candidates = totalCandidates(stats);
  stats.alive = applied.alive.length;
  stats.junk = applied.junk.length;

  await savePool(env, applied.alive, applied.junk, stats);
  if (pool.legacy) {
    await Promise.all([
      env.PROXIES.delete(K_ALIVE),
      env.PROXIES.delete(K_JUNK),
      env.PROXIES.delete(K_STATS),
    ]);
  }

  return {
    skipped: false,
    migrated,
    shard: shardIdx,
    sources: srcCount,
    fresh: freshTotal,
    candidates: stats.candidates,
    checked: results.length,
    ok: okCount,
    alive: applied.alive.length,
    residential: applied.alive.filter((a) => a.cls === "r").length,
    datacenter: applied.alive.filter((a) => a.cls === "d").length,
    junk: applied.junk.length,
    needIps: needIps.length,
    classified: infoMap.size,
    clsErr: lastClassifyError,
    sample: [...infoMap.entries()].slice(0, 2),
    ms: stats.lastRunMs,
  };
}

async function mergePending(env: Env): Promise<{
  alive: AliveEntry[];
  junk: JunkEntry[];
  stats: Stats;
  count: number;
  keys: string[];
}> {
  const pool = await loadPool(env);
  let rows: { k: string; v: string }[] = [];
  try {
    const rs = await env.DB.prepare(
      "SELECT k, v FROM results ORDER BY at LIMIT 100",
    ).all<{ k: string; v: string }>();
    rows = rs.results || [];
  } catch {
    rows = [];
  }
  if (!rows.length) {
    return { ...pool, count: 0, keys: [] };
  }
  const items: ResultItem[] = [];
  for (const r of rows) {
    try {
      const arr = JSON.parse(r.v) as ResultItem[];
      if (Array.isArray(arr)) items.push(...arr);
    } catch {
      /* 坏 blob 跳过 */
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const applied = applyResults(pool.alive, pool.junk, items, {
    now,
    ttlSec: num(env.ALIVE_TTL_HOURS, 12, 1, 168) * 3600,
    junkTtlSec: num(env.JUNK_TTL_HOURS, 12, 1, 720) * 3600,
    maxAlive: num(env.MAX_ALIVE, 1000, 10, 5000),
    maxJunk: num(env.MAX_JUNK, 2000, 10, 5000),
    tolerance: num(env.ALIVE_TOLERANCE, 3, 1, 10),
  });
  const stats = pool.stats;
  stats.alive = applied.alive.length;
  stats.junk = applied.junk.length;
  stats.checked += items.length;
  stats.ok += items.filter((i) => i.ok).length;
  return {
    alive: applied.alive,
    junk: applied.junk,
    stats,
    count: items.length,
    keys: rows.map((r) => r.k),
  };
}

/** 从分片里挑 need 条（欠账调度，最多读 6 个分片） */
async function pickForFanout(
  env: Env,
  stats: Stats,
  alive: AliveEntry[],
  need: number,
): Promise<{ p: string; t: Proto }[]> {
  const picks: { p: string; t: Proto }[] = [];
  const seen = new Set(alive.map((a) => a.p));
  const now = Math.floor(Date.now() / 1000);
  for (const a of alive
    .filter((x) => now - x.at >= 600)
    .sort((x, y) => x.at - y.at)
    .slice(0, Math.floor(need * 0.15))) {
    picks.push({ p: a.p, t: a.t });
    seen.add(a.p);
  }
  const totalC = Math.max(1, totalCandidates(stats));
  const debt = stats.debt || (stats.debt = {});
  for (const [k, n] of Object.entries(stats.shards)) {
    debt[k] = (debt[k] || 0) + 1 + (n / totalC) * need;
  }
  const order = Object.keys(stats.shards)
    .filter((k) => (stats.shards[k] || 0) > 0)
    .sort((a, b) => (debt[b] || 0) - (debt[a] || 0))
    .slice(0, 6);
  for (const k of order) {
    if (picks.length >= need) break;
    const idx = k === "imp" ? -1 : Number(k);
    const list = decodeCandidates((await env.PROXIES.get(shardKey(idx))) || "");
    if (!list.length) continue;
    let i = (stats.cursors[k] || 0) % list.length;
    let scanned = 0;
    while (picks.length < need && scanned < list.length) {
      const c = list[i];
      if (!seen.has(c.p)) {
        picks.push({ p: c.p, t: c.t });
        seen.add(c.p);
      }
      i = (i + 1) % list.length;
      scanned++;
    }
    stats.cursors[k] = i;
  }
  return picks;
}

/** 扇出：父任务合并上轮结果 -> 选批 -> 派发子 invocation */
async function runFanout(
  env: Env,
  force = false,
): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  const now = Math.floor(t0 / 1000);
  const refreshMin = num(env.REFRESH_MINUTES, 2, 1, 120);
  if (!force) {
    const before = await loadPool(env);
    if (before.stats.lastRun && now - before.stats.lastRun < refreshMin * 60) {
      return { skipped: true, nextInSec: refreshMin * 60 - (now - before.stats.lastRun) };
    }
  }

  const merged = await mergePending(env);
  const stats = merged.stats;
  const alive = merged.alive;
  const junk = merged.junk;

  // 抓源（每 FETCH_EVERY 轮一次）
  const fetchEvery = num(env.FETCH_EVERY, 8, 1, 24);
  if (stats.runs % fetchEvery === 0) {
    const idx = stats.srcCursor % SOURCES.length;
    const maxChars = num(env.MAX_SOURCE_CHARS, 300_000, 20_000, 1_000_000);
    try {
      const body = await fetchSource(SOURCES[idx].url, 15_000, maxChars);
      const items = parseEndpoints(body, idx, now, maxChars);
      const key = shardKey(idx);
      const old = decodeCandidates((await env.PROXIES.get(key)) || "");
      const mergedShard = mergeCandidates(
        old,
        items,
        num(env.MAX_SHARD, 8000, 100, 20_000),
      );
      await env.PROXIES.put(key, encodeCandidates(mergedShard));
      stats.shards[String(idx)] = mergedShard.length;
      stats.sources[SOURCES[idx].note] = { at: now, ok: true, count: items.length };
    } catch (e) {
      stats.sources[SOURCES[idx].note] = {
        at: now,
        ok: false,
        count: 0,
        err: (e instanceof Error ? e.message : String(e)).slice(0, 80),
      };
    }
    stats.srcCursor = (stats.srcCursor + 1) % SOURCES.length;
  }

  const fanout = num(env.FANOUT, 20, 1, 30);
  const childBatch = 40;
  const need = fanout * childBatch;
  const picks = await pickForFanout(env, stats, alive, need);
  const chunks: { p: string; t: Proto }[][] = [];
  for (let i = 0; i < picks.length; i += childBatch) {
    chunks.push(picks.slice(i, i + childBatch));
  }

  stats.runs += 1;
  stats.lastRun = now;
  stats.lastRunMs = Date.now() - t0;
  stats.candidates = totalCandidates(stats);
  stats.alive = alive.length;
  stats.junk = junk.length;
  await savePool(env, alive, junk, stats);

  // 合并过的结果行删掉（在状态落盘之后）
  if (merged.keys.length) {
    try {
      await env.DB.prepare(
        `DELETE FROM results WHERE k IN (${merged.keys.map(() => "?").join(",")})`,
      ).bind(...merged.keys).run();
    } catch {
      /* 下轮会再合并一次，幂等 */
    }
  }

  // 派发
  let spawned = 0;
  let childErr = "";
  const base = env.SELF_URL || "";
  if (base && chunks.length) {
    const runId = `${now}`;
    const res = await Promise.allSettled(
      chunks.map((c, i) => {
        const init: RequestInit = {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal": env.INTERNAL_TOKEN,
          },
          body: JSON.stringify({ id: `${runId}-${i}`, items: c }),
        };
        const p = env.SELF
          ? env.SELF.fetch("https://self.internal/api/internal/check", init)
          : fetch(`${base}/api/internal/check`, init);
        return p.then(async (r) => ({
          status: r.status,
          body: (await r.text()).slice(0, 160),
        }));
      }),
    );
    for (const r of res) {
      if (r.status === "fulfilled" && r.value.status === 200) {
        spawned += 1;
      } else if (!childErr) {
        childErr =
          r.status === "fulfilled"
            ? `${r.value.status} ${r.value.body}`
            : String(r.reason).slice(0, 160);
      }
    }
  }

  return {
    skipped: false,
    merged: merged.count,
    picked: picks.length,
    chunks: chunks.length,
    spawned,
    childErr,
    fanout,
    ms: Date.now() - t0,
  };
}

async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type,authorization,x-admin-token",
      },
    });
  }

  if (path === "/" || path === "/index.html") {
    return isAuthed(req, url, env.ADMIN_TOKEN)
      ? text(dashboardHtml(), "text/html; charset=utf-8")
      : text(loginHtml(), "text/html; charset=utf-8");
  }

  if (path === "/api/auth/login" && req.method === "POST") {
    let token = "";
    try {
      const body = (await req.json()) as { token?: string };
      token = String(body.token || "");
    } catch {
      token = "";
    }
    if (env.ADMIN_TOKEN && token !== env.ADMIN_TOKEN) {
      return json({ error: "unauthorized" }, 401);
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": cookieHeader(token),
      },
    });
  }

  if (path === "/api/auth/logout") {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": clearCookieHeader(),
      },
    });
  }

  if (path === "/health") {
    const poolState = await loadPool(env);
    const stats = poolState.stats;
    const alive = poolState.alive;
    const junk = poolState.junk;
    return json({
      ok: true,
      alive: alive.length,
      junk: junk.length,
      candidates: totalCandidates(stats),
      lastRun: stats.lastRun,
    });
  }

  if (path === "/api/internal/check" && req.method === "POST") {
    if (
      env.INTERNAL_TOKEN &&
      req.headers.get("x-internal") !== env.INTERNAL_TOKEN
    ) {
      return json({ error: "unauthorized" }, 401);
    }
    let body: { id?: string; items?: { p: string; t: Proto }[] } = {};
    try {
      body = (await req.json()) as typeof body;
    } catch {
      body = {};
    }
    const items = (body.items || [])
      .filter((i) => EP_RE.test(i.p) && PROTO_RE.test(String(i.t)))
      .slice(0, 44);
    if (!items.length) return json({ ok: true, checked: 0 });
    const timeout = num(env.TIMEOUT_MS, 4000, 500, 15_000);
    const results: ResultItem[] = await mapPool(items, 6, async (it) => {
      const r = await checkProxy({ p: it.p, t: it.t }, timeout);
      return { p: it.p, t: it.t, ok: r.ok, ms: r.ms, stage: r.stage };
    });
    const ips = results.map((r) => r.p.slice(0, r.p.lastIndexOf(":")));
    const info =
      num(env.CLASSIFY, 1, 0, 1) === 1
        ? await classifyMany(ips, 1)
        : new Map<string, { cls: IpClass; cc: string }>();
    for (const r of results) {
      const i = info.get(r.p.slice(0, r.p.lastIndexOf(":")));
      r.cls = i?.cls || "d";
      r.cc = i?.cc || "--";
    }
    const id = body.id || `${Date.now()}`;
    await env.DB.prepare(
      "INSERT OR REPLACE INTO results(k,v,at) VALUES(?,?,?)",
    )
      .bind(`res:${id}`, JSON.stringify(results), Math.floor(Date.now() / 1000))
      .run();
    return json({
      ok: true,
      id,
      checked: results.length,
      alive: results.filter((r) => r.ok).length,
    });
  }

  if (path.startsWith("/api/") && !isAuthed(req, url, env.ADMIN_TOKEN)) {
    return json({ error: "unauthorized" }, 401);
  }

  if (path === "/api/stats") {
    const poolState = await loadPool(env);
    const stats = poolState.stats;
    const alive = poolState.alive;
    const junk = poolState.junk;
    const byProto: Record<string, number> = {};
    const byCls = { r: 0, d: 0 };
    const byCountry: Record<string, number> = {};
    for (const a of alive) {
      byProto[a.t] = (byProto[a.t] || 0) + 1;
      byCls[a.cls] += 1;
      byCountry[a.cc] = (byCountry[a.cc] || 0) + 1;
    }
    const covSum = Object.values(stats.cursors || {}).reduce(
      (x, y) => x + y,
      0,
    );
    const coverage = stats.candidates
      ? Math.min(100, Math.round((covSum / stats.candidates) * 100))
      : 0;
    return json({
      alive: alive.length,
      candidates: totalCandidates(stats),
      coverage,
      refreshMinutes: num(env.REFRESH_MINUTES, 10),
      pools: { residential: byCls.r, datacenter: byCls.d, junk: junk.length },
      byProto,
      countries: Object.entries(byCountry)
        .map(([cc, n]) => ({ cc, n }))
        .sort((a, b) => b.n - a.n),
      shards: shardStats(stats),
      stats,
    });
  }

  if (path === "/api/sources") {
    const { stats } = await loadPool(env);
    return json({
      cursor: stats.srcCursor,
      sources: SOURCES.map((s, i) => ({
        i,
        note: s.note,
        url: s.url,
        ...(stats.sources[s.note] || { at: 0, ok: false, count: 0 }),
      })),
    });
  }

  if (path === "/api/list") {
    const pool = url.searchParams.get("pool") || "residential";
    const limit = num(url.searchParams.get("limit") || "50", 50, 1, 300);
    const offset = num(url.searchParams.get("offset") || "0", 0, 0, 100_000);
    const proto = url.searchParams.get("proto") || "";

    if (pool === "candidates") {
      const srcParam = url.searchParams.get("src") || "0";
      const idx = srcParam === "imp" ? -1 : num(srcParam, 0, 0, SOURCES.length - 1);
      const list = decodeCandidates(
        (await env.PROXIES.get(shardKey(idx))) || "",
      );
      return json({
        pool,
        src: srcParam,
        total: list.length,
        data: list.slice(offset, offset + limit),
      });
    }

    if (pool === "junk") {
      let junk = (await loadPool(env)).junk;
      if (proto && PROTO_RE.test(proto)) junk = junk.filter((j) => j.t === proto);
      return json({
        pool,
        total: junk.length,
        data: junk.slice(offset, offset + limit),
      });
    }

    const cls: IpClass = pool === "datacenter" ? "d" : "r";
    const country = (url.searchParams.get("country") || "").toUpperCase();
    let alive = (await loadPool(env)).alive;
    alive = alive.filter((a) => a.cls === cls);
    if (proto && PROTO_RE.test(proto)) alive = alive.filter((a) => a.t === proto);
    if (country && country !== "ALL") {
      alive = alive.filter((a) => a.cc === country);
    }
    return json({
      pool,
      total: alive.length,
      data: alive.slice(offset, offset + limit),
    });
  }

  if (path === "/api/random") {
    const pool = url.searchParams.get("pool") || "residential";
    const n = num(url.searchParams.get("n") || "1", 1, 1, 50);
    const country = (url.searchParams.get("country") || "").toUpperCase();
    let alive = (await loadPool(env)).alive;
    if (pool === "residential" || pool === "datacenter") {
      const cls = pool === "residential" ? "r" : "d";
      alive = alive.filter((a) => a.cls === cls);
    }
    if (country && country !== "ALL") {
      alive = alive.filter((a) => a.cc === country);
    }
    const picks: unknown[] = [];
    for (let i = 0; i < n && alive.length; i++) {
      picks.push(alive.splice(Math.floor(Math.random() * alive.length), 1)[0]);
    }
    return json({ pool, data: picks });
  }

  if (path === "/api/export") {
    const pool = url.searchParams.get("pool") || "all";
    const format = url.searchParams.get("format") || "txt";
    const country = (url.searchParams.get("country") || "").toUpperCase();
    let alive = (await loadPool(env)).alive;
    if (pool === "residential" || pool === "datacenter") {
      const cls = pool === "residential" ? "r" : "d";
      alive = alive.filter((a) => a.cls === cls);
    }
    if (country && country !== "ALL") {
      alive = alive.filter((a) => a.cc === country);
    }
    if (format === "json") return json({ pool, data: alive });
    if (format === "proxy") {
      return text(alive.map((a) => `${a.t}://${a.p}`).join("\n") + "\n");
    }
    return text(alive.map((a) => a.p).join("\n") + "\n");
  }

  if (path === "/api/check") {
    const p = url.searchParams.get("p") || "";
    const t = (url.searchParams.get("t") || "http") as Proto;
    if (!EP_RE.test(p) || !PROTO_RE.test(t)) {
      return json({ error: "bad params: p=ip:port&t=http|https|socks4|socks5" }, 400);
    }
    const timeout = num(url.searchParams.get("timeout") || "4000", 4000, 500, 15_000);
    const r = await checkProxy({ p, t }, timeout);
    return json({ p, t, ...r });
  }

  // ---------------- admin ----------------
  if (path.startsWith("/api/admin/")) {
    if (!isAuthed(req, url, env.ADMIN_TOKEN)) {
      return json({ error: "unauthorized" }, 401);
    }

    if (path === "/api/admin/verify") return json({ ok: true });

    if (path === "/api/admin/fanout") {
      const out = await runFanout(env, true);
      return json({ ok: true, ...out });
    }

    if (path === "/api/admin/debug-classify") {
      const ips = (url.searchParams.get("ips") ||
        url.searchParams.get("ip") ||
        "1.1.1.1")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 100);
      try {
        const r = await fetch(
          "http://ip-api.com/batch?fields=status,query,hosting,countryCode,as,asname,isp,org",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(ips),
          },
        );
        const body = await r.text();
        const info = await classifyMany(ips, 1);
        return json({
          n: ips.length,
          status: r.status,
          mapped: info.size,
          body: body.slice(0, 800),
          sample: [...info.entries()].slice(0, 3),
        });
      } catch (e) {
        return json({
          n: ips.length,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    if (path === "/api/admin/run") {
      const checks = num(url.searchParams.get("checks") || "12", 12, 1, 1000);
      const sources = num(
        url.searchParams.get("sources") || "1",
        1,
        0,
        SOURCES.length,
      );
      const out = await runAggregation(env, { force: true, checks, sources });
      return json({ ok: true, ...out });
    }

    if (path === "/api/admin/import") {
      const remote = url.searchParams.get("url") || "";
      let body = "";
      if (remote) {
        try {
          body = await fetchSource(
            remote,
            20_000,
            num(env.MAX_SOURCE_CHARS, 200_000, 20_000, 1_000_000),
          );
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : String(e) }, 502);
        }
      } else {
        body = await req.text();
      }
      const incoming = parseEndpoints(
        body,
        -1,
        Math.floor(Date.now() / 1000),
        num(env.MAX_SOURCE_CHARS, 200_000, 20_000, 1_000_000),
      );
      const key = shardKey(-1);
      const old = decodeCandidates((await env.PROXIES.get(key)) || "");
      const merged = mergeCandidates(
        old,
        incoming,
        num(env.MAX_SHARD, 3000, 100, 20_000),
      );
      await env.PROXIES.put(key, encodeCandidates(merged));
      const poolState = await loadPool(env);
      const stats = poolState.stats;
      stats.shards["imp"] = merged.length;
      stats.candidates = totalCandidates(stats);
      await savePool(env, poolState.alive, poolState.junk, stats);
      return json({ ok: true, imported: incoming.length, candidates: stats.candidates });
    }

    if (path === "/api/admin/delete") {
      const p = url.searchParams.get("p") || "";
      const pool = url.searchParams.get("pool") || "residential";
      if (!EP_RE.test(p)) return json({ error: "bad p" }, 400);
      const poolState = await loadPool(env);
      const stats = poolState.stats;
      let alive = poolState.alive;
      let junk = poolState.junk;
      if (pool === "junk") {
        junk = junk.filter((j) => j.p !== p);
        stats.junk = junk.length;
      } else if (pool === "datacenter" || pool === "residential") {
        alive = alive.filter((a) => a.p !== p);
        stats.alive = alive.length;
      } else {
        return json({ error: "bad pool" }, 400);
      }
      await savePool(env, alive, junk, stats);
      return json({ ok: true, p, pool });
    }

    if (path === "/api/admin/clear-junk") {
      const poolState = await loadPool(env);
      const stats = poolState.stats;
      stats.junk = 0;
      await savePool(env, poolState.alive, [], stats);
      return json({ ok: true, cleared: "junk" });
    }

    if (path === "/api/admin/reset") {
      const what = url.searchParams.get("what") || "cursor";
      const poolState = await loadPool(env);
      const stats = poolState.stats;
      let junk = poolState.junk;
      if (what === "cursor" || what === "all") {
        stats.cursor = 0;
        stats.srcCursor = 0;
        stats.cursors = {};
      }
      if (what === "junk" || what === "all") {
        junk = [];
        stats.junk = 0;
      }
      await savePool(env, poolState.alive, junk, stats);
      return json({ ok: true, what });
    }

    // 一次性把全部 18 个源拉进分片（付费版/本地可用）
    if (path === "/api/admin/pull-all") {
      const limit = num(url.searchParams.get("sources") || "18", 18, 1, SOURCES.length);
      const checks = num(url.searchParams.get("checks") || "0", 0, 0, 40);
      const out = await runAggregation(env, {
        force: true,
        checks,
        sources: limit,
      });
      return json({ ok: true, ...out });
    }
  }

  return json({ error: "not found", path }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await handle(req, env);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const out = env.SELF_URL ? await runFanout(env) : await runAggregation(env);
    console.log("cron", JSON.stringify(out));
  },
} satisfies ExportedHandler<Env>;