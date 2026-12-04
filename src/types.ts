export type Proto = "http" | "https" | "socks4" | "socks5";

/** 家宽 / 机房 */
export type IpClass = "r" | "d";

export type Pool = "residential" | "datacenter" | "junk";

/** 候选代理（抓取到的原始条目） */
export interface Candidate {
  /** host:port */
  p: string;
  t: Proto;
  /** 首次入库（epoch 秒） */
  seen: number;
  /** 来源索引（SOURCES 下标） */
  src: number;
}

/** 存活代理 */
export interface AliveEntry {
  p: string;
  t: Proto;
  /** 握手 + 端到端请求耗时（ms） */
  ms: number;
  /** 最后成功（epoch 秒） */
  at: number;
  /** 连续失败次数 */
  fails: number;
  /** r=家宽 d=机房 */
  cls: IpClass;
  /** 国家/地区码（ISO 3166-1 alpha-2，未知为 --） */
  cc: string;
}

/** 垃圾池：最近测活失败的候选 */
export interface JunkEntry {
  p: string;
  t: Proto;
  fails: number;
  at: number;
  /** 失败阶段简码 */
  err: string;
}

export interface SourceStat {
  at: number;
  ok: boolean;
  count: number;
  err?: string;
}

export interface Stats {
  lastRun: number;
  lastRunMs: number;
  runs: number;
  checked: number;
  ok: number;
  candidates: number;
  alive: number;
  junk: number;
  cursor: number;
  srcCursor: number;
  /** 每个源分片的候选数量 */
  shards: Record<string, number>;
  /** 每个源分片的测活游标 */
  cursors: Record<string, number>;
  /** 大分片轮转指针 */
  checkRot: number;
  /** 轮转分片指针（保证 18 个源都能被测到） */
  shardRot: number;
  /** 各分片的测活欠账（按大小比例调度） */
  debt: Record<string, number>;
  sources: Record<string, SourceStat>;
}