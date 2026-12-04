export function dashboardHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Proxy Pool · 家宽 / 机房 / 垃圾</title>
<style>
  :root{--bg:#0a0d13;--panel:#111623;--panel2:#0d121d;--line:#1d2534;--txt:#d8dee9;
        --dim:#7c8798;--acc:#4cc9f0;--ok:#3ddc97;--bad:#ff5d5d;--res:#c792ea;--dc:#4cc9f0}
  *{box-sizing:border-box}
  html,body{max-width:100%;overflow-x:hidden}
  body{margin:0;background:var(--bg);color:var(--txt);
       font:14px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  header{padding:20px 22px 6px;display:flex;flex-direction:column;gap:2px}
  .topline{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%}
  h1{font-size:18px;margin:0;letter-spacing:.4px;white-space:nowrap}
  .sub{color:var(--dim);font-size:12px;min-width:0}
  .wrap{padding:0 22px 48px;max-width:1280px;margin:0 auto}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(122px,1fr));
         gap:10px;margin:12px 0 16px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:10px;
        padding:10px 12px;min-height:66px;display:flex;flex-direction:column;justify-content:center}
  .card .k{color:var(--dim);font-size:10px;letter-spacing:.8px;text-transform:uppercase;
           white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .card .v{font-size:20px;margin-top:2px;line-height:1.2}
  .card .v small{font-size:10px;color:var(--dim);font-weight:400}
  .ok{color:var(--ok)} .bad{color:var(--bad)} .acc{color:var(--acc)}
  .res{color:var(--res)} .dc{color:var(--dc)}
  .tabs{display:flex;gap:8px;margin:4px 0 12px;flex-wrap:wrap}
  .tab{display:flex;align-items:center;gap:7px;padding:6px 13px;border:1px solid var(--line);
       border-radius:999px;cursor:pointer;color:var(--dim);background:var(--panel);
       user-select:none;transition:all .15s ease;font-size:13px}
  .tab:hover{border-color:#33506b}
  .tab.on{color:#08111c;background:var(--acc);border-color:var(--acc);font-weight:700}
  .tab .n{display:inline-block;min-width:22px;padding:0 6px;border-radius:999px;
          background:#0a0f18;color:var(--dim);font-size:11px;text-align:center;line-height:17px}
  .tab.on .n{background:rgba(8,17,28,.18);color:#08111c}
  .bar{display:flex;gap:8px;align-items:center;margin:0 0 10px;flex-wrap:wrap}
  select,input,button,textarea{background:var(--panel);color:var(--txt);
       border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;outline:none}
  select:focus,input:focus,textarea:focus{border-color:var(--acc)}
  button{cursor:pointer;white-space:nowrap}
  button:hover{border-color:var(--acc)}
  button.primary{background:var(--acc);color:#08111c;border-color:var(--acc);font-weight:700}
  button.ghost{background:transparent;color:var(--dim)}
  .tablewrap{width:100%;overflow-x:auto;border:1px solid var(--line);border-radius:10px;
             background:var(--panel)}
  table{width:100%;min-width:640px;border-collapse:collapse}
  th,td{padding:8px 11px;text-align:left;border-bottom:1px solid var(--line);white-space:nowrap}
  th{color:var(--dim);font-weight:500;font-size:11px;letter-spacing:.5px;background:var(--panel2)}
  tr:last-child td{border-bottom:0}
  tbody tr:hover{background:#141b29}
  .pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;
        border:1px solid var(--line);color:var(--dim)}
  .pill.http{color:#8bd3ff;border-color:#1b4a63;background:#0b1a24}
  .pill.https{color:#b8a7ff;border-color:#3d3470;background:#151226}
  .pill.socks5{color:#7fe3b0;border-color:#1f5a41;background:#0a1a14}
  .pill.socks4{color:#ffd479;border-color:#5c4a1f;background:#1b160a}
  .mono{color:var(--dim)}
  .num{color:var(--dim);width:34px}
  a{color:var(--acc);text-decoration:none}
  a:hover{text-decoration:underline}
  .srcbox{margin:12px 0 0;border:1px solid var(--line);border-radius:10px;background:var(--panel);padding:0 12px 4px}
  .srcbox summary{cursor:pointer;color:var(--dim);font-size:12px;padding:10px 2px;list-style:none}
  .srcbox summary::-webkit-details-marker{display:none}
  .srcbox summary:before{content:"▸";display:inline-block;margin-right:8px;transition:transform .15s}
  .srcbox[open] summary:before{transform:rotate(90deg)}
  .srcbox .tablewrap{border:0;background:transparent;margin-bottom:6px}
  .srcbox table{min-width:0}
  .srcbox th,.srcbox td{padding:6px 8px;font-size:12px}
  .admin{margin-top:22px;border:1px dashed var(--line);border-radius:10px;padding:14px;
         background:linear-gradient(180deg,rgba(76,201,240,.03),transparent)}
  .admin h2{font-size:12px;margin:0 0 12px;color:var(--dim);font-weight:500;letter-spacing:.8px;text-transform:uppercase}
  .row{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;margin-bottom:10px}
  .row > *{min-height:34px}
  #importBox{flex:1 1 320px;min-width:220px;resize:vertical;min-height:64px;max-height:180px}
  #importBtn{align-self:flex-start}
  #msg{color:var(--dim);font-size:12px;min-height:18px;word-break:break-all}
  footer{color:var(--dim);font-size:12px;margin-top:16px;display:flex;gap:10px;flex-wrap:wrap}
  .dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ok);margin-right:6px}
  @media (max-width:560px){
    header{padding:16px 14px 4px}
    .wrap{padding:0 14px 40px}
    .card .v{font-size:18px}
    h1{font-size:16px}
    table{min-width:0;width:100%;table-layout:fixed}
    th,td{padding:8px 7px;font-size:13px}
    th:nth-child(1),td:nth-child(1){display:none}
    th:nth-child(6),td:nth-child(6){display:none}
    th:nth-child(2),td:nth-child(2){width:42%}
    th:nth-child(3),td:nth-child(3){width:18%}
    th:nth-child(4),td:nth-child(4){width:10%}
    th:nth-child(5),td:nth-child(5){width:16%}
    th:nth-child(7),td:nth-child(7){width:14%}
    #importBtn{width:100%}
  }
</style>
</head>
<body>
<header>
  <div class="topline">
    <h1>Proxy Pool</h1>
    <button class="ghost" id="logout">退出</button>
  </div>
  <span class="sub"><span class="dot"></span>CF Workers Free · 家宽 / 机房 / 垃圾</span>
</header>
<div class="wrap">
  <div class="cards" id="cards"></div>

  <div class="tabs" id="tabs">
    <div class="tab on" data-pool="residential">家宽池 <span class="n" id="cRes">0</span></div>
    <div class="tab" data-pool="datacenter">机房池 <span class="n" id="cDc">0</span></div>
    <div class="tab" data-pool="junk">垃圾池 <span class="n" id="cJunk">0</span></div>
  </div>

  <div class="bar">
    <select id="proto">
      <option value="">全部协议</option>
      <option value="http">http</option>
      <option value="https">https</option>
      <option value="socks5">socks5</option>
      <option value="socks4">socks4</option>
    </select>
    <select id="country">
      <option value="">全部地区</option>
    </select>
    <select id="limit">
      <option value="50" selected>50 条</option>
      <option value="100">100 条</option>
      <option value="300">300 条</option>
    </select>
    <button id="reload">刷新</button>
    <span class="mono" id="ts"></span>
  </div>

  <div class="tablewrap">
    <table>
      <thead><tr id="head"></tr></thead>
      <tbody id="rows"></tbody>
    </table>
  </div>

  <details class="srcbox">
    <summary>候选来源分布（<span id="shardTotal">0</span> 条）</summary>
    <div class="tablewrap">
      <table>
        <thead><tr><th>来源</th><th>候选数</th></tr></thead>
        <tbody id="shardRows"></tbody>
      </table>
    </div>
  </details>

  <div class="admin">
    <h2>管理员操作</h2>
    <div class="row">
      <button id="runBtn" class="primary">立即测活</button>
      <button id="pullAll">全量入库</button>
      <button id="junkBtn">清空垃圾池</button>
      <button id="resetBtn">重置游标</button>
    </div>
    <div class="row">
      <textarea id="importBox" rows="3"
        placeholder="导入清单：每行 ip:port / http://ip:port / socks5://ip:port"></textarea>
      <button id="importBtn">导入</button>
    </div>
    <div id="msg"></div>
  </div>

  <footer>
    <a href="/api/stats">/api/stats</a>
    <a href="/api/list?pool=residential&limit=20">/api/list</a>
    <a href="/api/export?pool=datacenter&format=txt">/api/export</a>
    <a href="/api/random?pool=residential&n=3">/api/random</a>
  </footer>
</div>
<script>
const $ = (id) => document.getElementById(id);
let pool = "residential";

const fmtAgo = (t) => {
  if (!t) return "-";
  const s = Math.max(0, Math.floor((Date.now() / 1000) - t));
  if (s < 60) return s + "s 前";
  if (s < 3600) return Math.floor(s / 60) + "m 前";
  if (s < 86400) return Math.floor(s / 3600) + "h 前";
  return Math.floor(s / 86400) + "d 前";
};

function card(k, v, cls) {
  return '<div class="card"><div class="k">' + k + '</div>' +
         '<div class="v ' + (cls || '') + '">' + v + '</div></div>';
}

async function get(path) {
  const r = await fetch(path, { credentials: "same-origin" });
  if (r.status === 401) { location.href = "/"; throw new Error("401"); }
  return r.json();
}

async function post(path, body) {
  const r = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    body: body,
  });
  if (r.status === 401) { location.href = "/"; throw new Error("401"); }
  return r.json();
}

function msg(t) { $("msg").textContent = t; }

async function load() {
  const p = $("proto").value;
  const n = $("limit").value;
  const c = $("country").value;
  const st = await get("/api/stats");
  const list = await get("/api/list?pool=" + pool + "&limit=" + n +
                         (p ? "&proto=" + p : "") +
                         (c ? "&country=" + c : ""));

  const s = st.stats || {};
  const rate = s.checked ? Math.round((s.ok / s.checked) * 100) : 0;
  $("cards").innerHTML =
    card("存活总数", st.alive, "ok") +
    card("家宽", st.pools.residential, "res") +
    card("机房", st.pools.datacenter, "dc") +
    card("垃圾", st.pools.junk, "bad") +
    card("候选池", st.candidates) +
    card("覆盖", (st.coverage || 0) + "%", "acc") +
    card("成功率", rate + "%", rate > 20 ? "ok" : "bad") +
    card("上次运行", fmtAgo(s.lastRun) + " <small>" + (s.lastRunMs || 0) + "ms</small>") +
    card("间隔", st.refreshMinutes + " min", "acc");

  $("cRes").textContent = st.pools.residential;
  $("cDc").textContent = st.pools.datacenter;
  $("cJunk").textContent = st.pools.junk;

  const sel = $("country");
  const cur = sel.value;
  sel.innerHTML = "<option value=''>全部地区</option>" +
    (st.countries || []).map((c) =>
      "<option value='" + c.cc + "'>" + c.cc + "（" + c.n + "）</option>"
    ).join("");
  sel.value = (st.countries || []).some((c) => c.cc === cur) ? cur : "";

  const shards = st.shards || [];
  $("shardTotal").textContent = st.candidates;
  $("shardRows").innerHTML = shards.map((s) =>
    "<tr><td>" + s.name + "</td><td class='" + (s.count ? "ok" : "mono") +
    "'>" + s.count + "</td></tr>"
  ).join("") || "<tr><td colspan='2' class='mono'>暂无</td></tr>";

  const isJunk = pool === "junk";
  $("head").innerHTML = isJunk
    ? "<th class='num'>#</th><th>代理</th><th>协议</th><th>失败次数</th><th>原因</th><th>最后失败</th>"
    : "<th class='num'>#</th><th>代理</th><th>协议</th><th>地区</th><th>延迟</th><th>最后成功</th><th>操作</th>";

  const rows = list.data || [];
  $("rows").innerHTML = rows.map((x, i) => {
    if (isJunk) {
      return "<tr><td class='num mono'>" + (i + 1) + "</td><td>" + x.p + "</td>" +
        "<td><span class='pill " + x.t + "'>" + x.t + "</span></td>" +
        "<td class='bad'>" + x.fails + "</td><td class='mono'>" + (x.err || "") + "</td>" +
        "<td class='mono'>" + fmtAgo(x.at) + "</td></tr>";
    }
    return "<tr><td class='num mono'>" + (i + 1) + "</td><td>" + x.p + "</td>" +
      "<td><span class='pill " + x.t + "'>" + x.t + "</span></td>" +
      "<td class='mono'>" + (x.cc || "--") + "</td>" +
      "<td class='" + (x.ms < 800 ? "ok" : "") + "'>" + x.ms + " ms</td>" +
      "<td class='mono'>" + fmtAgo(x.at) + "</td>" +
      "<td><button data-del='" + x.p + "'>删除</button></td></tr>";
  }).join("") || "<tr><td colspan='7' class='mono' style='padding:18px'>暂无数据</td></tr>";

  document.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = async () => {
      const p = b.getAttribute("data-del");
      const r = await post("/api/admin/delete?p=" + encodeURIComponent(p) +
                           "&pool=" + pool);
      msg(r.ok ? "已删除 " + p : JSON.stringify(r));
      load();
    };
  });

  $("ts").textContent = "更新于 " + new Date().toLocaleTimeString();
}

document.querySelectorAll(".tab").forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("on"));
    t.classList.add("on");
    pool = t.getAttribute("data-pool");
    load();
  };
});

$("logout").onclick = async () => {
  await post("/api/auth/logout");
  location.href = "/";
};

$("runBtn").onclick = async () => {
  msg("测活中…（40 条约 3–5 秒）");
  try {
    const r = await post("/api/admin/run?checks=40&sources=1");
    msg(JSON.stringify(r));
  } catch (e) { msg("失败: " + e); }
  load();
};

$("pullAll").onclick = async () => {
  for (let i = 1; i <= 9; i++) {
    msg("全量入库 " + i + "/9 …（每批 2 个源）");
    try {
      const r = await post("/api/admin/pull-all?sources=2&checks=0");
      msg("批次 " + i + "/9：新增 " + (r.fresh || 0) +
          "，候选 " + (r.candidates || 0));
    } catch (e) { msg("失败: " + e); break; }
  }
  load();
};

$("junkBtn").onclick = async () => {
  const r = await post("/api/admin/clear-junk");
  msg(JSON.stringify(r));
  load();
};

$("resetBtn").onclick = async () => {
  const r = await post("/api/admin/reset?what=cursor");
  msg(JSON.stringify(r));
};

$("importBtn").onclick = async () => {
  const body = $("importBox").value;
  if (!body.trim()) return msg("清单为空");
  const r = await post("/api/admin/import", body);
  msg(JSON.stringify(r));
  $("importBox").value = "";
  load();
};

$("reload").onclick = load;
$("proto").onchange = load;
$("country").onchange = load;
$("limit").onchange = load;

load();
setInterval(load, 30000);
</script>
</body>
</html>`;
}