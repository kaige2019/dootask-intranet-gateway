# Changelog（汇总索引）

各历史版本的完整说明见对应目录下的 `CHANGELOG.md`（`1.1.0/` 至 `1.5.0/`）。

## 1.6.0

- **修复「上传安装包后点确认没反应 / 从 URL 安装失败」**：包结构不符合应用商店 0.8.x 规范
  - 官方文档规定的标准包结构是 `config.yml`、`docker-compose.yml`、`nginx.conf`、`logo.png`、`README.md` 全部在包根目录同级；本应用此前用「版本目录」旧机制（编排文件放在 `1.5.0/` 里），1.12.0 的商店在根目录找不到 `docker-compose.yml`，解析失败且前端不报错，表现就是点「确认」毫无反应
  - 改为**根目录平铺**：`docker-compose.yml`、`nginx.conf`、`Dockerfile`、`install.sh`、`app/` 全部与 `config.yml` 同级
  - 补上缺失的 `logo.png`（256×256，深蓝圆角底 + 白色环形入口图形）
  - 上传用的 zip 只含根目录平铺文件；历史版本目录 `1.1.0`~`1.5.0` 一个没删，回滚时直接装对应版本 zip
- `config.yml` 的 `version` 与服务端探活 `user-agent` 同步到 `1.6.0`；服务端功能与 1.5.0 完全一致

## 1.5.0

- 适配 DooTask 1.12.0 / 应用商店 0.8.x / 窗口协议 v2：`config.yml` 补 `id: gateway`、`version`、`min_dootask_version`、`menu_items` 的 `key`/`title{zh,en}`/`path`/`mode: page`，旧字段全部保留；首装默认清单由 `training` 改为 `oa`

## 1.4.3

- iPhone / 触屏视频：视频中央加大号「▶ 播放」浮层，`play()` 被拒时用系统播放器新窗口打开原始地址

## 1.4.2

- 移动端播放增强：触屏自动给 `<video>` 补 `controls`/`playsinline`，右上角注入「全屏」按钮，全屏前后放行 `window.blur`

## 1.4.1

- 修复视频无法播放：shim 增加 `MutationObserver`，把运行时插入节点的根绝对路径补上网关前缀

## 1.4.0

- 新增免密进入：服务端代登上游系统，把 token 注入页面 `localStorage`，签名带 10 分钟时效

## 1.3.3

- 修复「进系统闪一下又跳 404」：JS 里的 `location.replace('/login.html')` 等跳转目标也改写

## 1.3.2

- 修复清单丢失：数据卷改为 docker 命名卷 `gateway-data:/data`

## 1.3.1

- 安全修复：匿名请求只能读且隐去内网地址，写操作要求 `user_id` 在白名单内

## 1.3.0

- 管理页顶部留出 DooTask 胶囊安全区；新增 `/diag` 自检接口

## 1.2.x

- 内置「内网系统管理」页，清单持久化、热生效、连通性测试；修复「生成 docker-compose.yml 失败」

## 1.1.0

- 修复 `./data` 挂在只读挂载点导致的 `read-only file system` 启动失败

## 1.0.0

- 首个版本：内网系统门户 + 同域路径反向代理
