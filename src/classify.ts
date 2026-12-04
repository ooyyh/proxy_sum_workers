import type { IpClass } from "./types";

/**
 * IP 归属判定：家宽 / 机房 + 国家码。
 *   优先用 ip-api.com 的 hosting / countryCode（免费、无需 key、100 IP/次）
 *   失败时退回 ASN/ISP 关键词；国家码未知为 "--"。
 */
const DC_WORDS = [
  "hosting", "cloud", "data center", "datacenter", "data-centre", "server",
  "vps", "dedicated", "colocation", "colo", "amazon", "aws", "google",
  "microsoft", "azure", "digitalocean", "linode", "ovh", "hetzner", "vultr",
  "contabo", "alibaba", "aliyun", "tencent", "leaseweb", "choopa",
  "colocrossing", "m247", "psychz", "quadranet", "gcore", "oracle",
  "cloudflare", "akamai", "fastly", "upcloud", "scaleway", "idc", "cnservers",
  "hostkey", "serverhub", "zenlayer", "cogent", "hurricane electric", "ntt",
];

const RES_WORDS = [
  "telecom", "unicom", "broadband", "cable", "fiber", "fibre", "dsl",
  "internet service", "communications", "verizon", "comcast", "at&t",
  "charter", "cox", "centurylink", "vodafone", "deutsche telekom", "kddi",
  "softbank", "telstra", "rogers", "bell canada", "shaw", "telus",
  "virgin media", "talktalk", "sky broadband", "mobile", "cellular",
  "wireless", "china mobile", "china telecom", "china unicom", "isp",
];

function hit(text: string, words: string[]): boolean {
  const t = text.toLowerCase();
  return words.some((w) => t.includes(w));
}

export function classifyByText(
  hosting: boolean | undefined,
  asName: string,
  isp: string,
  org: string,
): IpClass {
  const blob = `${asName} ${isp} ${org}`.trim();
  if (hosting === true) return "d";
  if (hit(blob, DC_WORDS)) return "d";
  if (hit(blob, RES_WORDS)) return "r";
  return "d";
}

export interface IpInfo {
  cls: IpClass;
  cc: string;
}

interface IpApiRow {
  status?: string;
  query?: string;
  hosting?: boolean;
  countryCode?: string;
  as?: string;
  asname?: string;
  isp?: string;
  org?: string;
}

/** 最近一次分类失败原因（调试用） */
export let lastClassifyError = "";

/** 批量判定（最多 100 个 IP/次）；异常返回空 Map，调用方按机房兜底 */
export async function classifyIps(ips: string[]): Promise<Map<string, IpInfo>> {
  const out = new Map<string, IpInfo>();
  const unique = [...new Set(ips)].filter(Boolean).slice(0, 100);
  if (!unique.length) return out;

  try {
    lastClassifyError = "";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(
      "http://ip-api.com/batch?fields=status,query,hosting,countryCode,as,asname,isp,org",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(unique),
        signal: ctrl.signal,
      },
    );
    clearTimeout(timer);
    if (!res.ok) {
      lastClassifyError = `HTTP ${res.status}`;
      return out;
    }
    const rows = (await res.json()) as IpApiRow[];
    for (const r of rows) {
      if (!r || r.status !== "success" || !r.query) continue;
      const cc = (r.countryCode || "").toUpperCase().slice(0, 2) || "--";
      out.set(r.query, {
        cls: classifyByText(r.hosting, r.asname || r.as || "", r.isp || "", r.org || ""),
        cc,
      });
    }
  } catch (e) {
    lastClassifyError = e instanceof Error ? e.message : String(e);
  }
  return out;
}

/** 分块判定：一次调用最多 100 个，最多 3 批（300 个 IP） */
export async function classifyMany(
  ips: string[],
  maxBatches = 3,
): Promise<Map<string, IpInfo>> {
  const out = new Map<string, IpInfo>();
  const unique = [...new Set(ips)].filter(Boolean);
  if (!unique.length) return out;
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length && chunks.length < maxBatches; i += 100) {
    chunks.push(unique.slice(i, i + 100));
  }
  for (const c of chunks) {
    const m = await classifyIps(c);
    for (const [k, v] of m) out.set(k, v);
  }
  return out;
}