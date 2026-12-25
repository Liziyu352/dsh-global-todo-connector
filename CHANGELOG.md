# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.3] — 2026-12-25 — DSH 0.4.0 适配：engines.dsh 更新为实测范围

### Changed

- `engines.dsh` 从 `>=0.2.3-0 <0.3.0` 更新为 `>=0.2.3-0 <0.3.0-0 || >=0.4.0-alpha.1 <0.5.0-0`。DSH 的兼容检查用的是 `semver.satisfies(version, range, { includePrerelease: true })`（app-boot `plugin-compatibility.ts:52`）。0.3.x 从未实测，显式排除；0.4.0-alpha.1 起按静态排查结论放行。
- 静态排查（对照 0.4.0-alpha.1 checkout）：无旧式 `ctx.on/once` 调用（唯一的 `.on` 是子进程事件）、无 `agent/request-error` 监听、不使用 workflow/Ralph/子代理后台派遣、不使用 `ctx.storage`、工具定义 `output:{schema,render}` 与 0.4.0 `ToolDefinition` 契约一致、注入服务 `tools`/`webServer`/`systemPrompt` 在 0.4.0 全部存在（服务键 `:` 分隔符迁移带兼容层，本插件未用关联键名）、profile patch 配置通过本插件 Config schema 校验（0.4.0 的配置严格校验不拒绝）。
- 回归防线：新增 `test/engines.test.mjs`，用与宿主完全相同的 satisfies 调用断言 0.2.x/0.4.0 通过、0.3.x 与 0.5.0-0 拒绝。

### Notes（数据迁移说明）

- 0.4.0 的 v3 存储迁移**不涉及本插件**：待办数据仍是 `~/.dsh/global-todo/*.json` 纯文件（todos.json/settings.json 格式未变），连接器自身的 hub/mirror 目录未受影响；无数据转换，无不可逆点。
- 动态验证（重启加载、写读重启闭环、跨工作区回归）在宿主重启窗口执行，结论记入交接文档。


## [2.0.1] — 2026-12-22 — push 与回拉互认：不再产生重复待办

- **Bug**：pushScope=`shared` 下 Agent 新增的无标签待办推送到下游后，push 只能记下 `remoteId: ""`（`task import` 不回传新 id）。下一次 pull 按标题恢复时只索引带 `client:<name>` 标签的本地待办，找不到这条 → 新建一份只有标题的副本，原本本地的描述、链接、来源会话全部丢失。表现就是同一条待办在列表里出现两次、一边有 `client:taskwarrior` 一边没有。
- **Fix**：pull 的标题恢复新增「已推送但未认领 remoteId」索引——凡是 `state.links[id].remoteId === ""` 的本地待办，都能按精确标题与回拉的远端记录重新挂上，并写回真实 remoteId，而不是复制一条。
- 测试：`test/engine.test.mjs` 新增 re-attach 用例（218 pass）。
- 数据修复：本机 t-fdf57c4a / t-c9349d47 重复已合并（保留 t-fdf57c4a，补 `client:taskwarrior` 标签，state links 指向 TW uuid），Hub 与本地一致。

## [2.0.2] — 2026-12-23 — Hub CAS 在 revision ≥ 257 后恒冲突

### Fixed

- `hub/store.py` `commit_file()` 用 `expected_revision is not current` 比较整数。revision ≤ 256
  时 CPython 小整数缓存让相同值的两个对象是同一个，一切正常；Hub 的 todo-store 写到 257 后
  每次 CAS 都变成 `True`（两个等值 int 不是同一对象），`PUT /v1/files/todo-store` 全部 409，
  镜像与连接器同步全线失败（`revision 不匹配，当前 revision 为 257`）。改成 `!=`。

### Tests

- `hub/tests/test_hub_v2.py` 新增 `test_commit_file_compares_large_revisions_by_value`，
  把 revision 推到 257 再验证相等 CAS 通过、旧 revision 仍被拒。Hub 测试 64 passed。

## [2.0.1] — 2026-12-23 — 回拉的远端记录重新认领已推送的无标签本地待办

### Fixed

- push 用 `task import -` 时下游不回传新 uuid，`state.links[id].remoteId` 为空；pull 的标题
  索引只收带 `client:<connector>` 标签的本地待办，Agent 用 `global_todo_add` 新增的无标签
  待办不在其中 → 下一次 pull 把远端记录当新记录导入，产生重复。`lib/engine.js` pull 新增
  `unlinkedPushIndex`，按精确标题把回拉的远端记录挂回 `remoteId === ""` 的已推送本地待办。

## [2.0.0] — 2026-12-22 — v2：Hub 中央待办库 + 本地回写

### Added

- **`connector.pushScope`: `owned | shared | all`**（默认 `shared`）。旧版 push 只推带
  `client:<name>` 标签的待办——Agent 用 `global_todo_add` 新增的、或从 Hub 同步来的无标签
  待办永远推不到下游。现在 `shared` 把「带本连接器标签 **或** 不带任何 `client:*` 标签」的
  待办都视为候选；`owned` 恢复旧行为；`all` 不筛归属。`inbox` 标签在任何 scope 下都不推。
- **本地回写镜像（`lib/mirror.js`）**：`config.hub.mirror`（默认 `true`）开启后，每
  `mirrorIntervalMs`（默认 15000）把 Hub 中央 `todo-store` 与本机
  `~/.dsh/global-todo/todos.json` 双向对账——按 id 合并（`updatedAt` 大者胜、平局 Hub 胜），
  trash 按 id 并集（匿名墓碑按 canonical JSON 去重），墓碑 `at >= updatedAt` 才删除 todo；
  CAS 冲突重读重合并最多 5 次。Hub 上来自其他实例的变更会写回本地给上游插件看，上游的
  增删改也会经 CAS 推到 Hub。
- **`manager.sync()` 前后镜像对账**：`fileProxy: hub` 时引擎读 Hub 中央库，同步前先对账
  本地刚新增的待办，同步后把连接器结果写回本地；镜像失败只 warn，不阻断连接器同步。
- `status.mirror` 字段（started / lastSyncAt / lastError / cycles / hubWrites / localWrites 等）。
- `changelog/robust.md`：经审查站得住的决策（pushScope 默认 shared、合并规则、CAS 发号等）。

### Changed

- `lib/engine.js` push 候选过滤从 `todo.tags.includes(connector.tag)` 改为
  `inPushScope(todo, connector)`；`lib/connector.js` 归一化并校验 `connector.pushScope`。
- `cordis.patch.yml` 默认配置补上 `hub.mirror: true` 与 `hub.mirrorIntervalMs: 15000`。
- `README.md`、`docs/CONNECTORS.md`、`docs/HUB.md` 更新 v2 能力与 pushScope 说明。
- `.gitignore` 忽略 `hub/todos/`（运行时数据，不入库）。

### Fixed

- Agent / Hub 新增的无 `client:*` 标签待办永远不被推到下游（见 `changelog/bugs.md`）。
- `fileProxy: hub` 时新增待办后立刻 sync 读不到它（同步前未对账）。

### Tests

- Node: 217 passing（新增 `test/mirror.test.mjs` 11 项、pushScope 相关 7 项、manager 镜像 2 项）。

## [0.3.2] — 2026-12-04 — 运行日志不再被同一批跳过记录灌满

### Fixed

- **`runs.jsonl` 每轮把整份跳过清单重写一遍。** 每 5 分钟一次定时同步，每次把
  34 条「远端已完成，不作为新待办导入」逐条写进日志——同样的 34 条，永远一样。
  444 轮之后文件 1.9 MB，单行最大 4953 字节，真正需要读的那一行被埋掉了。
  现在持久化的报告只保留 `skipped` 前 3 条作为样本，另加 `skippedTotal` 记真实条数；
  **返回给调用方的报告不受影响**（手动同步仍然列出每一条），改动只针对写盘的副本，
  本地日志与 hub 镜像共用同一份压缩结果。
- **日志裁剪阈值从「500 行 × 400 字节」的猜测改成真实字节预算**（2 MiB）。原启发式在
  单行可达 5 KB 时等于永不裁剪，等于没有上限。

### Tests

- Node: 198 passing（新增一例：10 条跳过记录 → 报告里 10 条、日志里 3 条 + `skippedTotal: 10`）。

## [0.3.1] — 2026-12-04 — 配置页真的出现了

0.3.0 把三处装配错误修掉，单测全绿、无头验收也全绿，但真实宿主里仍然没有配置页。原因在
第四处，而且 0.3.0 用的修法本身是错的。

### Fixed

- **`Config` 求值时机错了（0.3.0 引入）。** 当时改成 `export let Config` + `apply()` 内赋值，
  理由写的是「live binding 会更新导入方」——但那正是错的地方。`vendor/cordis/src/registry.ts:326`
  在 `registry.plugin()` 被调用的瞬间就把 `Config: plugin.Config` **快照**进 `fiber.runtime`，
  而 `vendor/loader/src/config/entry.ts:271` 是先 `unwrapExports` 再立刻 `registry.plugin(...)`，
  `apply()` 永远晚于这次快照。ESM live binding 更新的是模块命名空间，宿主缓存的 `runtime.Config`
  不会重读 → 设置命名空间没有 schema → 页面跳过，无提示。
  现在改为 `export const Config`，在**模块加载期**同步求值。
- **锚点改为可从插件内部自证的两处**：`DSH_INSTALL_DIR`（且该目录 manifest 的 `name` 必须是
  `@deepseek-ai/dsh`——环境变量会被子进程继承，可能指向已删除的 checkout）与
  `walkToDsh(process.argv[1])`（向上 12 跳找 manifest 匹配目录）。去掉了原来锚在 profile
  `package.json` 的做法：它在 `link:` 安装下同样不可靠，而且 profile 只是宿主的一个参数，
  不是安装位置。**明确不猜 `resources/app.asar` 之类的路径。**
- **同步面板在休眠态报「HTTP 404」**：宿主里没装 `dsh-global-todo` 时本插件不注册 HTTP 路由，
  面板拉 `/connectors` 收到的 404 被原样显示成失败。现在 404 单独识别为休眠态，提示
  「宿主里没有安装 dsh-global-todo，本插件当前不启用」。

### Docs

- `changelog/bugs.md` 第 6 节重写「根因三」：完整记下这一类错误踩了两遍（先 `await import`、
  后 live binding），两次都是「单测全绿、装机不出现」，并补上唯一能区分「加载期」与
  「apply 期」的验收方法——读临时宿主启动图里本包行的 `config` 段、以及
  `POST /api/settings/describe` 的 `namespaces`。

### Tests

- Node: 197 passing（新增一例：404 必须被读成休眠态而不是 HTTP 失败）。
- `scripts/ssr-check.mjs` → `VERDICT ok (zh/en) slots=global-todo-connector fields=2`。
- `scripts/host-schema-check.mjs --profile ~/.dsh/profiles/web` → `CONFIG_AT_IMPORT ok`、
  `RUNTIME_CONFIG ok`、`FIELDS 9`。
- 临时宿主（`DSH_HOME=/tmp/gtcv`，端口 41000）启动图出现 `"config":{...}` 段，
  `POST /api/settings/describe` 返回 `{"ns":"global-todo-connector","applies":"live",...}`，
  浏览器实机（CDP）在「设置 → 通用」左侧导航看到「全局待办连接器」并展开完整表单。

## [0.3.0] — 2026-12-04 — v1.3: 配置页按官方契约重写

设置页从「本地能渲染、装机不出现」改成「按 DSH 的三条官方契约注册」。前两版的写法在
单测里全绿，但在真实宿主里从未出现过——原因不是渲染，而是装配。

### Fixed

- **客户端 bundle 从未物化**：`package.json` 的 `dsh.client.inject` 写的是 cordis **服务名**
  （`slots`/`locale`/`configForms`），而它要的是**包名**（`system.ts:272` 用 `graphRows.get(packageName)`
  查依赖边，查不到静默跳过）。依赖边全部落空，bundle 不进入启动图，页面上什么都不会有，
  也不会有任何报错。现在声明 `@deepseek-ai/dsh-client-locale`、
  `@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-ui-settings`。
- **`apply` 与设置传输层抢跑**：模块导出的 cordis `inject` 少了 `configForms`，`apply` 可能在
  服务就绪前执行，`ctx.get('configForms')` 拿到 `undefined` 后按「Host-only profile」静默早退。
  现在 `inject: ['slots', 'locale', 'configForms']`，让它等。
- **不再 require Harness 的 Client 包**：删掉 `@deepseek-ai/dsh-client-ui-primitives` 与
  `@deepseek-ai/dsh-client-store` 的 `require`（`references/practices.md` 明令禁止：它们随版本
  变动，且组件抛错会清空整个 slot）。表单控件、开关、密码框、store 全部自绘，只 require `react`。
- **Host 侧 `Config` 不再用模块级顶层 await**：`link:` 安装下 realpath 从插件真实路径爬升、
  不经过 profile 的 `node_modules`，`await import` 必然失败、`Config` 恒为 `undefined`。
  0.3.0 先改成了 live binding（`export let` + `apply` 内赋值）——**这个方向是错的，0.3.1 已推翻**，
  原因见上：宿主在调用 `registry.plugin()` 时就快照了 `Config`。

### Changed

- **座位收敛为三处**（用户规范）：左下角设置页（`settings.section`，默认开）、插件详情页
  （`plugins.row.config`，默认关）、左侧标签栏（`main` + `sidebar.panellist`，默认关）。三个开关
  本身是 `.volatile()` 字段，能从它们控制的页面里改；三座全关时强制保留设置页并显示提示，
  不给自己留「关掉后再也点不回来」的自隐藏陷阱。
- 座位开关改从 `ctx.config.resolveConfigByPackage('dsh-global-todo-connector')` 读取（键是**包名**），
  并订阅变化，改开关即时生效、无需重载页面。

### Docs

- `changelog/bugs.md` 第 6 节重写：把「设置页不出现」拆成装配层的两条（bundle 未物化、
  `apply` 抢跑）与 schema 层的一条（live binding），并记下两套 id（包名 / 条目 id）的区分。

### Tests

- Node: 196 passing（was 188；`test/client.test.mjs` 重写为 15 例，require 桩只放行 `react`，
  渲染器递归展开函数组件后才断言文本）。
- 无头验收：`scripts/ssr-check.mjs`（skill）→ `VERDICT ok (zh/en) slots=global-todo-connector fields=2`；
  `scripts/host-schema-check.mjs` 自身调用了当前 schemastery 已不存在的 `describe()`，改用
  `packages/settings/settings/src/schema.ts` 的 `volatileForm` 同款遍历复核 → 13 个 volatile 字段全部命中。

## [0.2.0] — 2026-12-03 — v1.2: 定时同步真正生效 + 一键同步

修掉三个让「自动化同步」名不副实的缺陷，并补上一直缺的两件事：能写 crontab、能在 GUI 里点一下同步。

### Added

- **`schedule.cron`**：连接器可以直接写 crontab 表达式（5 字段，支持 `*`/`?`、范围、步进、逗号列表、月份名与星期名、`@hourly` 等 shorthand）。与 `everyMinutes` 互斥——cron 已完整描述时刻，同时给两个会让定时器变成两个。实现是 `lib/cron.js`，零依赖，显式拒绝秒字段、`L`/`W`/`#`、`@reboot`，拒绝时带行内字段名。
- **目录监视**：手改连接器 YAML 不再需要重启宿主。`fs.watch` + 300 ms 防抖后整表重建定时器；新文件排上、改动重算、删除清掉、编辑器半写的坏文件跳过并等下次事件。无法监视的文件系统上记一条 warn，明说降级。
- **`dsh_connector_sync` 不传 `name`**：按顺序同步所有已启用的连接器（顺序而非并发——两个连接器可能指向同一个下游）。HTTP 侧对应 `POST /api/global-todo-connector/sync` 的 body 省略 `name`。
- **设置页同步面板**：连接器列表 + 每行「同步」+ 顶部「全部同步」。每行显示方向、下次自动运行时刻、上次结果摘要（`+新建 ~更新 ↑推送 !冲突 −远端消失`）。
- **`dsh_connector_status` 的 `config.schema`**：如实报告设置页能不能出现（见下）。

### Fixed

- **同步只发生一次**：`pull` 在「远端未变」分支里无条件推进本地水位线，把尚未推送的本地编辑一并标记成已同步，导致此后的 `push` 永远算不出「本地有改动」。现在只有本地确实变了才保留旧水位线。（`test/engine.test.mjs` → `a local edit still reaches the downstream after an intervening pull`，先在旧代码上确认它失败再修。）
- **推送写出重复任务**：没有 `mapping.push` 模板时推送体硬编码 `id`，而 `task import -` 只认 `uuid`，于是每次推送都新建一条。现在推送体的键名**从 `mapping.pull` 的路径反推**，语义由 pull 映射唯一决定；同一处修掉 `dueAt → due`、`notes → annotations` 的字段名错配。重复键用「先声明者胜」保护，避免未声明的本地 `description` 覆盖任务正文。
- **连接器默认单向**：`direction` 默认值从写死的 `pull` 改成按执行器能力推断（两个方向都有 → `both`）。配了推送命令就说明想推，默认值不该比数据本身更保守。
- **`round-trip` 凭空多出每 15 分钟的定时器**：序列化时把 `everyMinutes: 0` 当默认值省略，而解析时默认是 15。现在总是写出该字段。
- **每次同步都报 11 条「远端已消失」**：`unlinked` 判定假设「拉取 = 拉全部」，而 TaskWarrior 的 pull 用 `status:pending` 过滤，于是每条被自己推送成 `completed` 的任务下一轮都被当成「远端删了」。现在已完成/已取消的本地待办不参与该判定——一条永远为真、永远无法处理的告警只会训练用户忽略这一栏。
- **设置页不出现**（三处，累计）：DSH 的 exact 路由表只按 path 键控（同 path 第二个 method 会让整批注册中断）→ 改成一个 path 一条路由、handler 内分发 405；路由默认要 cookie 鉴权（脚本永远 401）→ 显式 `auth: 'anonymous'` + handler 内 loopback 三条件校验；`link:` 安装下 `@deepseek-ai/schemastery` 从包真实路径解析不到 → 声明为 `dependencies` + `schema.js` 顶层 await try/catch 降级。

### Docs

- `README.md` 新增「配置页在哪里」：左下角设置 → 通用设置 → 全局待办连接器，以及三条排障路径。
- `changelog/` 目录：`bugs.md`（每条缺陷的现象 → 根因因果链 → 修法 → 钉住它的测试）与 `hacks.md`（每处刻意保留的 hack 的约束 / 为什么别的方案更差 / 拆掉它的条件）。

### Tests

- Node: 188 passing（was 153；+11 cron、+9 client、+15 其余）。

## [Unreleased] — v2: hub proxy layer

Implements [docs/DESIGN-v2.md](docs/DESIGN-v2.md). The hub graduates from a
YAML share to a proxy between the todo store / downstream platforms and the
harness. Everything is opt-in; with no hub configured the plugin behaves
exactly as in 0.1.0.

### Added

- **File-manager** (`GET/PUT /v1/files/todo-store`): the hub can host the
  todo store's JSON reads/writes with optimistic revision CAS. The plugin side
  selects it with `config.fileProxy: hub` — `lib/fileproxy.js` implements the
  same store interface (read/update/all/describe) with conflict retry. Fail
  fast when the hub is missing: a half-proxied setup would corrupt revision
  bookkeeping, so it refuses to start rather than silently falling back.
- **Request proxy** (`POST /v1/request`): REST executors may declare
  `executor.via: hub` so outbound HTTP goes through the hub, which enforces
  SSRF filtering (public addresses only), resolves `${secret:ALIAS}` from its
  own `secrets.json` (the plaintext token never enters the harness process),
  rate-limits per connector, and audits every call into the run log without
  recording header values.
- **Task-watcher** (`PUT/GET/DELETE /v1/watch/{connector}`): a connector with
  `watcher: hub` hands its interval to the hub's background watcher, which
  grabs a lease and POSTs the connector's callback URL when due. Local timers
  are suppressed for such connectors (double-trigger guard: `watcher: hub`
  requires `schedule.everyMinutes: 0`, enforced at parse time).
- Hub schema migrates in place (v1 → v2, new `files`/`watchers` tables), hub
  version 0.2.0; `--todo-store` and `--no-watcher` CLI flags.

### Tests

- Node: 153 passing (was 136; +17 for fileproxy/via/watcher).
- Hub: 63 passing (was 17; +46 for files/request/watcher/migration).

## [0.1.0] — 2026-11-25

First release. The plugin is usable end to end: define a connector in YAML, let
the agent validate and write it, then sync.

### Added

- **Connector platform.** One YAML file per downstream system, stored under
  `<DSH_HOME>/global-todo-connector/connectors/`. A connector declares the
  client identity (name, priority, project, default tags), the executor, and how
  remote fields map onto DSH's todo model.
- **Two executors.** `cmd` runs a shell command and reads its stdout; `rest`
  speaks plain HTTP. Both are template-driven, so tokens come from `${env:...}`
  rather than being committed to the file.
- **Bidirectional sync with per-connector direction** (`pull`, `push`, `both`)
  and an explicit conflict policy (`newer`, `remote`, `local`). Records created
  locally carry a `client:<name>` tag, which is what makes push safe: a todo
  without the tag is never sent anywhere.
- **State tracking** in `state/<connector>.json`: a remote id ↔ local id map
  plus watermarks, so a second sync does not duplicate anything. Losing the file
  degrades to a title-based reconnect, not to duplicated records.
- **Ten agent tools** (`dsh_connector_list`, `get`, `scaffold`, `validate`,
  `write`, `delete`, `sync`, `status`, `runs`, `hub`) so the harness can author
  and operate connectors without hand-editing files.
- **Local HTTP API** under `/api/global-todo-connector` (loopback only) for
  scripts and the experimental hub.
- **Optional hub** (`hub/`, Python + FastAPI + SQLite): a small server that
  lets several Harness instances share one connector set and share sync state
  through revisioned leases. Entirely optional — the plugin works without it.
- **Zero runtime dependencies.** Included YAML subset parser/serializer, JSON
  store with atomic writes and a cross-process lock, and a small HTTP client,
  all written against Node built-ins.
- Worked examples for TaskWarrior, Todoist, Feishu, DingTalk, and a local
  file sink.

### Safety notes baked into the design

- A newly written connector ships with `enabled: false`; nothing starts pushing
  because a file appeared on disk.
- Remote deletions are reported as `unlinked`, never applied as local deletes.
- Todos living in the inbox (unconfirmed captures) are never pushed.
- `dsh_global_todo`'s own gates (`listLimit`, quotas, review) are respected for
  agent-created records; the connector writes records with an agent actor and
  an external capture source rather than pretending to be the human.
