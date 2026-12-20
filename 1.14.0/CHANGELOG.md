# 更新日志

## 1.14.0

- **登录回跳修复（治「打不开」的第一层）**：反代到子系统时，网关会给上游登录页注入一段脚本，若页面没有 `next` 参数就自动补上 `next=<网关前缀>/`，并把原有 query 保留在后面。以前「老板日程」这类上游登录成功后执行 `location.replace(next && next.charAt(0)==='/' ? next : '/')`，next 为空就跳 `/`，iframe 里直接跑出网关变成 DooTask 主站。现在登录成功会回到 `…/apps/gateway/<key>/`。只注入一段自守卫脚本，不改上游任何代码。
- **免密进入新增「登录态 cookie」方式（治「打不开」的第二层）**：管理页「免密进入」列加了方式下拉 —— 「注入令牌」用于把 token 存 localStorage 的系统，「登录态 cookie」用于靠会话 cookie 认人的自写服务（如老板日程）。选后者时网关用账号密码调上游登录接口，把返回的会话 cookie 改写成 `Path=<网关前缀>` 后种到网关域名下，用户点开即为已登录；登录接口可填，留空按 `/api/login`。
- **防循环与冷却**：刚种完 cookie 仍带不上时 5 秒内不再重试，登录失败后 30 秒冷却，避免把用户转成 302 死循环或反复打上游登录接口；失败原因写进 `GET /admin/api/systems` 的 `auto` 字段与日志。
- 上游请求 UA 同步到 `dootask-intranet-gateway/1.14.0`。

## 1.13.0

- **卡片副标题说人话**：绿点卡片直接写「在线 128 ms」；黄点写目标返回了什么（如 `HTTP 403`）；红点写「连接超时 4000 ms · 自 12-20 09:12」；https 目标证书 30 天内到期时后面补一句「证书剩 12 天」。
- **健康判定按状态码分级**：2xx 绿、3xx/4xx 黄、5xx 与超时/拒绝红。以前只要 TCP 连得上就算绿，u-mail 那种「连得上但 /status 返回 403」被误判成正常。
- **单系统连通性自检**：门户卡片长按（手机）或右键（电脑）弹出四段结果 —— TCP 耗时、HTTP 状态码与耗时、证书剩余天数、一句结论；运维面板健康表每行加「自检」按钮。新接口 `GET /api/probe?key=`，只对能看见该入口的人开放，调用记入审计（`probe`）。
- **证书到期提醒**：https 目标每次探测读一次证书，`/health.json` 输出 `cert.daysLeft`，剩 30 天内门户与运维面板都标黄。
- **界面打磨**：8pt 网格（卡片内距 16/18、卡片间距 16）、字号阶梯收敛、数字等宽；首次进入显示骨架屏而不是空白；内嵌子页顶部加 2px 进度条，加载完自动收；空态统一成一句话。
- 运维面板健康表扩到 8 列：状态 / HTTP / 耗时 / 证书 / 检测时间 / 自检。
## 1.12.0

- **横屏自动识别**：横屏列改成三档 —— 「关」直连、「自动」按手机方位现场判断（竖屏直接进、横屏自动进大屏视图，且不再强制转屏）、「强横」保持原来的强制旋转。切到「自动」后，手指把手机横过来即时换成大屏视图，竖回来还原，不用退出重进。原有 6 个横屏系统已统一切成「自动」。
- **大屏视图跟随方位**：`view/?k=系统&auto=1` 时不再 `requestFullscreen` + `orientation.lock`，iOS/DooTask WebView 里也不会出现"转了 90° 却看不清"的情况；右上角旋转按钮仍可手动强制转。
- **运维面板退出修正**：「返回门户」原来指向 `./`（点完停在自己身上，口令丢了就 403），改为 `../`。
- **没带口令时给输口令页**：直接访问 `/ops/` 不再吐一行英文，而是一个输口令的输入框，提交后自动带上 `?t=`；页面里也有「返回门户」。
## 1.11.0

- **卡片健康状态灯**：服务端每 60 秒 TCP 探测一次每个目标，门户卡片名字前显示绿/红点（绿=在线并带耗时，红=不可达），不可达的卡片变灰、自动排到后面。再也不用点进去等 12 秒才知道挂了。
- **收藏置顶 + 常用排序**：卡片左上角点星标收藏，排序规则改为「收藏 → 打开次数 → 在线 → 名称」。收藏和使用次数存在本机，不上传。
- **受限系统二次校验**：`systems.json` 里给某条加 `"pin": "1234"`，点它就要先输口令；服务端签发一段 12 小时有效的 HMAC 通行段 `/s/<uid>.<签名>/u/<到期>.<签名>/<key>/`，子资源和 WebSocket 一样受约束，光有链接也进不去。
- **运维面板 `/ops/`**：一个页面搞定三件事——门户公告（普通/提醒两档，直接显示在门户顶部）、目标健康（每 60 秒刷新）、访问审计（按天汇总哪个系统被打开多少次、被拒多少次，外加最近 80 条明细）。需要管理口令，地址带 `?t=口令` 即可。
- 审计新增两类动作：`deny_pin`（口令错）、`gate_ok`（口令通过），运维面板能直接看到谁在试口令。
## 1.10.15

- **每次进入都是首页**：子系统改成在门户内部全屏打开（顶部有返回/刷新/新窗口），顶层地址始终停在 /apps/gateway/。以前点开一个系统会把顶层地址改成子页，DooTask 记住后下次进来就停在上次的子页或 403 上。
- 手机返回键先关子页再退应用（压了一条历史记录，不会误退出）。
- 缓存恢复（bfcache / 后台切回）自动复位：关掉子页、清空搜索、滚回顶部，回到列表。
- 「最近访问」快捷条也走同一套内嵌打开，并且补上了横屏系统的身份段（原来横屏的快捷入口会 403）。
- 上游不可达的 502 页「返回」改成「返回首页」，直连门户；原来用 history.back()，新窗口打开时点了没反应。

## 1.10.14

- 目标系统掉线或不在同网段时（实测 jl 192.168.50.208:8866 从网关服务器 ping 100% 丢包、8866 不可达），原来要等到内核 TCP 超时、页面一直转圈，用户只能退出重进。现在建连单独限时 12 秒，直接给「暂时无法访问」页，并写明是哪个目标连不上。
- 数据流阶段仍保留 10 分钟上限，不影响大文件下载和组织大页。

## 1.10.13

- 修 1.10.12 部署后立刻暴露的问题：目标页里重写出来的链接丢了 /apps/gateway 前缀（只有 /s/9.…/u-mail/status），点到子页会落到 DooTask 主程序上返回 Forbidden。原因是有身份段之后 hit.mount 非空，前缀被它顶替掉了。
- 现在前缀一律拼成「外部前缀 + 身份段 + 系统 key」：/apps/gateway/s/9.<sig>/u-mail/…，入口页、子页、静态资源、WebSocket 全部一致。

## 1.10.12

- 手机端仍 403 的原因查清了：1.10.11 的握手是成功的（网关日志连刷 4 次 `[session] 已识别 9（行政部-科长-赵元凯）`），但**后续每个请求仍然是 `cookie=无`**——WebView 里不给存这个 cookie，会话通道等于白建。
- 身份改走**路径前缀**：入口变成 `/apps/gateway/s/<uid>.<签名>/<系统key>/…`，目标页里所有相对链接、绝对路径（`/status`、`/history`）重写后都带这段前缀，子资源因此天然带身份，不依赖 cookie、不依赖请求头。
- 签名仍是 HMAC-SHA256(uid)，篡改签名、改成别人的 uid、手敲裸地址一律 403（本地已逐项验过）。
- 会话 cookie 保留作辅助通道，并把 `SameSite` 改成 `None; Secure`，桌面浏览器能用就用。
- 横屏视图改为传 `seg` 参数，`view.html` 把身份段拼回去。

## 1.10.11

- 修「查不到身份」的真正原因：门户一直在调 `getUserInfo`，但 DooTask 微应用要求先发 `{dootask:2,kind:'hello'}`，宿主收到 hello 才会回 `welcome`；少了这步握手，后面所有调用都被当成 unsupported，身份永远是空。
- 现在按官方协议走完：hello → welcome（内有用户 token）→ `POST /session/login` → 服务端拿 token 向 DooTask `/api/users/info` 换真实 userid → 下发本应用 HMAC 签名的 `gw_sid` cookie（7 天，HttpOnly，SameSite=Lax）。
- 之后门户、入口 iframe、WebSocket 升级都靠这个 cookie 认人，不再指望浏览器给不给发 DooTask 自己的 cookie；1.10.10 的签名地址保留作兜底。
- 服务端只信 DooTask 返回的 userid，浏览器自称的 uid 不参与身份判定；伪造 cookie 会被 HMAC 拦下。
- 新增 `/session/login`、`/session/logout`；`/whoami` 增加 `via.session` 与 `api` 两个字段，方便现场判断是哪一段没通。
- 门户改为先等身份落地再拉清单，避免先闪一遍匿名结果；单独在浏览器里打开（非 iframe）时不再空等握手。

## 1.10.10

- 修「自己建的条目自己打不开」：门户能列出来，点进去却 403。两个原因叠加——浏览器跳转是普通 GET，带不了 X-GW-User-Id 头；DooTask 应用跑在跨站 iframe 里，SameSite 把会话 cookie 挡掉（实测 cookieLen=0）。现在服务端把 uid 用 GW_SECRET 签名写进入口地址（?u=9&s=…），门户点链接、横屏 view 里的 iframe 都带上，服务端验签即认。
- 签名是 24 位 HMAC-SHA256，用 timingSafeEqual 比对；改 s 一律 403，手敲裸地址照样 403。签名只解决「你是谁」，上游系统自己的登录不变。
- 新增 /whoami：只回「认没认出、走哪条通道认出的、cookie 名」，用来排查 SDK 没给身份这类问题，不回显任何口令。
- 门户在服务端没认出身份时显示一行提示 + 身份自检链接，不再让人对着空列表猜。
- 403 页文案改清楚：创建者请从门户点进来；要让别人看见，把可见范围改成「全部可见」或「指定人员」。
## 1.10.9

修 1.10.8 装不成的问题：DooTask 应用商店每次安装/升级，都会按 `config.yml` 的 `fields` **重新生成** `docker-compose.yml`，手写进去的环境变量被整段覆盖掉。2026-12-19 重装 1.10.7 之后就丢了 `ADMIN_TOKEN`、`GW_SECRET`、`SESSION_GUARD`、`DOOTASK_API`，症状是：

- 菜单地址里的 `?t=口令` 失效，管理页退回只读
- 门户只显示 `visible=all` 的条目（其余被可见范围正确隐藏，但管理员也看不到了）
- 「防火墙」那类免密进入的系统，落盘密码是 `enc:v1:…`，没有 `GW_SECRET` 解不开

改法：这些启动参数改从**数据卷** `/data/settings.json` 读，重装不会清数据卷。

```json
{
  "ADMIN_TOKEN": "…",
  "GW_SECRET": "…",
  "SESSION_GUARD": "warn",
  "DOOTASK_API": "http://dootask-php-32c614:20000"
}
```

- 优先级：容器环境变量 > `settings.json` > 代码默认值，临时覆盖不用改文件
- 启动日志会打一行 `启动参数取自 /data/settings.json：ADMIN_TOKEN, GW_SECRET, …`（只打键名，不打值）
- 文件不存在、或不是合法 JSON，都只是跳过，不影响启动
- `GW_SECRET` 必须沿用旧值，否则已加密的免密密码解不开
- 顺手修门户：清单原来用裸 `fetch('systems.json')`，不带口令、不带身份，于是「仅自己」的条目在门户里对管理员自己也不显示。改成带口令的 `gwFetch`，先按已知身份拉一次、SDK 身份到位后再拉一次，结果相同不重绘

## 1.10.8

改名，不改功能。

- 应用名 `Internal Gateway / Intranet Gateway` → **内部系统网关**（`config.yml` 的 `name`），DooTask 应用列表里的图标标题随之变
- 菜单标题「内网系统」→「内部系统网关」；门户页 `<title>` 与大标题同步
- 管理页标题「内网系统管理」→「内部系统网关管理」
- 上游请求头 `user-agent` 版本号补到 1.10.8
- 功能、数据结构、可见范围逻辑与 1.10.7 完全一致，可直接覆盖升级，不需要改 `systems.json`

## 1.10.7

原来门户对所有登录用户是「一份清单、人人相同」，谁加了什么大家都能看见。这一版把可见范围下放到单个条目。

- 条目新增 `visible`：`private`（仅创建者）/ `users`（指定人员）/ `all`（全部可见），另加 `owner` 记创建者
- **新增的行默认 `private`**：别人在门户里看不到，直接敲 `<base>/<key>/` 也会被 403 拦下，WebSocket 同规则
- 老数据没有 `visible` 字段时按 `all` 处理——升级不会让现有 7 个入口对所有人消失
- 管理页新增「可见范围」列（三档下拉 + 指定人员 user_id 输入），创建者一旦写定不再变更；管理员始终可见全部，否则没法维护别人的条目
- `/systems.json` 按人过滤后再返回，门户页无需改动
- 审计新增事件 `deny_visible`（越权敲入口被拒）
- 已知边界：会话 cookie 取不到时，可见范围判定会退回页面带来的 `X-GW-User-Id` 头。这个头可被手工伪造，所以本功能属于「整洁 / 隐私」级控制，不当作对抗性安全边界

## 1.10.6

内网一堆设备（华为防火墙、老一代管理台）用的是自签证书，直接反代会报 `unable to verify the first certificate`，整站打不开。这一版把「放行证书校验」做成按系统开关，不停留在全局关。

- 清单新增 `insecure` 字段：管理页多了「自签证书」一列，勾上的系统跳过证书链校验，没勾的照旧严格校验
- 「测试」按钮跟随该勾选状态，自签地址也能测通，不再误报连不上
- `/systems.json` 和 `audit.log` 同步记录这个标记（审计事件 `test_target` 带 `insecure`）
- 与 `ALLOW_INSECURE_TLS=1` 并存：全局变量仍然可用，优先级更高

## 1.10.5

上一版只认 `#t=`，但 DooTask 菜单口径里 hash 不一定被透传，而且 hash 永远到不了服务端、没法验证。改成两条通道并存：

- **优先 `?t=`，其次 `#t=`**：`?t=` 会真的发到服务器，nginx 日志能确认链路通不通；`#t=` 继续保留兼容。
- 门户齿轮跳管理页改用 `?t=` 传递口令。
- `clientIp` 修正：DooTask 前面有 nginx + appstore 两层，原来取 `X-Forwarded-For` 最左段就能被客户端伪造；改为优先 `X-Real-IP`，其次取最右段。
- 服务端 `isAdmin` 同时接受 `?token=` 与 `?t=`。
- **根目录 `config.yml` 的菜单 url 一并指向带口令的地址**——1.10.4 只改了代码没改服务器上这份菜单，是上一版没生效的直接原因。
## 1.10.4

管理口令可以走地址栏 hash，不必每次手输。

- **新增 `#t=<口令>` 通道**：门户页与「内网系统管理」页启动时优先读 `location.hash`，其次才读 `localStorage`。iOS 的第三方 iframe（DooTask App 里的应用是跨站 iframe）会屏蔽 localStorage，存档根本落不下去，所以每次进来都要重输；hash 由菜单 URL 下发，每次打开都在。
- 门户齿轮跳管理页时自动带上 `#t=`，不再丢口令。
- hash 不会发到服务器、不进 nginx 日志、也不出现在 Referer 里。
- 用法：把 DooTask 应用菜单地址改成 `http://dootask.szfixedstar.com:63789/apps/gateway/#t=<管理口令>`。不想让口令出现在菜单里就继续手输，两者并存不会互相影响。
# Changelog

## 1.10.3

按「先 A 后 B」的 A 路线做三件收敛风险的事，都不改变使用方式。

- **管理口令失败锁定**：同一来源 IP 连续输错 `TOKEN_FAIL_MAX`（默认 5）次，锁定 10 分钟并记审计。正确的口令任何时候都放行并清零计数，不会把人锁在门外
- **管理操作审计**：新增 `admin_save`（谁改了清单、改成几条）、`admin_restore`（回滚到哪个快照）、`admin_deny`（越权访问被拒）、`admin_anon`（匿名摸管理接口）四类事件，写入 `/data/audit.log`
- **本机口令可清除**：管理页只读横幅里，本机存过口令但校验不过时给一个「清除本机口令」按钮，避免卡在错误口令上

安全评审已知边界（这一版没变）：DooTask 移动端是 eeui 本地壳（`localhost:22223`），应用 iframe 跨站，`SameSite=lax` 的会话 cookie 不会发送，因此 `SESSION_GUARD` 只能停在 `warn`。

## 1.10.2

修复「门户页看不到管理入口（齿轮）」——cookie 认不出来时，齿轮被判定为非管理员而不显示，导致进不去管理页输口令。

- **门户页管理入口的显示条件放宽**：`api/me` 返回 `needToken: true`（即部署方配了管理口令）时也显示齿轮，不再只认 `admin: true`。点进去若仍是只读，页面里直接输口令即可
- **门户页请求带上本机口令**：`gwFetch` 读取 `localStorage.gw_token` 并附 `X-GW-Token`，口令有效时门户能正确认出管理员
- 权限判定没有放宽：齿轮只是入口，能不能改清单仍由 `admin` 页的口令/会话校验决定

## 1.10.1

修复「管理页显示只读、无法编辑」的问题，并补齐现场诊断。

- **管理口令入口做到页面上**：只读横幅里直接给出口令输入框，输入后写入本机 localStorage，后续请求自动带 `X-GW-Token`，不用再拼 URL
- **`/api/me` 返回 `diag`**：说明这次请求「为什么没认出身份」——浏览器有没有发 cookie、带了哪些 cookie 名（不含值）、DooTask `/api/user` 返回的状态码
- **只读横幅显示诊断原文**：把 `diag.note` 一并显示出来，不用翻容器日志就能判断是「cookie 没发」还是「会话失效」还是「非管理员」
- 修正 `gFetch` 只在上报 SDK 身份时才设置请求头的问题，现在口令头始终带上

已知现场结论：浏览器对 `/apps/gateway/*` 的请求**完全没有携带 cookie**（服务端日志 `cookie=无`），而手工带 cookie 的请求能被正确识别（`cookie=有` 且返回 `uid`）。因此问题在「浏览器为什么没发」，不在网关解析。

## 1.10.0

安全加固版本。默认 `SESSION_GUARD=off`，行为与 1.9.0 完全一致，可逐档开启，不影响现有使用。

- **新增 DooTask 会话校验（根治「身份可伪造」与「代理无鉴权」）**
  - 用浏览器带来的 DooTask cookie 向主程序 `GET /api/user` 确认身份，结果按 cookie 哈希缓存 60 秒，未通过负缓存 15 秒
  - `SESSION_GUARD`：`off` 不校验｜`warn` 只记日志｜`enforce` 未登录 HTML 跳 `/login`、接口回 401
  - DooTask 桌面外壳的探活（Origin 为 `localhost:22223`）单独放行，避免又变成「应用加载失败」
  - 一旦拿到会话身份，`isAdmin()` 只认它，请求头与 query 里的 user_id 不再参与判定
- **管理口令兜底**：配置 `ADMIN_TOKEN` 后可用 `X-GW-Token` 或 `?token=` 获得管理权限；口令可绕过会话守卫，防止 cookie 机制异常时把自己锁在外面
- **免密密码加密落盘**：配置 `GW_SECRET` 后 `sso.password` 以 AES-256-GCM 保存为 `enc:v1:<base64>`，历史明文读出来照常使用、下次保存自动转为密文
- **https 上游默认校验证书**：`rejectUnauthorized` 默认改为 true；需要接自签证书时显式设置 `ALLOW_INSECURE_TLS=1`
- **测试接口限流**：`/admin/api/test` 每 IP 每分钟 10 次（`TEST_RATE_MAX` 可调），超出返回 429 并记审计
- **审计日志**：写入 `/data/audit.log`，记录系统入口访问、目标探活、限流与拒绝事件；`AUDIT_LOG=0` 可关闭
- `/api/me` 增加 `guard`、`bySession`、`needToken` 三个字段，供前端判断要不要提示输入口令
## 1.9.0

- **支持带子路径的上游地址（如 `http://192.168.1.221:8899/bi`）**
  - 实测该类上游只认精确路径：`/bi` 返回 200，`/bi/` 返回 403。网关原来一律按「目录 + 尾斜杠」拼接，这类系统必然打不开
  - 现在入口页先按原规则请求，遇到 403/404 自动回退到「不带尾斜杠」的路径重试一次（仅 GET/HEAD，不影响上传）
  - 深层子路径与静态资源仍按基地址拼接，已有行为不变
- **横屏大屏视图**
  - 清单新增 `landscape` 字段，管理页表格新增「横屏」列
  - 勾选后门户卡片走 `/apps/gateway/view/?k=<key>`：全屏 iframe，先尝试 `screen.orientation.lock('landscape')`，不支持时（iOS Safari）用 CSS 旋转 90° 兜底
  - 右上角两个图标按钮：切换方向、关闭
- **身份改由 SDK 提供，不再写进地址栏**
  - 前端通过 `postMessage` 发 `{dootask:2, kind:'call', method:'getUserInfo'}` 取 `userid`，后续请求统一带 `X-GW-User-Id` 请求头
  - 服务端 `isAdmin()` 改为「请求头优先、query 兜底」，老链接仍然可用
- **CORS 收紧**
  - 原来对任意 `Origin` 回显 `Access-Control-Allow-Origin` 并附 `Allow-Credentials: true`，任意站点可跨源读取响应
  - 现只放行 `localhost:22223`（DooTask 桌面外壳）与同源请求，其他 Origin 不再返回 CORS 头
- **config.yml 对齐最新应用规范**
  - `type: iframe` → `presentation: page`（旧字段已废弃）
  - 去掉 `keep_alive`；菜单 URL 去掉 `?user_id=9`
  - `require_version` 提到 `>= 1.11.0`（SDK 2.x 握手）
## 1.8.1

- **「内网系统管理」加「退出」按钮**
  - 位置：工具栏最右（`margin-left: auto`），手机端不参与三个按钮的均分，宽度固定
  - 行为：点一下回到门户页（内网系统列表），并带上当前 `user_id`，回来还是管理员视角
  - 目标地址由当前 URL 推导（去掉路径末尾的 `/admin`），换挂载点或换域名都不用改代码
- 其余功能与 1.8.0 一致

## 1.8.0

- **修应用列表里出现 3 个一样的「内网系统」图标**
  - 原因：`config.yml` 的 `menu_items` 写了三条（门户 `home`、管理 `admin`、新窗口 `home_ext`），DooTask 应用列表按菜单项逐个渲染，图标相同、名字都被截断成「内网系统…」，看起来就是三个重复
  - 修复：只保留一条 `home`，管理入口移到门户页右上角齿轮（仅白名单管理员可见）
  - 升级后旧的两条菜单可能仍留在 DooTask 数据库里，需要在服务器上清理（见 README「升级到 1.8.0」）
- **清单历史版本 + 一键回滚**
  - 每次点「保存」前，先把当前 `systems.json` 复制到 `/data/history/systems-YYYYMMDD-HHmmss.json`，最多保留最近 30 份，超出自动删最旧的
  - 管理页新增「历史版本」折叠区：列出每份快照的时间与条目数，点「恢复」即回滚
  - 回滚本身也会先快照当前清单，回滚错了还能再回滚回来
  - 新增两个管理接口：`GET admin/api/history`、`POST admin/api/restore`
- **`/diag` 加了管理员校验**
  - 原来任何人访问 `/apps/gateway/diag` 都能看到清单 key、内网地址、storeFile 路径等拓扑信息
  - 现在必须带白名单里的 `user_id`，否则返回 `403 forbidden`
- **新增 `/api/me`**
  - 返回 `{uid, admin, restricted}`，门户页据此决定是否显示管理齿轮
  - 不带 `user_id` 时返回 `admin: false`，不会误判
- 门户页新增「最近访问」：本机记住最近 8 个，最常用的 3 个以胶囊按钮置顶（`localStorage`，不上传服务器）
- 1.7.1 的门户页 / 502 页窄屏适配、1.7.0 管理页卡片化、1.6.9 握手、1.6.8 CORS 全部保留

## 1.7.1

- **其余页面一并做窄屏适配（承接 1.7.0 管理页的改动）**
  - **门户页 `portal.html`（内网系统列表）**：原来搜索框固定 220px、页边距 24/20px、卡片按 220px 自动填充，手机上虽然能显示但偏挤
    - 新增 `@media (max-width: 760px)`：搜索框独占一行且 100% 宽（16px 字号防 iOS 放大），卡片强制单列、点击区加高到 66px、圆角加大
    - 卡片按压态改为浅绿底（`.card:active`），去掉手机上没有意义的 hover 位移
    - 卡片名称右侧留 58px，避免右上角「内嵌 / 新窗口」角标压住长名称
  - **502 故障页（`server.js` 的 `fail()`）**：原来是一个裸 HTML，没有 viewport、页边距写死 40px、无深色模式
    - 补 `viewport`、`max-width: 620px` 居中、手机下页边距收窄到 24/16px
    - 补深色模式配色
    - 错误信息 `word-break: break-all`，长 URL / 长报错不再撑破屏幕
    - 新增绿色「返回」按钮（`history.back()`），手机上不用靠系统手势退出
- 1.7.0 的管理页卡片化、1.6.9 握手、1.6.8 的 CORS 全部保留，桌面端渲染与 1.7.0 一致

## 1.7.0

- **修管理页在手机上排版崩坏（表格被挤成竖排单字）**
  - 现象：iPhone 宽度下打开「内网系统管理」，7 列被强行塞进 ~390px 宽，输入框只剩几十像素，「内网地址」只显示 `http:/`，名称/备注只剩一个字，右侧「免密进入」整列溢出到屏幕外
  - 原因：`.table-wrap` 只是 `overflow-x: auto` 横向滚动，`table { width: 100% }` 把列压到最小可用宽度，输入框 `width:100%` 跟着塌缩；窄屏没有做任何布局切换
  - 修复：新增 `@media (max-width: 760px)` 断点，窄屏把**表格转成卡片流**
    - `thead` 隐藏，`tr` 变成一张带圆角边框的卡片，`td` 改为 `grid`：左侧 66px 字段名 + 右侧占满的输入框
    - 字段名由 `data-label` 提供，`cell()` 里按列自动注入（地址段 / 名称 / 内网地址 / 备注 / 免密进入 / 内嵌 / 操作），不用手写 7 处
    - 输入框字号提到 16px（顺带规避 iOS Safari 聚焦自动放大），内边距 10px
    - 「内嵌」复选框放大到 20px；操作按钮高度 36px 并在窄屏下平分宽度
    - 工具栏 `sticky` 吸顶、三个按钮等分，滚动时保存按钮始终可见
  - 桌面端（>760px）布局与 1.6.9 完全一致，无改动
- 1.6.9 的微应用 hello 握手、1.6.8 的 CORS 头、服务端反代与热加载全部保留

## 1.6.9

- **修「页面明明返回 200，窗口转圈十来秒后仍报『应用加载失败』」——真正原因是缺微应用握手**
  - 从 DooTask 桌面客户端（1.12.0，Electron 38.8.6）里把负责渲染应用窗口的组件 `MicroAppFrame` 解出来看了逻辑：
    - 应用被标记为需要 SDK 时，iframe 加载后开始一个 **10 秒** 计时器
    - 计时器内必须收到应用发来的握手消息，否则调用 `loadErrors[name] = 0` —— 界面上就是「应用加载失败」，且因为错误码是 0，不会显示「服务器返回错误 HTTP xxx」那一行
    - 这与实际现象完全一致：`GET /apps/gateway/ 200`、`systems.json 200`，页面渲染正常，约 10 秒后报错、无状态码
  - 握手协议（官方 `@dootask/tools` 3.4.0，协议第 2 版）：
    - 应用加载后向父窗口 `postMessage({ dootask: 2, kind: "hello", sdk: "2.0.0" }, "*")`
    - 宿主校验来源窗口与 origin 后回 `welcome`，随后窗口进入就绪状态、停止转圈
  - 修复：`portal.html`、`admin.html` 在 `<head>` 里尽早发送 `hello`，并在 `DOMContentLoaded`、`load` 以及 200ms/1s/3s/6s 各重发一次，兜住加载时序与宿主注入时机
  - 页面不在 iframe 里时（浏览器直接打开）该脚本无副作用
- 1.6.8 的 CORS 修复保留：跨源预检现在是 `204` + 完整 `Access-Control-Allow-*`，应用从 `http://localhost:22223` 发起的跨源请求不再被浏览器拦
- 服务端反代、清单热加载、管理页逻辑与 1.6.8 一致

## 1.6.8

- **修「页面已经返回 200，宿主仍然报『应用加载失败』」——真因是 CORS 预检被拦**
  - 1.6.7 把 url 改成绝对地址后，服务器 nginx 日志已能收到 `GET /apps/gateway/ 200`（5399 字节），`systems.json` 也正常拉取，说明页面本身加载成功了
  - 但窗口仍然转圈、随后报「应用加载失败」，且**不带**「服务器返回错误 HTTP xxx」这一行 —— 说明宿主拿到的错误码是 0（浏览器层失败，不是服务器返回码）
  - 实测服务端：带 `Origin: http://localhost:22223` 的 `OPTIONS` 预检被当成普通请求，直接返回了 HTML，响应头里**没有** `Access-Control-Allow-Origin`
  - 客户端界面跑在 `http://localhost:22223`，应用地址是 `http://dootask.szfixedstar.com:63789`，属跨源访问（且目标解析到内网 192.168.1.235，触发浏览器的私有网络限制），预检不过 → 请求被判失败 → 宿主展示「应用加载失败」
  - 修复：`server.js` 在请求入口对**所有**响应统一下发 CORS 头
    - 有 `Origin` 时回显该 Origin，并允许 credentials、允许私有网络预检（`Access-Control-Allow-Private-Network: true`）
    - 无 `Origin` 时回 `*`
    - `OPTIONS` 预检直接回 `204`，不再落到页面路由
- 服务端反代、热加载、管理页逻辑与 1.6.7 完全一致

## 1.6.7

- **修「应用窗口一直报『应用加载失败』」——找到真正原因了：客户端把地址解析到了本地**
  - 你们用的是 DooTask Windows 桌面客户端（Electron 38.8.6，UA 里带 `MainTaskWindow/win32/x64`）
  - 客户端的界面本身跑在 `http://localhost:22223/` 这个本地服务上
  - 菜单里写 `url: /apps/gateway/` 时，客户端把它当成本地路径打开，实际请求的是 `http://localhost:22223/apps/gateway/`，本地服务返回 **404 File not found**
  - 铁证：改动前打开应用窗口时，服务器 nginx 日志里**一条 `/apps/gateway/` 请求都没有**；而直接测 `http://localhost:22223/apps/gateway/` 就是 404
  - 修复：`menu_items` 的 `url` 全部改成**带协议和端口的完整地址** `http://dootask.szfixedstar.com:63789/apps/gateway/`
  - 换域名时记得同步改这三处 url
- 服务端逻辑无改动
## 1.6.6

- **修「应用窗口『应用加载失败』」——这次是路径解析问题**
  - 实测：`/apps/apps/gateway/` 返回的是 **2040 字节的 DooTask 英文页面**，不是我们的门户
  - 原因：`config.yml` 里写的是 `url: apps/gateway/`，**没有前导斜杠**，是相对路径。宿主的页面本身就在 `/apps` 这一层，按相对解析就会拼成 `/apps/apps/gateway/`，加载出来的是 DooTask 自己的页面，宿主于是判定失败
  - 修复：两处 `url` 全部改成**绝对路径** `url: /apps/gateway/` 与 `url: /apps/gateway/admin/?user_id={user_id}`。绝对路径在任何解析基准下都从站点根开始，不会再被拼错
  - 另外新增第三个菜单项「内网系统（新窗口）」，`type: external`，由系统浏览器直接打开 `/apps/gateway/`，**完全绕开 iframe**。万一宿主窗口仍有问题，点这一条一定能用
- 服务端与 UI 无改动；探活 `user-agent` 同步到 `1.6.6`
## 1.6.5

- **修「DooTask 应用窗口里一直显示『应用加载失败』」——找到真凶了：nginx 的 301 丢了端口**
  - 证据链：请求 `/apps/gateway`（不带尾斜杠）返回 `301`，`Location: http://dootask.szfixedstar.com/apps/gateway/` —— **端口 63789 没了**
  - 而 `http://dootask.szfixedstar.com/`（80 端口）打开的是另一个系统 `WeKnora`，不是 DooTask
  - 所以宿主窗口一旦用不带尾斜杠的地址加载，就会 301 跳到 80 端口、加载出 WeKnora 的页面，宿主判定失败 → 「应用加载失败」
  - 根因是 nginx 的 `return 301 /apps/gateway/;`：它默认把相对 Location 转成绝对地址，用的是 `$host` 且补默认端口 80
  - 修复：`location = /apps/gateway` **去掉 301，直接反代到容器**（容器对 `/` 本来就会返回门户页），一次请求搞定，不留跳转
  - `location /apps/gateway/` 保持不变
- 服务端与 UI 无改动；探活 `user-agent` 同步到 `1.6.5`
## 1.6.4

- **修「用着突然 nginx 502，过一会儿自己又好了」**：这是本轮实测到的真故障——连续十几次请求全是 `502 Bad Gateway`（157 字节 nginx 默认页，不是网关自己的 502 页），几分钟后再测又稳定 200 六次
  - 症状指向**容器进程反复退出再被 `restart: always` 拉起来**，退出期间 nginx 连不上 `gateway:8080` 就吐默认 502
  - 根因在代理流转发：`pres.pipe(res)` 这一支**没有给上游响应流挂 error 监听**（只有做 HTML 改写的分支有），上游中途断开、或用户在手机上看视频时切后台/断网导致客户端提前关连接，`pres` 就会 emit 未处理的 `error`
  - Node 15 起未处理的 Promise 拒绝默认 **直接终止进程**，未捕获异常同理；容器里没有守护，进程一退就重启，重启那几秒就是 502
  - 修复三处：① 给 `pres` / `res` 双向挂 error 与 close 清理；② 给客户端请求流 `req` 挂 error，避免上传中途取消把进程带走；③ 进程级 `uncaughtException` / `unhandledRejection` 兜底，只记日志不退出
  - 顺带补 `server.on('clientError')`，畸形请求头不再抛到进程顶层
- 服务端功能与 1.6.3 一致，UI 无改动；探活 `user-agent` 同步到 `1.6.4`
## 1.6.3

- **图标出来了但点进去「加载失败」**：1.6.2 给菜单项补了 `path` 与 `mode`，这两个字段在 1.11+ 里表达的是「应用内路径」和「打开方式」，宿主会把它们拼成 `/apps/<应用ID>/<path>` 再加载
  - 本应用没有申请独立应用 ID（顶层 `id` 加进去会让整个描述符解析失败，1.5.0 已验证），宿主拿不到 ID 时拼出的地址落空，iframe 就停在「加载失败」
  - 本次**去掉 `path` 与 `mode`**，只保留 `key` + `title`，让窗口加载重新回退到 `url: apps/gateway/` 这条实测 200 的旧通道
  - `key` 必须留：1.6.1 因为它缺失，菜单里连图标都不出现
- 顶层字段依旧不动，版本号由目录名 `1.6.3/` 决定；服务端功能与 1.6.2 完全一致，探活 `user-agent` 同步到 `1.6.3`
## 1.6.2

- **应用装成功后 DooTask 界面里没有入口**：1.6.1 为了保证「能装上」，把 `menu_items` 里的新版窗口协议字段一起删了，结果主程序能装、但渲染应用菜单时拿不到 `key`，入口不显示
  - 只在 `menu_items` 每一项里**补回 `key` / `title{zh,en}` / `path` / `mode`**，`key` 取 `home`（门户）与 `admin`（管理页）
  - **顶层字段一个都不加**：不加 `id` / `version` / `min_dootask_version`（1.5.0 就是加了这批导致点确认没反应），版本号继续由目录名 `1.6.2/` 决定
  - 旧字段 `location` / `url` / `label` / `type` / `visible_to` / `keep_alive` / `capsule` 全部保留，新旧两套解析器都能读
- 服务端功能与 1.6.1 完全一致，探活 `user-agent` 同步到 `1.6.2`
## 1.6.1

- **回退 1.6.0 的错误改造**：1.6.0 把编排文件从版本目录挪到包根平铺，判断有误。DooTask 应用的版本机制始终是「版本目录名即版本号」，安装器按最高版本目录整包取 `docker-compose.yml` / `nginx.conf` / `install.sh` / `app/`；包根平铺会让安装器找不到版本，表现就是上传后点「确认」没有任何反应
  - 恢复 `1.6.1/` 版本目录，`docker-compose.yml`、`nginx.conf`、`Dockerfile`、`install.sh`、`app/` 全部回到该目录内
  - `1.6.0/` 目录与 `intranet-gateway-1.6.0.zip` 按「保留每一个版本」的约定不删，留作回溯
- **`config.yml` 回归商店已验证的字段 schema**：删除 1.5.0 引入但未在应用商店规范中登记的 `id` / `version` / `min_dootask_version` 及 `menu_items` 里的 `key` / `title` / `path` / `mode`
  - 只保留 `name` / `description` / `tags` / `author` / `website` / `github` / `document` / `fields` / `require_version` / `menu_items(location,url,label,type,visible_to,keep_alive,capsule)` / `hooks`
  - 这些字段组合是 1.4.3 在线上实际装成功过的写法，先保证「能装上」，再谈 1.12.0 的路径问题
  - `version` 字段去掉后，版本号由目录名 `1.6.1/` 决定，不会再出现「config 写 1.6.0、目录却是 1.5.0」这种自相矛盾
- 首装默认清单仍为 `oa`（`http://192.168.50.208:8091`），不回到早已 404 的 `training`
- 保留 `logo.png`（256×256，1.6.0 新增）
- 服务端功能与 1.6.0 完全一致，探活 `user-agent` 同步到 `1.6.1`

## 1.6.0

- **修复「上传安装包后点确认没反应 / 从 URL 安装失败」**：目录结构不符合应用商店 0.8.x 的规范
  - 官方微应用文档规定的标准包结构是 `config.yml`、`docker-compose.yml`、`nginx.conf`、`logo.png`、`README.md` **全部在包根目录同级**；本应用从 1.0.0 起用的是「版本目录」旧机制（编排文件放在 `1.5.0/` 子目录里），1.12.0 的商店按新规范在根目录找不到 `docker-compose.yml`，解析失败且前端不报错，表现就是点「确认」毫无反应
  - 现改为**根目录平铺**：`docker-compose.yml`、`nginx.conf`、`Dockerfile`、`install.sh`、`app/` 全部移到包根，与 `config.yml` 同级
  - 上传用的 zip 只含根目录平铺文件，避免同一份编排文件出现两条路径；历史版本目录 `1.1.0`~`1.5.0` 在仓库里一个都没删，需要回滚时直接装对应版本的 zip 即可
- **补上缺失的 `logo.png`**：文档要求包根有 `logo.png`，此前只有 `logo.svg`，可能是应用商店图标校验不通过的原因之一。现提供 256×256 PNG（深蓝圆角底 + 白色环形入口图形），`logo.svg` 继续保留给网页图标用
- `config.yml` 的 `version` 同步到 `1.6.0`，探活 `user-agent` 同步到 `1.6.0`
- 服务端功能与 1.5.0 完全一致，本次只改打包结构与图标

## 1.5.0

- **适配 DooTask 1.12.0 / 应用商店 0.8.x / 窗口协议 v2**：主程序升级后 `/apps/*` 全部落到前端兜底页（返回 2064 字节的 `login.html`，连 `/apps/notexist-xyz/` 也一样），说明新版不再按旧安装记录生成 `/apps/<app>/` 的反代规则
  - `config.yml` 补齐新版必填字段：`id: gateway`（稳定应用 ID，决定 `/apps/gateway/` 路径）、`version: "1.5.0"`、`min_dootask_version: "1.11.0"`
  - `menu_items` 每条补新版窗口协议字段：`key`、`title{zh,en}`、`path`、`mode: page`（整页打开）；旧字段 `url` / `label` / `type: iframe` 全部保留，新旧安装器都能解析
  - 首装默认清单由 `training` 改为线上实际在用的 `oa`（`training` 这个 key 早已 404）
  - 重装/升级后由新版商店重新生成转发规则，`/apps/gateway/` 恢复由容器响应
- 服务端逻辑无改动（跨版本路径前缀本来就按实际挂载点动态计算，`id` 变更也不会写死路径），探活 `user-agent` 同步到 `1.5.0`
- 冒烟 **54 项**、真起服务 **13 项**全部通过（jsdom 那套用例的临时脚本目录已被系统清理，本轮没有重跑，不虚报为通过）

## 1.4.3

- **针对 iPhone（DooTask App 内嵌 / Safari 外部）视频起不来**：上游那个 30px 的 ▶ 小圆点在 iOS 里经常点不动（被上游自己的暂停/验证遮罩盖住、或尺寸太小），点不动就等于「放不了」
  - 触屏设备在视频正中间加一个**大号「▶ 播放」浮层**（`z-index` 高于上游所有遮罩），点它直接 `video.play()`
  - `play()` 被 iOS 拒绝（`NotAllowedError` 等）时，立刻提示并用**系统播放器新窗口打开视频原始地址**（iPhone 上就是全屏原生播放器，不依赖 WebView 的全屏权限）
  - 播放成功后浮层自动移除；视频 `playing` 后原生控制条接管进度与全屏
  - 实测确认该视频对 iOS 是兼容的：`avc1` **High profile（profile_idc=100）level 4.0**、1920×1080、166 个关键帧（约 8 秒一个）、`mp4a`（AAC-LC，2 声道 48kHz）、moov 前置；网关对 iPhone UA 返回 `200 / Content-Length: 894745143`、`Range` 请求返回 `206 + content-range`，问题不在文件与代理层
- 冒烟 52 → **54 项**；jsdom 桌面/触屏 **15 项**全过

## 1.4.2

- **移动端播放增强**（针对手机上「无法播放、无法全屏」）：上游播放器是自绘的，只有一个 30px 的 ▶ 按钮，**没有原生控制条、也没有任何全屏入口**，视频元素本身也没有 `controls`
  - 触屏设备（`maxTouchPoints > 0` 或 `pointer: coarse`）自动给 `<video>` 补 `controls`、`playsinline`、`webkit-playsinline`、`x5-playsinline`，让手机能直接点视频本身播放、并调用系统播放器的全屏
  - 视频右上角注入「**全屏**」按钮：优先 `webkitEnterFullscreen()`（iOS），其次 `requestFullscreen()`（Android），都不行或失败就**新窗口打开视频原始地址**，由系统播放器全屏播放（该地址实测可匿名访问，返回 `206 Partial Content`）
  - 触屏时隐藏上游那条自绘控制条，避免和原生控制条叠在底部；桌面端行为完全不变
  - 进/出全屏前后 5 秒内放行 `window.blur`，否则上游的「失焦自动暂停」会在进全屏的瞬间把视频暂停
  - 视频加载失败时在画面上显示 `video.error.code` 和地址，便于直接截图定位
- 冒烟 46 → **52 项**：新增触屏识别、原生控制条、全屏按钮、全屏兜底、隐藏自绘控制条、全屏放行 blur 六类断言；另在 jsdom 里分别按「桌面 / 触屏」双向验证（13 项全过）

## 1.4.1

- **修复「视频无法播放」**（实测视频章节 `/uploads/mwx94fft-*.mp4`、共享盘视频 `/api/shared-drive/file?path=...`）：课程数据里的地址是根绝对路径，播放器节点是前端用 innerHTML 运行时拼出来的，之前的改写只覆盖 HTML 源码里的静态属性，管不到运行时生成的节点。浏览器于是按「DooTask 域名根」去取，`/uploads/x.mp4` 实际返回的是 DooTask 首页那段 HTML（`200 text/html`），`<video>` 解码失败，表现为一直转圈 / 黑屏 / 报错
  - shim 增加 `MutationObserver`：监听后续插入的节点和 `src/href/poster/data-src/data-url` 属性变化，把单斜杠开头的根路径补上网关前缀（已带前缀的不重复加，`//cdn...` 和相对路径不动）
  - 现已覆盖 `video/source/img/a` 以及代码里 `el.src = '/uploads/x.mp4'` 这类后设写法
  - 只影响浏览器里的地址解析，服务端代理本身无改动；实测经网关取视频支持 `Range`，返回 `206 Partial Content`，可拖动进度条
- 冒烟 42 → **46 项**：新增「shim 监听运行时元素」「覆盖 src/href/poster」「只改单斜杠根路径」「shim 语法可执行」四类断言
- 探活脚本的上游 `user-agent` 由 `1.3` 改为 `1.4.1`

## 1.4.0

- **新增「免密进入」**：管理页每个系统多出「免密账号 / 免密密码」两栏，填好后，网关在**服务端**用这个账号登录上游系统（默认 `POST /api/auth/login`，取响应里的 `token`），再把 token 注入页面 `localStorage`；用户从 DooTask 打开该系统就是登录状态，不用再输一次账号密码
- 注入脚本是同步脚本，放在 `</head>` 最前面，先于上游自己的 `js/api.js`、`js/login.js` 执行，所以上游的「未登录就跳 login.html」分支不会触发
- 注入地址带 10 分钟时效的 HMAC 签名，签名不对外可用；每次页面加载最多触发一次上游登录（服务端缓存 60 秒）
- 密码只存在数据文件里，管理接口只返回 `account` + `hasPassword`，不回显密码；保存时留空表示沿用旧密码
- `/diag` 增加 `ssoKeys`，能直接看出哪些系统开了免密
- 冒烟用例 34 → **42 项全过**，新增：注入位置、token 写入、签名被篡改 403、密码留空沿用、关闭免密后不再注入

## 1.3.3

- **修复「进系统闪一下又跳 404」**：培训系统的 JS 里有 `location.replace('/login.html')`、`location.replace('/index.html')` 这类裸绝对路径，之前只改写 HTML/CSS，JS 里的跳转把浏览器直接送出网关，落到 DooTask 根目录的 `/login.html`，显示成灰底 404
- 现在 JS（`text/javascript` 等）也会被改写：只改 `location.href/replace/assign`、`window.location =` 这类跳转目标，普通字符串（如 `'/index.html'` 变量值）不动，避免误伤
- 补上 `<meta http-equiv="refresh" content="0;url=/login.html">` 的改写
- 冒烟用例从 29 项增加到 34 项，新增 JS 跳转、meta refresh、普通字符串不被误改三类断言

## 1.3.2

- **修复清单丢失**：改用 docker 命名卷 `gateway-data:/data`（原来写 `../data:/data`，实测在 DooTask 环境里没挂上，管理员保存的清单重启即丢，回到安装时的旧种子）
- `/diag` 增加 `dataMounted`、`mounts`、`storeFile`、`storeExists`、`storeBytes`，可自证数据有没有落盘
- 发布到 GitHub，支持应用商店「从 URL 安装」填仓库地址

## 1.3.1

- **安全修复（重要）**：1.3.0 的管理接口在公网可被匿名调用——实测同一外网地址不带任何身份即可改写系统清单，进而借 DooTask 服务器访问任意内网地址（SSRF）
  - 匿名（不带 `user_id`）现在只能读，且响应里隐去 `url`，不暴露内网拓扑
  - 写清单、调连通性测试一律要求 `user_id` 在白名单内，否则 403
- 管理页在未识别身份时显示「只读模式」并禁用保存按钮，避免白改一通
- 其余同 1.3.0

## 1.3.0

- 管理页布局：顶部留出 DooTask 胶囊按钮（⋯ / ◎）的安全区，`保存` 不再被遮挡；工具栏单独一行并吸顶
- `ADMIN_USERS` 回归安装表单，默认 `9`；管理接口按 `user_id` 校验，未识别到 `user_id` 时静默放行（避免把自己锁在门外）
- 兼容两种投递方式：无论 DooTask 是否剥掉 `/apps/<app>/` 前缀，门户、管理页、`systems.json`、各系统代理都能命中
- `nginx.conf` 增加 `X-Forwarded-Prefix`，页面内链接按浏览器真实前缀生成
- 新增 `/diag` 自检接口：返回 `{path, logical, forwardedPrefix, keys}`，用来判断 404 是不是发生在 nginx 那一层

## 1.2.2

- 修正管理页顶部提示语：1.2.1 已移除 `ADMIN_USERS` 字段，页面却还提示“未设置 ADMIN_USERS”，装完找不到对应设置项
- 现在明确说明权限口径：由 DooTask 菜单的 `visible_to: admin` 控制（只有管理员能看到入口），并显示当前 `user_id` 便于核对
- 行为与 1.2.1 一致（服务端仍支持通过环境变量设置 `ADMIN_USERS` 白名单，只是不在安装表单里出现）

## 1.2.1

- 修复安装失败「生成 docker-compose.yml 失败」：compose 里曾引用 `${APP_BASE_PATH}` 和 `${ADMIN_USERS}` 两个变量，生成器解析不了直接报错
  - 数据卷改写成 `../data:/data`（就是应用目录下的 `data`，不依赖任何变量）
  - 去掉 `ADMIN_USERS` 环境变量与对应字段；需要强限制时再手动加回
- `install.sh` 不再 `set -eu`，校验失败只打警告，钩子永远返回 0，避免因校验异常把安装带崩
- 功能与 1.2.0 一致：管理员配置页、热生效、测试连通性

## 1.2.0

- 新增「内网系统管理」页面（`/apps/gateway/admin/`）：表格式增删改系统，不用再回 DooTask 应用设置里编辑 `SYSTEMS_JSON`
- 清单持久化到应用目录 `data/systems.json`（compose 挂载 `${APP_BASE_PATH}/data:/data`，升级版本不丢）
- 保存后热生效，无需重启容器；外部改文件也会在下次请求时自动重载
- 新增「测试」按钮：由网关容器直接探测内网地址，8 秒超时，马上能看出地址通不通
- 新增 `ADMIN_USERS` 配置项（DooTask 用户 ID 白名单），管理接口按 `user_id` 校验
- `SYSTEMS_JSON` 降级为「首次安装时的初始值」，之后以页面保存的清单为准
- 默认清单填入第一条真实系统：内部培训系统 `http://192.168.50.208:8091`

## 1.1.0

- 修复启动失败：`./data` 曾挂在只读挂载点 `/opt/gateway` 下面，导致 `mkdirat ... read-only file system`
- 去掉无用的 `./data` 数据卷（网关不落盘，日志走 stdout）
- `install.sh` 不再创建 `data` 目录；宿主机无 node 时跳过 JSON 校验而不是报错

## 1.0.0

- 首个版本：内网系统门户 + 同域路径反向代理
- 运行方式：官方 `node:20-alpine` 镜像 + `./app` 代码挂载，无需自建镜像（DooTask 安装时会强制 pull，自建 tag 会失败）
- 支持 HTML/CSS/绝对路径改写、`Set-Cookie` 与 `Location` 重写、WebSocket
- 支持 GBK 等非 UTF-8 页面（按字节处理，不破坏编码）
- 门户页支持搜索、内嵌/新窗口两种打开方式





