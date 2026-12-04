import type { Candidate, Proto } from "./types";

/**
 * 源站清单（来自 proxy_endpoints.txt 的前 18 行）。
 * auto = 按 Content-Type 判断，text/html/json 全走同一个正则解析。
 */
export const SOURCES: { url: string; note: string }[] = [
  {
    url: "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt",
    note: "proxifly socks5",
  },
  {
    url: "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt",
    note: "proxifly http",
  },
  {
    url: "https://raw.githubusercontent.com/Dahono-com/free-proxy-list/main/proxies/http.txt",
    note: "dahono http",
  },
  {
    url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    note: "thespeedx http",
  },
  {
    url: "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/all.txt",
    note: "proxmint all",
  },
  {
    url: "https://freeproxyhub.net/api/v1/proxies?protocol=all&format=txt&limit=1000",
    note: "freeproxyhub",
  },
  {
    url: "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/http.txt",
    note: "iplocate http",
  },
  {
    url: "https://api.proxora.io/api/tools/free-proxies?per_page=500&format=txt",
    note: "proxora",
  },
  { url: "https://api.proxyscraper.com/v1/http.txt", note: "proxyscraper http" },
  {
    url: "https://api.proxyscraper.com/v1/socks5.txt",
    note: "proxyscraper socks5",
  },
  {
    url: "https://proxylist.geonode.com/api/proxy-list?limit=100&page=1&sort_by=lastChecked&sort_type=desc",
    note: "geonode",
  },
  { url: "https://proxy.skuuy.com/api/proxies", note: "skuuy" },
  {
    url: "https://litport.net/api/free-proxy?limit=1000&sortBy=responseTimeMs_asc",
    note: "litport",
  },
  {
    url: "https://hproxy.com/api/proxy-list?format=json&limit=10000",
    note: "hproxy",
  },
  {
    url: "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text",
    note: "proxyscrape v4",
  },
  {
    url: "https://proxynest.live/api/proxies?protocol=all&limit=200&sort=latency",
    note: "proxynest",
  },
  { url: "https://rapidproxylist.org/", note: "rapidproxylist (html)" },
  { url: "https://hotproxylist.info/", note: "hotproxylist (html)" },
];

const LOCAL: Proto[] = ["http", "https", "socks4", "socks5"];

/** 带协议前缀或裸 ip:port，一次扫描（比两次 matchAll 快一倍） */
const ENDPOINT_RE =
  /(?:(https?|socks4|socks5):\/\/)?(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})/g;

function validIp(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every((x) => {
    const n = Number(x);
    return Number.isInteger(n) && n >= 0 && n <= 255 && String(n) === x;
  });
}

function validPort(p: number): boolean {
  return Number.isInteger(p) && p > 0 && p <= 65535;
}

function normProto(v: unknown): Proto | null {
  if (typeof v === "string") {
    const s = v.toLowerCase();
    if (s.includes("socks5")) return "socks5";
    if (s.includes("socks4")) return "socks4";
    if (s.includes("https")) return "https";
    if (s.includes("http")) return "http";
    return null;
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      const p = normProto(x);
      if (p) return p;
    }
  }
  return null;
}

/** JSON 源：对象里 ip / host 与 port 分开的格式 */
function walkJson(
  node: unknown,
  out: Candidate[],
  seen: Set<string>,
  srcIndex: number,
  now: number,
  depth = 0,
): void {
  if (!node || depth > 6) return;
  if (Array.isArray(node)) {
    for (const x of node) walkJson(x, out, seen, srcIndex, now, depth + 1);
    return;
  }
  if (typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  const ip = o.ip ?? o.host ?? o.address ?? o.ip_address ?? o.hostname;
  const port = o.port ?? o.proxy_port ?? o.proxyPort;
  if (typeof ip === "string" && (typeof port === "number" || typeof port === "string")) {
    const pn = Number(port);
    if (validIp(ip) && validPort(pn)) {
      const key = `${ip}:${pn}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          p: key,
          t: normProto(o.protocol ?? o.protocols ?? o.type ?? o.proto) || "http",
          src: srcIndex,
          seen: now,
        });
      }
    }
  }
  for (const v of Object.values(o)) {
    if (v && typeof v === "object") walkJson(v, out, seen, srcIndex, now, depth + 1);
  }
}

/** 解析可能被截断的 JSON（数组 / 对象），解析不出来返回 null */
function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    /* 截断，继续 */
  }
  const last = text.lastIndexOf("}");
  if (last > 0) {
    const head = text.trimStart()[0];
    const sliced = text.slice(0, last + 1) + (head === "[" ? "]" : "");
    try {
      return JSON.parse(sliced);
    } catch {
      /* 继续兜底 */
    }
  }
  // 兜底：逐个平坦对象解析
  const arr: unknown[] = [];
  const re = /\{[^{}]*\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    try {
      arr.push(JSON.parse(m[0]));
    } catch {
      /* 跳过坏对象 */
    }
  }
  return arr.length ? arr : null;
}

/**
 * 从任意文本（txt / json / html）里抽出代理端点。
 * 单次正则扫描；JSON 再走字段解析（ip/host + port 分开的格式，支持截断）。
 */
export function parseEndpoints(
  text: string,
  srcIndex: number,
  now: number,
  maxChars = 200_000,
): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const t = text.length > maxChars ? text.slice(0, maxChars) : text;
  ENDPOINT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ENDPOINT_RE.exec(t)) !== null) {
    const proto = (m[1] || "http").toLowerCase() as Proto;
    const ip = m[2];
    const port = Number(m[3]);
    if (!LOCAL.includes(proto) || !validIp(ip) || !validPort(port)) continue;
    const p = `${ip}:${port}`;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push({ p, t: proto, src: srcIndex, seen: now });
  }

  const head = t.trimStart()[0];
  if (head === "{" || head === "[") {
    const parsed = tryParseJson(t);
    if (parsed) walkJson(parsed, out, seen, srcIndex, now);
  }
  return out;
}

/** 拉取一个源站，带超时与大小上限 */
export async function fetchSource(
  url: string,
  timeoutMs = 15_000,
  maxBytes = 2_000_000,
): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
        accept: "text/plain,text/html,application/json,*/*",
      },
      redirect: "follow",
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    const slice = buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(
      slice,
    );
  } finally {
    clearTimeout(timer);
  }
}
