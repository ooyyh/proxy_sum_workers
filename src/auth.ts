export const COOKIE_NAME = "pp_token";

export function getCookie(req: Request, name: string): string {
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      return decodeURIComponent(part.slice(i + 1).trim());
    }
  }
  return "";
}

export function tokenFrom(req: Request, url: URL): string {
  const h = req.headers.get("authorization") || "";
  if (h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  return (
    req.headers.get("x-admin-token") ||
    url.searchParams.get("token") ||
    getCookie(req, COOKIE_NAME) ||
    ""
  );
}

export function isAuthed(req: Request, url: URL, adminToken: string): boolean {
  if (!adminToken) return true;
  return tokenFrom(req, url) === adminToken;
}

export function cookieHeader(token: string, maxAge = 604800): string {
  return (
    `${COOKIE_NAME}=${encodeURIComponent(token)}; ` +
    `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`
  );
}

export function clearCookieHeader(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function loginHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Proxy Pool · 登录</title>
<style>
  :root{--bg:#0a0d13;--panel:#111623;--line:#1d2534;--txt:#d8dee9;--dim:#7c8798;--acc:#4cc9f0;--bad:#ff5d5d}
  *{box-sizing:border-box}
  html,body{height:100%}
  body{margin:0;background:radial-gradient(1200px 600px at 50% -10%,#12203a 0%,var(--bg) 55%);
       color:var(--txt);font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
       display:flex;align-items:center;justify-content:center;padding:20px}
  .box{width:100%;max-width:360px;background:var(--panel);border:1px solid var(--line);
       border-radius:14px;padding:26px 24px;box-shadow:0 20px 60px rgba(0,0,0,.45)}
  h1{font-size:17px;margin:0 0 4px;letter-spacing:.4px}
  .sub{color:var(--dim);font-size:12px;margin-bottom:18px}
  label{display:block;font-size:11px;color:var(--dim);letter-spacing:.7px;margin-bottom:6px;text-transform:uppercase}
  input{width:100%;background:#0c111b;color:var(--txt);border:1px solid var(--line);
        border-radius:9px;padding:10px 12px;font:inherit;outline:none}
  input:focus{border-color:var(--acc)}
  button{width:100%;margin-top:14px;background:var(--acc);color:#08111c;border:0;
         border-radius:9px;padding:10px;font:inherit;font-weight:700;cursor:pointer}
  button:active{transform:translateY(1px)}
  .err{color:var(--bad);font-size:12px;min-height:18px;margin-top:10px}
  .foot{color:var(--dim);font-size:11px;margin-top:16px;text-align:center}
</style>
</head>
<body>
<form class="box" id="f">
  <h1>Proxy Pool</h1>
  <div class="sub">家宽 / 机房 / 垃圾 · 需要管理员令牌</div>
  <label for="t">Admin token</label>
  <input id="t" type="password" autocomplete="current-password" autofocus placeholder="••••••••">
  <button type="submit">进入</button>
  <div class="err" id="e"></div>
  <div class="foot">Token 仅保存在 HttpOnly Cookie，前端读不到</div>
</form>
<script>
const f = document.getElementById("f");
f.onsubmit = async (ev) => {
  ev.preventDefault();
  const token = document.getElementById("t").value.trim();
  const e = document.getElementById("e");
  e.textContent = "";
  const r = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token })
  });
  if (r.ok) { location.href = "/"; }
  else { e.textContent = "令牌不正确"; }
};
</script>
</body>
</html>`;
}