# 修掉的缺陷

按「现象」索引。现象是用户当时看到的东西，不是我认为的问题所在——搜这一节的人通常只记得现象。

---

## 同步全线失败：revision 不匹配，当前 revision 为 257

**现象.** 镜头的 `lastError` 与手动同步都报 `revision 不匹配，当前 revision 为 257`，而
`GET /v1/files/todo-store` 明明也返回 257。把刚读到的 revision 原样 PUT 回去照样 409。

**根因.** `hub/store.py` 的 `commit_file()`：

```python
if expected_revision is not current:
    raise RevisionConflict(current)
```

用 `is not` 比较整数。CPython 缓存 -5..256 的小整数，所以 revision 在 256 以内时两边是同一
对象、比较结果「正确」；Hub 的 todo-store 写到 257 之后，JSON 反序列化出来的 257 与 SQLite
读出来的 257 是两个对象，`is not` 恒为 True，于是 CAS 永远拒绝。

**修法.** 改成 `expected_revision != current`，并补注释说明为什么不能用 `is`。
容器镜像重建（`hub/docker-compose.yml`）后，`PUT` 从 257 → 258 成功。

**钉住它的测试.** `hub/tests/test_hub_v2.py` → `test_commit_file_compares_large_revisions_by_value`。

---

## 同步只发生过一次，之后再也不动

**现象.** 连接器配好、跑通首轮之后，在 DSH 里勾完一条待办，TaskWarrior 那边始终不变。手动触发同步也没用；只有删掉状态文件重新来过才会再动一次。

**根因.** `engine.js` 的 take-a-pull 路径里，「远端这条没变化」的分支无条件把本地水位线推到了 `todo.updatedAt`：

```js
// 修复前
state.links[todo.id] = { ..., localUpdatedAt: todo.updatedAt }
```

水位线的含义是「这个值之后的本地改动还没推出去」。用户勾选待办 → `todo.updatedAt` 变新 → 下一次 pull 走进「远端没变」分支 → 水位线被抬到新的 `updatedAt` → 随后的 `push()` 计算 `changedLocally = todo.updatedAt > link.localUpdatedAt` 得到 `false` → 这条改动永远不会进入推送批次。

**为什么难看出来.** 首轮同步是对的（那时还没有 link），所以第一次跑总是成功。失败只在「本地改了、远端没改」这个组合下出现，而这恰好是最常见的用法。

**修法.** 只有本地确实变了才保留旧水位线，否则才前进：

```js
const nextLocalWatermark = localChanged ? (link.localUpdatedAt ?? 0) : todo.updatedAt
```

语义恢复成：水位线永远指向「最后一次已推送的本地版本」。

**钉住它的测试.** `test/engine.test.mjs` → `a local edit still reaches the downstream after an intervening pull`。这个测试是先在 v1.1 的代码上确认它会失败，再修到通过的——不是写完代码补一个当时能过的断言。

---

## 在 DSH 里完成任务，TaskWarrior 里多出一条重复任务

**现象.** 勾完一条待办再同步，TaskWarrior 里出现两条同样的任务：原来那条还在 `pending`，多出一条新的。

**根因.** 没有 `mapping.push` 模板时，插件按本地字段名硬编码生成推送体：

```js
// 修复前
{ id: remoteId, title, description, dueAt, status, priority, tags }
```

`task import -` 认的是 `uuid`。拿到 `id` 它就当成一条没有 uuid 的新任务，于是**新建**而不是**更新**。实测本地 2 条推完变 3 条。

**修法.** 推送体的键名不再硬编码，而是**从 `mapping.pull` 的路径反推**：

```js
const keyOf = (field) => connector.mapping.pull[field]?.path || field
```

理由：pull 的路径已经准确描述了「这个字段在下游叫什么」，两处各写一遍必然漂移。TaskWarrior 的连接器声明了 `id: uuid`，推送体就自动变成 `uuid`；飞书的 `fields.任务名称` 这类点路径也能正确嵌套。

同时修掉同一处的字段名错配：`dueAt` → `due`、`notes` → `annotations`，都是 TaskWarrior 的真实字段名，此前 deadline 会被静默丢弃。

**副作用与处理.** 反推会带来「两个本地字段解析到同一个下游键」的可能（TaskWarrior 的 `title → description` 与本地 `description`）。用 `claimed` Map 做先声明者胜，避免未声明的本地 `description` 覆盖任务正文。

**钉住它的测试.** `test/engine.test.mjs` → `buildPushPayload renames keys for a TaskWarrior-shaped mapping`（断言 `payload.uuid` 存在、`payload.id === undefined`）、`a declared key always beats an undeclared fallback`、`buildDefaultPushPayload nests dotted paths like Feishu fields`。

---

## 连接器默认是单向的，只有 pull

**现象.** 按文档写的连接器，pull 生效、push 从不执行。

**根因.** `direction` 的默认值写死成 `'pull'`。执行器两个方向都配了也没用——`direction` 才是开关。

**修法.** 先规范化执行器，再看能力推断方向：pull+push 都有 → `both`，只有 pull → `pull`，只有 push → `push`。用户显式写 `direction` 时以用户为准。`scaffoldConnector` 的默认值也一并改成 `both`。

原则：**默认值不该比数据本身更保守**。用户既然配了推送命令，就说明他想推。

**钉住它的测试.** `test/connector.test.mjs` 的默认值断言，加上 6 组 `scaffold → parse → stringify → parse` 的 round-trip 深比较。

---

## 定时器只在启动时排一次，手改 YAML 不生效

**现象.** 把 `schedule.cron` 加进连接器文件，`nextRunAt` 一直是 `null`，只有重启宿主才会跑起来。

**根因.** 排定只发生在 `start()` 里。通过 `dsh_connector_write` 走的写路径会调 `reschedule`，但**直接编辑文件**绕过了插件，宿主不知道。

**为什么这是缺陷而不是限制.** 连接器文件是放在一个 git 可管的目录里的 YAML，明确鼓励用编辑器改。如果手改不生效，「文件优先」这个设计就是假的。

**修法.** 用 `fs.watch` 监视连接器目录，300 ms 防抖后整表重建定时器（`rescheduleAll()`）：
- 新文件 → 排上；
- 改过 → 按新 cron 重算；
- 删掉 → 清掉定时器（`rescheduleAll` 会 prune 掉不在磁盘上的名字）；
- 编辑器保存到一半的坏文件 → warn 并跳过，等下一次事件重试。

防抖 300 ms 是为了吞掉编辑器「写临时文件再 rename」这一对事件。

**降级.** 容器或特殊文件系统上 `fs.watch` 会抛错，此时记一条 warn（`无法监视连接器目录（外部改动需重启宿主才生效）`）——明说降级，不假装正常。

**钉住它的测试.** `test/manager.test.mjs` → `an edited file is picked up without a restart`（轮询而非固定 `sleep`，避免负载下抖动）、`a connector deleted behind our back loses its timer`。

---

## `round-trip` 之后凭空多出「每 15 分钟」的定时器

**现象.** 一个 `everyMinutes: 0`（明确不自动跑）的连接器，经过 scaffold → 序列化 → 再解析之后，变成了每 15 分钟跑一次。

**根因.** 序列化时把 `everyMinutes: 0` 当成「默认值」省略了，而解析时的默认值是 15。

**修法.** `serializeSchedule` **总是**写出 `everyMinutes`（包括 0）。0 是一个有效且重要的值，不是一个可以省略的默认值。

**教训.** 「省略等于默认」只有在默认值等于被省略的值时才成立。这里两者不等，省略就变成了信息丢失。

**钉住它的测试.** `test/examples.test.mjs` 的 round-trip 深比较——它是先在 `examples/notes.yaml` 上炸出来的。

---

## 设置页怎么都不出现

**现象.** 插件装好、宿主重启过，「设置 → 通用」里没有「全局待办连接器」。控制台不报错，`/health`
正常，工具和路由都能用，只有配置界面缺席。

**为什么难查.** 三个阶段各有一套「静默」：bundle 没进启动图 → 浏览器根本不会请求它；`apply`
提前执行 → 服务拿不到就按「Host-only profile」早退；`Config` 解析失败 → 设置命名空间没有 schema，
页面直接跳过。三者都不抛、都不打日志，症状完全一样。

**根因一：客户端 bundle 从未物化（`dsh.client.inject` 写的是服务名，要的是包名）.**

`package.json` 原来写 `"inject": ["slots", "locale", "configForms"]`——这是 cordis 的**服务名**。
客户端装机图按**包名**拉依赖边：

```ts
// packages/client/modules/src/client/system.ts:272
for (const packageName of row.inject) {
  const dependency = this.graphRows.get(packageName)   // undefined → 静默跳过
```

三个名字一个都命中不了，依赖边全部落空。bundle 不进入启动图，页面上什么都不会出现，也不会报
`bundle <url> loaded without registering`（那条只在真的加载了但 id 不对时才有）。
修法：声明包名——`@deepseek-ai/dsh-client-locale`（`locale` 服务）、
`@deepseek-ai/dsh-client-ui-renderer`（`slots` 服务，`SlotRegistry`）、
`@deepseek-ai/dsh-client-ui-settings`（`configForms` 服务）。

这里有个容易踩的对称陷阱：**同一份代码里有两套 inject，语义不同**。模块导出的
`export const inject` 是 cordis 服务名（`ui-settings-shell` 就是 `['slots','locale','configForms']`），
`package.json` 的 `dsh.client.inject` 是包名。写反了不会报错，只会什么都不发生。

**根因二：`apply` 与设置传输层抢跑（模块 inject 少了 `configForms`）.**

`apply` 里第一句是 `const forms = ctx.get('configForms')`，拿不到就 `return`——本意是照顾
Host-only profile（那里确实没有这个服务）。但导出的 `inject` 只写了 `['slots','locale']`，
Cordis 不会为缺失的服务推迟 `apply`，于是正常 Web profile 里也可能先跑到，然后被自己的
早退逻辑吃掉。
修法：`inject` 补上 `configForms`。**把「服务缺失」当正常分支，就必须同时声明依赖**——否则
那个分支会把真实的竞态伪装成预期情况。早退保留，但它现在只在真的没有该服务时发生。

**根因三：`Config` 在错误的时刻求值（两次都错，方向相反）.**

这一条踩了两遍，值得完整记下来，因为它两次都是「单测全绿、装机不出现」。

`link:` 安装时插件是一个符号链接，ESM **先 realpath 再向上找 `node_modules`**：解析起点变成
`/home/<user>/dsh-global-todo-connector/lib/`，一路爬到 `/`，永远不经过 profile 的 `node_modules`。
所以 `await import('@deepseek-ai/schemastery')` 在插件自己的代码里必然失败，`Config` 恒为
`undefined`，settings 服务没有 schema 可投影，页面跳过本插件，无提示。

第一版修法（**错的**）：`export let Config` + `apply()` 首行赋值。理由是「live binding 能更新导入方」。
单测也「证明」了它有效——因为我们直接在测试里 `import` 模块再手动调 `apply()`，看到
`Config` 变成了 defined。但真实链路不是这样：

```ts
// vendor/loader/src/config/entry.ts:271
const plugin = this.loader.unwrapExports(moduleNamespace)
this.ctx.registry.plugin(plugin, ...)        // 立刻调用

// vendor/cordis/src/registry.ts:326
runtime = { name, callback, fibers: ..., Config: plugin.Config }   // 此刻快照
```

`Config` 在 `registry.plugin()` 被调用时**从模块命名空间取值并快照**，`apply()` 晚于这次快照。
ESM live binding 更新的是模块命名空间，宿主手里那个 `runtime.Config` 不会重读。skill 里的 A/B 实测：

```
module-load-time   runtime.Config = defined    -> 2 refs
assigned-in-apply  runtime.Config = UNDEFINED  (no form)
```

第二版修法（**对的**）：`export const Config`，在**模块加载期**同步求值。锚点必须可从插件内部
验证，顺序是 ①`process.env.DSH_INSTALL_DIR`（非空 **且** 该目录 package.json 的 `name` 确实是
`@deepseek-ai/dsh`——这个变量会被子进程继承，可能指向已删除的 checkout）②`walkToDsh(process.argv[1])`
（`dsh` 以 `node --import tsx/esm <cli>/bin.ts` 启动，argv[1] 必然在安装目录内，向上 12 跳内找
manifest 匹配的目录）。**故意不含 `resources/app.asar` 之类的猜测路径**——「猜一个路径试试看」
正是让本插件连报两天 settings unavailable 的错误。

```js
const Config = (() => {
  const builder = loadSchemastery()          // createRequire(join(anchor,'package.json'))
  if (builder === undefined) return undefined
  try { return buildConfigSchema(builder, DEFAULTS) } catch { return undefined }
})()
export { Config }
```

两半都是承重的：锚点选错 → 解析不到 → `undefined`；求值时机错 → 宿主快照到 `undefined`。
另外 `apply()` 里会拿 `ctx.get('profileContext').installAnchor` 与模块期锚点比对，不一致时
**只 warn 不修复**（快照已经发生，改不了）——这条 warn 是下一次排查的入口。

**钉住它的测试.** `test/client.test.mjs`（15 例：require 桩只放行 `react`，其它一律
`unexpected require`——这一条就能挡住重新引入 Harness Client 包；模块 id === 包名；默认只注册
设置页座位；`inject` 含 `configForms`）、`test/index.test.mjs`（`Config` 从入口 re-export、
座位字段在 schema 里）、`test/routes.test.mjs`（17 例：路由去重与 405、loopback 围栏）。

**验收补充（能区分「加载期」与「apply 期」的唯一办法）.** 起一个临时宿主
（`DSH_HOME=/tmp/gtcv`、`dsh plugin add link:<repo>`、`dsh web --port 41000`），然后读
`/?token=...` 返回的启动图：本包那一行出现 `"config":{"storePath":"",...}` 就说明 schema 在
加载期就存在；再 `POST /api/settings/describe` 看 `namespaces` 里有没有
`{"ns":"global-todo-connector","applies":"live",...}`。这两处任何一处缺席，设置页都不会出现，
而 `/health` 和工具列表照常正常。

**钉住它的测试.** `test/engine.test.mjs` → `a local edit still reaches the downstream after an intervening pull`。这个测试是先在 v1.1 的代码上确认它会失败，再修到通过的——不是写完代码补一个当时能过的断言。

---

## 在 TaskWarrior 里勾掉一条任务，DSH 里那条永远是 open

**现象.** 双向连接器明明配好了，在远端完成一条任务，本地那条一直停在 `open`。运行日志每次都报 `unlinked: 11`（正好等于已完成的任务数）。

**根因（两个层次，第一次只修对了表面）.**

第一层，也是最容易被误判成「无害噪音」的那层：连接器的 pull 命令是 `task status:pending export`。它看起来是合理的优化——把 28 条已完成的任务挡在待办清单外面。但「拉取集合」同时被当成了「远端还存不存在」的判据：一条被完成的任务从集合里消失，`unlinked` 就报它「远端已删除」。**这时候报的是真问题，只是理由说错了**：它没被删，它是被完成了，而完成这件事传不回来。

第一次修复走错了方向：让 `unlinked` 跳过已完成/已取消的本地待办。噪音消失了，真 bug 被盖住了——那 10 条本地 `open`、远端 `completed` 的记录依然永远同步不过来。**这条写在这里，因为「让告警闭嘴」和「修掉告警说的事」在日志里长得一模一样。**

第二层，真正的根因：**pull 的集合语义必须覆盖「状态变化」，而不只是「还活着的」**。完成一条任务是一个状态变化，如果导出范围把它过滤掉了，这个变化在协议上就不存在。

第三层，是修完第二层才暴露出来的：把导出范围放开到全量，`created` 立刻变成 34 —— 那是下游的整个历史档案，被当成新待办灌进清单。所以两件事必须一起做：**放开拉取范围** + **不把从未见过的已完成记录导入成本地待办**。

**修法.**

1. 连接器的 pull 改为 `task export`（全量，含已完成）。
2. `engine.js` 的创建路径加一条规则：远端记录本地从没见过、且状态是 `done`/`cancelled`/`archived` → 记进 `report.skipped`，不创建。**已存在的本地待办不受影响**——它们按 `remoteId` 匹配，走的是更新路径，所以完成状态照常传回来。
3. `unlinked` 恢复严格判定（不再跳过已完成）：现在它的语义重新变得可靠——报出来的就是「真的对不上」。

**验证（真实环境，非测试桩）.**
```
$ task abfd0fd8 done                    # 在 TaskWarrior 里勾掉
$ curl -X POST .../sync -d '{"name":"taskwarrior"}'
updated 1  unlinked 0                   # updated: fields ['title','status']
$ # 本地 t-ea96ff4f: status = done
```

**钉住它的测试.**
- `test/engine.test.mjs` → `a remote completion reaches a local todo that is still open`（端到端：远端 `completed` → 本地 `done`）
- `test/engine.test.mjs` → `a finished remote record is not imported as a fresh todo`（全量导出不灌历史）

**教训.** 一个「每次都出现、每次都无法处理」的告警有两种可能：告警本身多余，或者告警说的是真事但我们没有能力修。**先证明是哪一种，再决定要不要让它闭嘴。** 这次第一反应选了前者，代价是多跑了一轮。

---

## 运行日志被同一批跳过记录灌满

**现象.** `~/.dsh/global-todo-connector/runs.jsonl` 涨到 1.9 MB、444 行。打开一看，每一条都是同
一张清单：34 条「远端已完成（done），不作为新待办导入」，一字不差地重复了 444 遍。

**根因.** `report.skipped` 是**逐条**记录的，粒度是「一条远端记录一项」。功能上没错——跳过 34
条历史任务时，用户确实该能问「跳过了哪些」。但这份明细被原样写进了运行日志，而定时同步每 5
分钟跑一次：34 条 × 288 次/天 = 每天 9792 行重复内容。到第 444 轮，单行最大 4953 字节，真正
需要读的那一行（「这次推上去 1 条」）被埋在同一天重复 288 次的清单里。

**为什么不能靠「不写日志」解决.** 跳过明细是唯一能解释「为什么远端有 34 条、本地只进来 0 条」
的证据。删掉它，用户遇到「同步好像没反应」时就没有任何可查的东西。

**修法.** 区分「返回给调用方的报告」与「落盘的副本」：

- `compactReport(report)` 只在写盘路径上生效，`skipped` 保留前 3 条作为样本，另加
  `skippedTotal` 记真实条数。**条数回答「是不是出问题了」，清单不回答。**
- 手动同步（工具 / HTTP）拿到的仍是完整报告，逐条可查。
- 本地日志与 hub 镜像共用同一份压缩结果——否则只是把问题搬到 hub 的 SQLite 里。
- 顺带把裁剪阈值从「500 行 × 400 字节」这个猜测换成真实字节预算 2 MiB。原启发式假设单行
  400 字节，实际单行可以到 5 KB，于是裁剪条件几乎永不成立，等于没有上限。

**钉住它的测试.** `test/manager.test.mjs` → `the run log keeps a sample of skipped records, not the whole roster`
（10 条跳过 → 报告里 10 条、日志里 3 条 + `skippedTotal: 10`）。

**教训.** 日志里最危险的不是「写得太多」，而是**等量重复**：它让文件以一种看起来正常的速率
膨胀，同时把每一条都变得不值一读。判断标准不是「这条信息有没有用」，而是「第 288 次出现时它
还有没有用」——有的话留下计数，没有的话第一次出现就够。

---

## Agent / Hub 新增的待办永远推不到下游

**现象.** 用 `global_todo_add` 新增一条待办（没有 `client:taskwarrior` 标签），再 `dsh_connector_sync taskwarrior`，报告「推出 0」，TaskWarrior 里没有它。只有从 TaskWarrior pull 进来、带着 `client:taskwarrior` 标签的待办能推出去。

**根因.** `lib/engine.js` 的 `push()` 候选过滤是 `todo.tags.includes(connector.tag)`，其中 `connector.tag = client:<name>`。这个标签只在 pull 新建本地待办时打上，含义是「这条是从哪个下游拉进来的」；把它同时当 push 的门槛，等于要求待办必须先去过下游才能被推去下游——Agent 新增的、或从 Hub 中央库同步来的无标签待办永远不满足。文档 `docs/CONNECTORS.md §4.2` 的 owner 规则被直接沿用到了 push 候选上。

**修法.** 连接器新增 `pushScope: owned | shared | all`，默认 `shared`：

- `owned`：只推带本连接器 `client:<name>` 标签的待办（旧行为）；
- `shared`：带本连接器标签的，或**不带任何 `client:*` 标签**的待办都推（别的连接器的待办不动）；
- `all`：全部待办。

`inbox` 标签在任何 scope 下都不推。`connector.js` 归一化默认值并拒绝非法值；`engine.js` 新增 `inPushScope(todo, connector)`。

**钉住它的测试.**
- `test/engine.test.mjs` → `pushScope defaults to shared: sends own-tagged and untagged todos, skips other connectors and inbox`
- `test/engine.test.mjs` → `pushScope=owned only pushes todos carrying the connector tag`
- `test/engine.test.mjs` → `pushScope=all pushes every local todo, including other connectors`
- `test/engine.test.mjs` → `inbox-tagged todos are skipped in every pushScope`
- `test/connector.test.mjs` → 归一化默认/拒绝未知值/序列化三测

**实测.** 2026-12-22：`global_todo_add` 新增无标签待办 → `dsh_connector_sync taskwarrior` 报告推出 1 → `task export` 出现该任务。

**教训.** 同一个字段在「pull 导入」语境里是**来源标记**，搬到「push 候选」语境就成了反向门槛。语义要按语境分开命名（来源 vs 推送范围），不要让一个 `connector.tag` 在两处复用。
