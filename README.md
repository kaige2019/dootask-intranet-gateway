# Intranet Gateway · 内网系统统一入口

把公司内网的网页系统收进一个 DooTask 应用里。用户在外网只打开 DooTask，点卡片就能用内网系统——**不需要 VPN，不需要装任何客户端，手机也一样**。

前提：**DooTask 服务器本身能访问这些内网地址**（应用跑在服务器上，它替浏览器去访问）。

## 工作原理

```
浏览器(外网) ──https──> DooTask 域名 /apps/gateway/oa/...
                              │  主程序 nginx：整段前缀转给网关容器
                              ▼
                     gateway 容器（本应用）
                              │  按 key 反代到内网地址
                              ▼
                     http://10.0.1.20:8080  （内网系统）
```

所有内网系统都挂在**和 DooTask 同一个域名**的路径下，因此：

- Cookie 是一方 Cookie（`Path` 被重写成 `/apps/gateway/<key>`），登录态能带住，不受 SameSite 拦截；
- iframe 是同源嵌入，剥掉 `X-Frame-Options` / `frame-ancestors` 后能正常显示；
- 不需要给每个系统配域名和证书。

## 怎么加系统：在应用里点页面填（推荐）

装好之后有第二个菜单「**内网系统管理**」（`/apps/gateway/admin/`），管理员在这里表格化增删改：

| 列 | 说明 |
| --- | --- |
| `key` | URL 段，只能 `a-z0-9_-`，对应 `/apps/gateway/<key>/`；`admin` 是保留字 |
| 名称 | 门户卡片标题 |
| 内网地址 | **DooTask 服务器能访问到的**地址，末尾不要带 `/`、不要带参数 |
| 备注 | 卡片副标题，可省略 |
| 内嵌 | 勾上在 DooTask 里内嵌打开；取消则新窗口打开（禁止被嵌入的系统选这个） |
| 测试 | 让网关容器直接去探目标地址，8 秒超时，马上能看出通不通 |

保存后**立即生效，不用重启容器**。清单落在容器 `/data/systems.json`，由 docker 命名卷 `gateway-data` 承载（升级、重装都保留）；手工改这个文件，下次请求也会自动重载。

写入权限有两道：菜单 `visible_to: admin`（普通员工连入口都看不到）+ 安装时填的 `ADMIN_USERS`（默认 `9`，管理接口按 `user_id` 校验）。页面顶部会显示当前 `user_id` 和白名单状态，便于核对。

安装时的 `SYSTEMS_JSON` 只在**首次启动**做初始值用：

```json
[
  {"key":"training","name":"内部培训系统","url":"http://192.168.50.208:8091","note":"培训视频 / 课件"},
  {"key":"oa","name":"OA 办公","url":"http://10.0.1.20:8080","embed":true},
  {"key":"mes","name":"MES 生产","url":"http://10.0.1.30:8081","embed":false}
]
```

`embed: false` 表示用新窗口打开（默认 `true`）。

## 免密进入：DooTask 登录后直接进去，不再输账号密码

适用场景：内网系统自己有登录页（手机号 + 密码、账号 + 密码），但员工已经登录了 DooTask，不想再输一次。

做法（1.4.0 起）：管理页每一行多出「**免密账号 / 免密密码**」两栏，填一个**可用的系统账号**，保存即可：

1. 用户在 DooTask 里点开该系统 → 网关先在自己这边（服务端）用这个账号调一次该系统的登录接口，拿到 token；
2. 网关把这个 token 通过一段**同步脚本**注入到页面 `<head>` 最前面（比系统自己的 `js/api.js`、`js/login.js` 先执行）；
3. 系统自己的启动逻辑读到 token → 认为已登录 → 直接进首页，不会再跳登录页。

清单里的等价写法（手工改 `/data/systems.json` 时用）：

```json
{
  "key": "training",
  "name": "内部培训系统",
  "url": "http://192.168.50.208:8091",
  "sso": {
    "account": "13800000000",
    "password": "该账号的密码",
    "loginPath": "/api/auth/login",
    "tokenKey": "zx_token",
    "tokenField": "token"
  }
}
```

- `loginPath`：登录接口，默认 `POST /api/auth/login`，请求体 `{"account","password","remember":true}`
- `tokenKey`：前端存 token 的 `localStorage` 键名（本培训系统是 `zx_token`）
- `tokenField`：登录响应里 token 的字段名（本培训系统是 `token`）

几个要说清楚的：

- **所有 DooTask 用户共用这一个账号**，学习记录、操作记录都记在它名下。要"一人一号"，得让内网系统支持把 DooTask 身份换成本人账号（改它的代码，或它本身支持 SSO 回调）。
- 密码只存在容器数据文件里，管理接口只回 `account` + `hasPassword`，**不回显密码**；保存时留空 = 沿用旧密码。
- 注入地址带 10 分钟时效的 HMAC 签名，别人拿到 URL 也不能长期当后门用；登录失败不会拦住使用，只是退回系统自己的登录页。
- 只对「**登录返回 token、前端存 localStorage 再带 `Authorization` 调接口**」的系统有效（本培训系统正是这种）。纯 Cookie 会话的老系统请把「方式」切到「登录态 cookie」（1.14.0 起）：网关用同一组账号密码调一次登录接口，把返回的会话 cookie 改写成 `Path=<网关前缀>` 种到网关域名下，之后浏览器每次请求都会带上它；登录接口路径可填，留空按 `/api/login`。

### 登录后回跳（1.14.0）

不少自写系统（如「老板日程」）的登录页是 `location.replace(next && next.charAt(0)==='/' ? next : '/')`：网关 302 到登录页时不带 `next`，登录成功就跳 `/`，在 iframe 里直接跑出网关。网关现在会给登录页 `<head>` 最前面注入一段自守卫脚本，缺 `next` 时自动补成 `<网关前缀>/`（保留原有 query），不改上游一行代码。

## 镜像：不用自建，直接用官方 node 镜像

DooTask 安装时会**主动 `docker pull` 每个 service 的镜像**。所以像 `intranet-gateway:1.0.0` 这种不带 registry 的自建 tag 会失败（它被解析成 `docker.io/library/intranet-gateway`，镜像站里没有）。

本应用的 compose 用的是 `node:20-alpine`（公共镜像，能正常拉取），代码通过 `./app` 挂载进容器执行，**不需要构建任何镜像**。

如果公司有私有仓库（Harbor / 阿里云 ACR），也可以改成自建镜像：

```bash
docker build -f 1.2.0/Dockerfile -t harbor.company.com/it/intranet-gateway:1.2.0 1.2.0
docker push harbor.company.com/it/intranet-gateway:1.2.0
```

然后把 compose 的 `image` 改成 `harbor.company.com/it/intranet-gateway:${PLUGIN_VERSION}`，并确保 DooTask 宿主机已 `docker login`。

## 安装

### 方式一：从 GitHub 用 URL 安装（可收更新）

仓库：`https://github.com/kaige2019/dootask-intranet-gateway`

1. 管理员进入应用商店 →「从 URL 安装」→ 粘贴仓库地址 → 提交。
2. 安装参数里确认 `SYSTEMS_JSON`（已预填内部培训系统）与 `ADMIN_USERS`（默认 `9`）。
3. 后续升级：仓库里新增版本目录（如 `1.4.0/`）后，用同一个地址再装一次，DooTask 会识别到更高版本并走升级流程（管理页里保存过的清单保留）。

### 方式二：上传压缩包

1. 把整个应用目录打成 zip / tar.gz（不要带上 `data/`）。
2. 管理员进入应用商店 →「上传本地应用」→ 选择压缩包安装。
3. 应用设置里确认 `SYSTEMS_JSON` 和 `ADMIN_USERS`（默认 `9`，改成你自己的用户 ID）。
4. 打开「内网系统管理」菜单，按需增删改并点「测试」确认连通。

> **清单会不会丢**：1.3.2 起清单存 docker 命名卷 `gateway-data`（挂在容器 `/data`）。升级、重装都保留；只有卸载时勾选「删除数据」才会清空，清空后按 `SYSTEMS_JSON` 重新播种。
> 自检：打开 `/apps/gateway/diag`，看 `dataMounted` 是否为 `true`、`storeExists` 是否为 `true`。

> 如果安装流水线报 `docker pull failed`，先看失败的是哪个镜像：本应用应该只有 `node:20-alpine`，它是公共镜像；若你们环境连公共镜像站也不通，就改用上面的私有仓库方式。
>
> 如果报 **`生成 docker-compose.yml 失败`**：说明 compose 里出现了 config.yml 没定义的变量（DooTask 生成时直接报错，轮不到 docker 报）。当前版本只引用 `${SYSTEMS_JSON}` 和 `${ADMIN_USERS}`，数据卷用命名卷 `gateway-data`，不引入别的变量；以后改 compose 时别加未定义变量。

## 已做的改写（也是排障对照表）

| 项 | 处理 |
| --- | --- |
| `X-Frame-Options` | 不转发，允许被 DooTask 内嵌 |
| `Content-Security-Policy` | 只摘掉 `frame-ancestors` 指令，其余策略保留（shim 用外链脚本，`script-src 'self'` 下也能跑） |
| `Set-Cookie` | 去掉 `Domain`，`Path` 改写到 `/apps/gateway/<key>` |
| `Location`（302/303） | 内网绝对地址、`//host`、`/path` 都改写到前缀 |
| HTML 属性 | `href/src/action/formaction/poster/data-src` 里的 `/path` 加前缀 |
| CSS | `url(/path)`、`@import "/path"` 加前缀 |
| 前端 JS | 注入 shim，改写 `fetch`、`XMLHttpRequest.open`、`history.pushState/replaceState`、`window.open` |
| 脚本跳转 | JS 里的 `location.replace('/x')`、`location.href='/x'`、`window.location='/x'` 加前缀；`<meta http-equiv="refresh">` 的 `url=/x` 同样加前缀（1.3.3 起） |
| 运行时生成的节点 | 前端用 `innerHTML` 拼出来的播放器、卡片里的 `/uploads/x.mp4`、`/api/shared-drive/...`，由 shim 的 `MutationObserver` 补上前缀（1.4.1 起） |
| 免密进入 | 服务端代登录（`POST /api/auth/login`），把 token 注入页面 `localStorage`，先于上游 JS 执行（1.4.0 起） |
| 编码 | 按字节（latin1）处理，GBK/GB2312 页面不会被写坏 |
| WebSocket | 支持升级握手透传（消息、看板、协同类系统） |
| 大文件 | 非 HTML 响应流式透传，不缓冲；HTML > 20MB 放弃改写直接透传 |

## 已知限制

- 页面里写死的**绝对地址**（`http://10.0.1.20:8080/...`）会被替换；但如果地址是运行时拼出来的、或走的是第三方域名（如统一认证 `sso.company.com`），要单独把该域名也接进来（加一个系统条目，或改代码里的替换规则）。
- 强制跳外域名的登录页（企业微信/钉钉 OAuth 回调）需要把回调地址也映射，通常要改内网系统配置。
- `Content-Security-Policy` 里如果有 `frame-ancestors` 之外的限制（如 `script-src` 白名单），可能拦掉 shim，需要在该系统侧放行或去掉 CSP。
- 大屏/报表类用 `canvas` 或大量 `window.open` 的系统，嵌入体验可能不如新窗口，把 `embed` 设成 `false`。
- **同源代价**：系统挂在 DooTask 同域下，它的前端 JS 与 DooTask 页面同源，理论上能读写同一份 `localStorage`。这是"免 VPN、零配置"的固有取舍；对来源不完全可信的系统，改用 `embed: false`（新窗口）也仍是同源，必要时就单独给它配域名反代。

## 安全须知（一度踩过的坑）

这套网关本质是「让公网请求代你去访问内网」，所以管理接口绝不能匿名开放：

- 匿名（URL 里没有 `user_id`）只能读清单，而且返回里 `url` 是空的，不暴露内网地址；
- 改清单、调连通性测试必须 `user_id` 命中 `ADMIN_USERS`，否则 403；
- 管理页从 DooTask 菜单打开时 URL 自带 `user_id`，正常使用不受影响；直接在浏览器敲地址会是只读模式。

**务必给端口加一层来源限制**（DooTask 域名最好挂在内网出口/VPN 或加 IP 白名单），`ADMIN_USERS` 只是应用层的第二道锁，挡不住拿到你用户 ID 的人。

## 排障

容器内先自测到内网的通路：

```bash
docker exec -it <gateway容器> node -e "fetch('http://10.0.1.20:8080/').then(r=>console.log(r.status)).catch(e=>console.log(e.message))"
```

页面 502 说明网关连不上目标；能出页面但登录跳回内网地址，说明该系统的跳转地址不在替换规则里，把日志里的实际地址抓出来补规则。

### 视频一直转圈 / 黑屏 / 放不了

先确认不是视频文件本身的问题：在浏览器里按 F12 打开 Network，看视频请求落到哪个地址、返回什么。

- 请求地址是 `http://<DooTask域名>/uploads/xxx.mp4` 或 `/api/shared-drive/...`（**没有 `/apps/gateway/<key>` 前缀**）→ 已经绕出网关，DooTask 返回的是首页那段 HTML，`<video>` 解码失败。1.4.1 已修（shim 监听运行时节点），升级后强刷一次页面即可。
- 请求地址有前缀但返回 404 → 上游系统找不到该文件，检查文件是否还在、共享盘路径是否可访问。
- 返回 200 但不动 → 看响应头有没有 `Accept-Ranges: bytes`；网关支持 `Range` 透传，实测返回 `206 Partial Content`，可以拖动进度条。

### 手机上视频放不了 / 没有全屏按钮

上游播放器是自绘的，只有一个 30px 的 ▶ 圆形按钮，**没有原生控制条、也没有全屏入口**，所以在手机上既点不到播放，也没法全屏。1.4.2 起按设备自动适配：

- 触屏设备会给 `<video>` 补 `controls` + `playsinline`，并在画面右上角加一个「全屏」按钮（iOS 走 `webkitEnterFullscreen`，Android 走 `requestFullscreen`，都不行就新窗口打开视频地址用系统播放器）。
- 触屏时上游那条自绘控制条会被隐藏，避免和原生控制条叠在一起；桌面端完全不变。
- 进全屏瞬间的 `blur` 会被放行，否则上游的「失焦自动暂停」会让视频一进全屏就停。
- 还放不了时画面上会出现 `视频加载失败 code=...`，把这张截图发出来即可定位是哪一类错误（4 = 格式不支持）。

**iPhone 特别说明（1.4.3）**：iOS 内嵌 WebView 里上游那个小圆点经常点不动，所以触屏设备视频正中间会多一个大号「▶ 播放」浮层；如果 `play()` 被系统拒绝，会自动用系统播放器打开视频原地址（iPhone 上是全屏原生播放器）。这条通道不依赖 WebView 的全屏权限，是 iOS 上最稳的兜底。

前提是 App 内的 WebView 允许播放视频；如果公司 DooTask App 封装层禁用了媒体播放，需要客户端侧放开，这不是网关能改的。

### 打开就是 404，怎么定位

按顺序看三层，一步就能锁定：

1. 浏览器打开 `<你的DooTask域名>/apps/gateway/diag`
   - 返回一段 JSON（含 `keys`、`path`）→ 请求已经进了网关容器，404 是目标系统自己的，改改写规则。
   - 还是那个 404 页面 → DooTask 没把 `/apps/gateway/` 交给容器，是主程序 nginx 那层。
2. 再试 `<域名>/apps/intranet_gateway/`（DooTask 用应用目录名自动建的那条路由）
   - 能出门户 → 说明是自定义 `nginx.conf` 没被加载，把两个菜单的 `url` 改成 `apps/intranet_gateway/`、`apps/intranet_gateway/admin/?user_id={user_id}` 即可，不再依赖 nginx.conf。
3. 在 DooTask 宿主机确认配置有没有进去：

```bash
docker ps --format '{{.Names}}' | grep -i nginx
docker exec <上面那个名字> nginx -T 2>/dev/null | grep -n "apps/gateway"
```

有输出说明 `nginx.conf` 已加载；没有输出就是没加载，走第 2 步的方案。
