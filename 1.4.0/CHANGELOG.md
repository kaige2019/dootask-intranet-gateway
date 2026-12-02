# Changelog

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
