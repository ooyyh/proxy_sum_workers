# proxy_sum_workers

Cloudflare Workers **免费版** 上的代理池：18 个源自动抓取 → TCP 握手测活 → **家宽 / 机房 / 垃圾** 三池 + 国家/地区分类 → 管理面板。

核心难点是免费版的两个硬限制，本项目都绕过去了：

| 限制 | 值 | 解法 |
|---|---|---|
| subrequest | **50 次/调用**（TCP `connect()` 也算） | **扇出**：父任务派 20 个子 invocation，每个测 40 条 |
| KV 写 | **1,000 次/天** | alive + junk + stats 合并成一个 `pool:state` key，每轮只写 1 次 |
| D1 写 | 100,000 行/天 | 子任务只写 **1 行 blob**（40 条结果），父任务合并后删除 |

最终吞吐：**800 条 / 2 分钟 = 400 条/分钟**（免费额度内）。

---

## 架构

```
Cron (*/2 min)
  └─ 父 invocation
       ├─ 合并上轮 D1 结果 blob → pool:state (KV, 1 write)
       ├─ 每 8 轮抓 1 个源 → cand:<n> 分片 (KV)
       ├─ 按欠账调度选 800 条候选
       └─ service binding 派发 20 个子 invocation
            └─ 子 invocation ×20
                 ├─ 40 次 TCP 握手测活（40 subrequests）
                 ├─ 1 次 ip-api 批量分类（家宽/机房 + 国家码）
                 └─ 1 行 D1 结果 blob
```

下一轮父任务把 blob 合并进 `pool:state`，并删除已合并的 blob。

## 测活判定

| 协议 | 握手 | 判定 |
|---|---|---|
| http / https | `CONNECT cp.cloudflare.com:80` | 隧道内 `GET /generate_204` 必须 **204** |
| socks5 | greeting + `CONNECT` | 同样必须 **204** |
| socks4 | `CONNECT 1.1.1.1:80` | `0x5A` 即算活 |
| 不支持 CONNECT 的 HTTP | 绝对 URL 转发 | 必须 **204** |

## 三池 + 地区

- **家宽池**：`ip-api.com` 的 `hosting=false` 且 ASN/ISP 命中 telecom/broadband/mobile 等
- **机房池**：`hosting=true` 或 ASN 命中 cloud/hosting/datacenter 等
- **垃圾池**：连续失败（默认 3 次）后进入，保留 12h
- 每条存活记录带 **国家码**（ISO 两字母），面板和 API 都支持按地区筛选

## 快速开始

```bash
npm install

# 1) KV
npx wrangler kv namespace create PROXIES
#    把 id 填进 wrangler.jsonc

# 2) D1
npx wrangler d1 create proxy-pool
#    把 database_id 填进 wrangler.jsonc
npx wrangler d1 execute proxy-pool --remote \
  --command "CREATE TABLE IF NOT EXISTS results (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER);"

# 3) 改 wrangler.jsonc 里的 ADMIN_TOKEN / INTERNAL_TOKEN
#    并把 services.binding 的 service 改成你的 Worker 名

# 4) 部署
npm run deploy
```

自定义域名（可选）：在 Cloudflare Dashboard → Workers → 你的 Worker → Settings → Domains & Routes 添加。

> 部署后 `services.SELF` 必须指向**同一个 Worker 名**，否则扇出会失败（522 或 1042）。

## 管理面板

访问 `https://<你的域名>/`：

- 登录页：输入 `ADMIN_TOKEN`，写入 HttpOnly Cookie
- 三个 tab：家宽 / 机房 / 垃圾，带实时计数
- 「地区」下拉 + 表格地区列
- 管理员操作：立即测活（40 条）、全量入库、清空垃圾池、重置游标、导入清单、单条删除

## API

| 端点 | 说明 |
|---|---|
| `GET /api/stats` | 三池计数、地区分布、成功率、覆盖率 |
| `GET /api/list?pool=datacenter&country=US&limit=50` | 池内列表（延迟升序） |
| `GET /api/list?pool=junk` | 垃圾池 |
| `GET /api/list?pool=candidates&src=3` | 某源分片候选 |
| `GET /api/random?pool=residential&n=5` | 随机取 |
| `GET /api/export?format=txt&country=JP` | 导出 |
| `GET /api/check?p=1.2.3.4:8080&t=http` | 单条即时测活 |
| `GET /api/sources` | 18 个源站健康 |
| `GET /health` | 健康检查（公开） |

### 管理员（需 token）

`Authorization: Bearer <token>` / `X-Admin-Token` / Cookie

| 端点 | 说明 |
|---|---|
| `POST /api/admin/verify` | 校验 token |
| `POST /api/admin/run?checks=40&sources=1` | 单 invocation 测活（≤40） |
| `POST /api/admin/fanout` | 手动触发一次扇出（800 条） |
| `POST /api/admin/pull-all?sources=18` | 全量拉源 |
| `POST /api/admin/import` | 导入清单 |
| `POST /api/admin/delete?p=ip:port&pool=...` | 删除单条 |
| `POST /api/admin/clear-junk` | 清空垃圾池 |
| `POST /api/admin/reset?what=cursor\|junk\|all` | 重置 |

## 免费额度核算

| 项 | 用量（720 轮/天） | 免费上限 |
|---|---|---|
| KV 写 | 720（state）+ 90（分片）= **810/天** | 1,000/天 |
| KV 读 | ~7/轮 ≈ 5,000/天 | 100,000/天 |
| D1 写 | 20 blob + 20 delete = 28,800/天 | 100,000 行/天 |
| D1 读 | ~20/轮 = 14,400/天 | 5,000,000 行/天 |
| 请求 | 720 父 + 14,400 子 + API | 100,000/天 |
| 测活 | **576,000/天** | — |

如果遇到 `1102`（CPU 超限），把 `FANOUT` 降到 12、`MAX_SOURCE_CHARS` 降到 150000。

## 目录

```
src/
├── index.ts      路由 + cron 扇出 + D1 合并
├── check.ts      TCP 握手测活
├── classify.ts   家宽/机房 + 国家码
├── sources.ts    18 个源 + 正则 / 截断 JSON 解析
├── store.ts      紧凑行编解码 + 三池合并 + 欠账调度
├── dashboard.ts  面板
├── auth.ts       登录 / Cookie
└── types.ts
```

## 免责声明

仅用于协议研究与个人学习。请遵守目标站点条款与当地法律，不要用于商业转售或滥用。

## License

MIT