# 经审查确认站得住的做法

有些做法看起来像取巧，其实是当前约束下唯一有依据的选择。这份文件记录它们、依据与验证方式，避免以后被当成 hack 误删。与 [`hacks.md`](hacks.md)（承认不漂亮、等着拆的折中）对照着看。

---

## `pushScope` 默认 `shared`：无 `client:*` 标签的待办视为共享候选

**看起来像取巧的地方.** 把「没有任何下游标签」的待办推给每个连接器，看起来是猜的——用户并没有说这条待办属于哪个下游。

**依据.** `dsh-global-todo` 的待办模型里，`client:<name>` 是**从哪里拉进来**的归属标记，不是「只许哪个下游认领」的互斥锁。旧代码把它同时当成 push 门槛，导致 Agent 用 `global_todo_add` 新增的待办（没有标签）永远推不出去。真实需求（用户原话）：Agent 添加 / 从 Hub 同步到的待办要能到通过 Connector YAML 连接的下游（如 TaskWarrior）。把「无标签」解释为「不归属于某个特定下游，因此属共享候选」是唯一能同时满足「不打扰别的连接器的待办」和「让新待办进下游」的规则；需要严格归属时用 `pushScope: owned`，要无差别全推用 `all`。

**已知代价.** 一台机器同时启用多个连接器、又希望某条无标签待办只去其中一个时，`shared` 会把它推给每个下游；此时必须显式给待办打 `client:<name>` 标签或改用 `owned`。

**验证.** `test/engine.test.mjs` 的四个 `pushScope` 测试（默认 shared、owned、all、inbox 永远排除）、`test/connector.test.mjs` 的归一化/拒绝/序列化三测；以及 2026-12-22 的真实端到端：`global_todo_add` 新增无标签待办 → `dsh_connector_sync taskwarrior` 推出 1 → TaskWarrior 出现该任务。

---

## 镜像合并规则：`updatedAt` 大者胜、平局 Hub 胜；墓碑 `at >= todo.updatedAt` 才删

**看起来像取巧的地方.** 平局时偏向 Hub 没有任何协议层依据。

**依据.** `dsh-global-todo` 上游自带的 `replica.js`（基于同步目录的多机合并）用的就是 `updatedAt` 大者胜、墓碑 `at >= updatedAt` 删 todo 的规则；镜像沿用它，避免和上游自己的同步目录机制打架。平局时指定一方胜出（Hub）是必须的——不指定的话两台机器同样的版本可能各写各的，永不收敛。Hub 胜符合「中央库」的定位。

**验证.** `test/mirror.test.mjs`（11 项，覆盖 merge、tombstone、CAS 冲突重试、匿名墓碑去重、start/stop 生命周期、in-flight 合并等）。

---

## `manager.sync()` 前后各做一次镜像对账，且镜像失败不阻断连接器同步

**看起来像取巧的地方.** 一次同步里跑两次镜像，还把错误吞成 warn。

**依据.** `fileProxy: hub` 时引擎读的是 Hub 中央库，而上游插件写的是本地 `todos.json`。不做**同步前**对账，用户刚用 `global_todo_add` 加的待办在本次 `sync` 里对引擎不可见，要等下一个 15 秒的镜像 tick 才出现。**同步后**对账则把连接器 pull 进来、或 push 改写的待办立刻写回本地，上游插件才看得到。镜像失败不阻断的依据是：镜像不是连接器运行的依赖，连接器自己的 pull/push 应当跑完并留下运行记录；镜像失败会出现在 `status.mirror.lastError` 里，不会被静默吞掉。

**验证.** `test/manager.test.mjs`（mirror 开关与间隔校验、独立 store 与 hub 代理 store 分离等）；E2E 实测：`global_todo_add` 后立刻 `sync` 即推出 1（无需等镜像 tick），Hub 直接写入后 15 秒内本地 `todos.json` 出现该条。

---

## CAS revision 由 Hub 的 SQLite 发号，不用文件 mtime

**看起来像取巧的地方.** 每次读写都多一次网络往返拿 revision，本地文件明明有 mtime。

**依据.** 文件 mtime 在 NFS/SMB 上不可靠，且多台机器的时钟偏差会让「谁更新」判断失真；由中央库的 `files` 表发号（每次写入递增）是唯一不需要信任客户端时钟的所有权机制。镜像拿到冲突（409）就重读、重合并、重试，最多 5 次（退避 50/150/300/600 ms）。

**验证.** `test/mirror.test.mjs` 的 CAS 冲突重试测试；端到端 Hub PUT revision 6→7 后镜像成功追上（cycles 计数与 `lastHubRevision` 在 status 中可见）。

---

## 连接器标签比较大小写不敏感（仅 `client:` 前缀判断）

**看起来像取巧的地方.** 上游的标签本身区分大小写，这里却按小写比较。

**依据.** 标签是用户/Agent 手写的，`Client:taskwarrior` 与 `client:taskwarrior` 在语义上没有区别；按小写比较可以避免同一下游被当成「别的连接器的待办」而漏推。只影响 `pushScope` 的归属判断，不改写待办里的标签原值。

**验证.** `test/engine.test.mjs` 的 `pushScope` 测试覆盖了共享/归属分支；大小写差异目前没有单独断言（已知未覆盖）。

---

## `hub/todos/` 不进版本库

**看起来像取巧的地方.** Docker Compose 默认挂 `./todos` 作为宿主目录，仓库里却忽略它。

**依据.** 该目录存放的是用户的真实待办（运行时数据），与仓库源码/配置分离；不忽略就会在首次启用 file-manager 后把个人待办推上 GitHub。目录在 Compose 启动时由 Docker 创建。

**验证.** `git status` 在加入 `.gitignore` 后不再把 `hub/todos/` 列为未跟踪。
