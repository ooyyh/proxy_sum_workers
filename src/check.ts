import { connect } from "cloudflare:sockets";
import type { Proto } from "./types";

/** 端到端校验目标：Cloudflare 的 204 端点 */
const TARGET_HOST = "cp.cloudflare.com";
const TARGET_PATH = "/generate_204";

export interface CheckResult {
  ok: boolean;
  ms: number;
  stage: string;
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBufferLike> {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function indexOf(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  if (ms <= 0) return Promise.reject(new Error(`timeout:${what}`));
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout:${what}`)), ms),
    ),
  ]);
}

class SockReader {
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }

  private async fill(deadline: number) {
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error("timeout");
    const { value, done } = await withTimeout(
      this.reader.read(),
      remain,
      "read",
    );
    if (done || !value) throw new Error("closed");
    this.buf = concat([this.buf, value]);
    if (this.buf.length > 131072) throw new Error("response-too-large");
  }

  async exact(n: number, deadline: number): Promise<Uint8Array> {
    while (this.buf.length < n) await this.fill(deadline);
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  /** 读到 needle（含）并返回文本，剩余字节留在缓冲里 */
  async until(needle: string, deadline: number): Promise<string> {
    const n = new TextEncoder().encode(needle);
    for (;;) {
      const idx = indexOf(this.buf, n);
      if (idx >= 0) {
        const end = idx + n.length;
        const out = this.buf.slice(0, end);
        this.buf = this.buf.slice(end);
        return new TextDecoder().decode(out);
      }
      await this.fill(deadline);
    }
  }
}

function statusOf(head: string): number {
  const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
  return m ? Number(m[1]) : 0;
}

/**
 * 测活：
 *   HTTP/HTTPS 代理 → CONNECT cp.cloudflare.com:80 → GET /generate_204 → 必须 204
 *   SOCKS5        → 握手 + CONNECT → 同样 GET → 必须 204
 *   SOCKS4        → 握手成功（0x5A）即算活（SOCKS4 不支持域名）
 */
export async function checkProxy(
  proxy: { p: string; t: Proto },
  timeoutMs: number,
): Promise<CheckResult> {
  const t0 = Date.now();
  const deadline = t0 + timeoutMs;
  const idx = proxy.p.lastIndexOf(":");
  const host = proxy.p.slice(0, idx);
  const port = Number(proxy.p.slice(idx + 1));
  const enc = new TextEncoder();

  let sock: ReturnType<typeof connect> | undefined;
  try {
    sock = connect({ hostname: host, port });
    await withTimeout(sock.opened, timeoutMs, "connect");
    const writer = sock.writable.getWriter();
    const reader = new SockReader(sock.readable.getReader());

    if (proxy.t === "socks5") {
      await writer.write(new Uint8Array([0x05, 0x01, 0x00]));
      const hello = await reader.exact(2, deadline);
      if (hello[0] !== 0x05 || hello[1] !== 0x00) {
        return { ok: false, ms: Date.now() - t0, stage: "socks5-auth" };
      }
      const hb = enc.encode(TARGET_HOST);
      const req = new Uint8Array(7 + hb.length);
      req.set([0x05, 0x01, 0x00, 0x03, hb.length], 0);
      req.set(hb, 5);
      req[5 + hb.length] = 0;
      req[6 + hb.length] = 80;
      await writer.write(req);
      const rep = await reader.exact(4, deadline);
      if (rep[1] !== 0x00) {
        return { ok: false, ms: Date.now() - t0, stage: "socks5-connect" };
      }
      if (rep[3] === 0x01) await reader.exact(4 + 2, deadline);
      else if (rep[3] === 0x03) {
        const l = (await reader.exact(1, deadline))[0];
        await reader.exact(l + 2, deadline);
      } else if (rep[3] === 0x04) await reader.exact(16 + 2, deadline);
    } else if (proxy.t === "socks4") {
      await writer.write(
        new Uint8Array([0x04, 0x01, 0x00, 0x50, 1, 1, 1, 1, 0x00]),
      );
      const rep = await reader.exact(8, deadline);
      if (rep[1] !== 0x5a) {
        return { ok: false, ms: Date.now() - t0, stage: "socks4-connect" };
      }
      return { ok: true, ms: Date.now() - t0, stage: "socks4" };
    } else {
      await writer.write(
        enc.encode(
          `CONNECT ${TARGET_HOST}:80 HTTP/1.1\r\n` +
            `Host: ${TARGET_HOST}:80\r\n` +
            `Proxy-Connection: keep-alive\r\n\r\n`,
        ),
      );
      const head = await reader.until("\r\n\r\n", deadline);
      const st = statusOf(head);
      if (st !== 200) {
        // 有些 HTTP 代理不支持 CONNECT，只能转发绝对 URL
        await writer.write(
          enc.encode(
            `GET http://${TARGET_HOST}${TARGET_PATH} HTTP/1.1\r\n` +
              `Host: ${TARGET_HOST}\r\nConnection: close\r\n\r\n`,
          ),
        );
        const head2 = await reader.until("\r\n\r\n", deadline);
        const st2 = statusOf(head2);
        return st2 === 204
          ? { ok: true, ms: Date.now() - t0, stage: "http-forward" }
          : { ok: false, ms: Date.now() - t0, stage: `http-${st2 || st}` };
      }
    }

    // 隧道已建立：发一个真实请求，必须拿到 204
    await writer.write(
      enc.encode(
        `GET ${TARGET_PATH} HTTP/1.1\r\n` +
          `Host: ${TARGET_HOST}\r\nConnection: close\r\n\r\n`,
      ),
    );
    const head = await reader.until("\r\n\r\n", deadline);
    const st = statusOf(head);
    return st === 204
      ? { ok: true, ms: Date.now() - t0, stage: "tunnel" }
      : { ok: false, ms: Date.now() - t0, stage: `tunnel-${st}` };
  } catch (e) {
    return {
      ok: false,
      ms: Date.now() - t0,
      stage: e instanceof Error ? e.message : String(e),
    };
  } finally {
    try {
      sock?.close();
    } catch {
      /* ignore */
    }
  }
}
