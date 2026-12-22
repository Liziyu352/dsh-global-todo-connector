# 刻意保留的 hack 与折中

每条都写清三件事：**约束**、**为什么别的方案更差**、**拆掉它的条件**。写不出第三条的就不是 hack，是设计——不该出现在这个文件里。

---

## 1. 直接读写 `todos.json`，不调用 `dsh-global-todo` 的 HTTP API

**约束.** `dsh-global-todo` 没有对外 `ctx.provide` 任何 Cordis service（源码里 grep 不到 `provide`），所以插件之间没有正式的调用通道。它确实有一整套 `/api/global-todo/*` 路由，但那些路由挂在 DSH 的 connection fence 后面：

```
$ curl http://127.0.0.1:3080/api/global-todo/health
unauthorized
```

**为什么别的方案更差.**
- 调它的 HTTP API → 需要一个能过 fence 的凭据，而 fence 的凭据是用户 cookie，插件不该持有。
- 动态 import 它的 `lib/service.js` → 会在宿主里造出**第二个** `createService` 实例，两个实例各自持锁、各自缓存，等于把单写者模型拆成两个写者。
- 假装它是一个 service → 只能等上游改。

**当前做法.** 自己实现一份 `store.js`：同一个 JSON 文件、同样的原子写（temp + fsync + rename）、同样的跨进程文件锁、同样宽容的修复逻辑（坏记录丢弃而不是拒绝整个文件）。**只写字段，不改结构**——未知字段原样保留，避免上游升级后丢数据。

**已知代价.** 上游改 schema（现在 `SCHEMA_VERSION = 2`）时我们得跟上。缓解：读到的 `version` 高于 2 直接报 `store-corrupt` 而不是猜。

**拆掉条件.** 上游 provide 一个正式的 service，或提供一条不经过 browser-cookie fence 的本地脚本通道（比如 unix socket）。

---

## 2. 自己写 YAML 解析器（`lib/yaml.js`，约 700 行）

**约束.** 插件的运行时依赖必须尽量少。`yaml` / `js-yaml` 在 profile 的 `node_modules` 里可能存在，但那是宿主的偶然状态，不是本插件可以假设的；而 `link:` 安装下从包的真实路径根本解析不到它们。

**为什么别的方案更差.**
- 加 `yaml` 当依赖 → 多一个运行时依赖，且要处理「宿主的版本 vs 我们的版本」两套语义。
- 加 `js-yaml` 当依赖 → 同上。
- 只支持 JSON 格式的连接器 → 那 YAML 的核心价值（注释、多行文本、人类可读）就没了，用户不会写。

**当前做法.** 支持 YAML 的**子集**，够写连接器就停：缩进映射/序列、`- key: value` 紧凑项、单双引号、`|`/`>` 块标量（三种 chomp）、单行 flow `[]`/`{}`、布尔/null/数字、注释。

**显式拒绝**而不是静默出错：多文档、锚点 `&`、别名 `*`、标签 `!`、Tab 缩进、重复键。拒绝时带行号。

**已知代价.** 不支持锚点意味着大连接器不能复用片段。这是有意的取舍：锚点会让「这个值到底从哪来」变难读，而连接器文件的首要读者是人。

**拆掉条件.** 上游 DSH 把 YAML 解析作为平台能力提供（从一个稳定的 bare specifier 暴露），或者插件愿意接受一个运行时依赖。

---

## 3. 路由用 `auth: 'anonymous'` + 自己做 loopback 校验

**约束.** DSH 的 `WebRoute` 默认 `auth: 'required'`，无凭据请求得到纯文本 `unauthorized`。而连接器的执行器是**用户自己的脚本/命令**——它没有 cookie，也不该有。

**为什么别的方案更差.**
- 保持 `required` → 外部脚本永远 401，连接器平台失去意义。
- 发一个共享 token 给脚本 → 又一个要保管的凭据，而且它会被写进 shell 历史。

**当前做法.** 每条路由 `auth: 'anonymous'`，handler 内部三重校验：peer 地址是 loopback、`Host` 头解析出本机（防 DNS rebinding）、`sec-fetch-site !== 'cross-site'`（防浏览器发起的跨站请求）。

**已知代价.** 同机的任何进程都能改连接器。这是**本来就应该**如此——同机进程能直接改 `~/.dsh/global-todo-connector/connectors/*.yaml`，路由只是同一权限面的另一个入口。防止的是「网上的网页能改」，不是「本机进程能改」。

**拆掉条件.** DSH 提供一种「无 cookie 但可鉴权」的本地通道（比如 unix socket 路由），或一个插件可以申请的 scoped token。

---

## 4. `Symbol.for('cosmokit.volatile.write')` 硬编码，不 import cosmokit

**约束.** 设置页改完配置要**立即生效**，这要求 `apply` 拿到的是 volatile 引用、读取时 `.get()` 解包。判断「这是不是一个 volatile 引用」需要一个信号。

**为什么别的方案更差.**
- `import { isVolatile } from 'cosmokit'` → 插件不许依赖宿主内部的包，版本一漂就断。
- 鸭子类型（有 `.get` 就当 volatile） → `Date` 也有 `getTime`，普通对象可能恰好有 `get`，会误判。
- 不解包，每次都深拷贝 → 设置页改值需要重启宿主才生效，与「立即生效」矛盾。

**当前做法.** `Symbol.for()` 是**全局注册表**，跨 realm 同一个符号——这正是这个协议的公开契约。硬编码字符串 `'cosmokit.volatile.write'`，零依赖地判断。

**这是真的 hack.** 它依赖一个未文档化的内部协议。上游改符号名就会静默失效（退化成「配置改了要重启」）。

**钉住.** `test/index.test.mjs` 用真实的 volatile 引用（构造一个带该 symbol 的对象）验证解包路径。

**拆掉条件.** DSH 把 volatile 判断作为公开 API 暴露（哪怕只是一个 `isVolatile(value): boolean`）。

---

## 5. `callbackUrlOf()` 猜测宿主端口（`process.env.DSH_PORT ?? '3080'`）

**约束.** hub 的 task-watcher 需要一个 URL 来回调触发同步。但 `manager.js` 拿不到 `webServer.getOrigin()`——那是 ctx 上的服务，而 manager 是纯 Node 对象，故意不持有 ctx（否则就没法脱离宿主单测）。

**为什么别的方案更差.**
- 把 ctx 塞进 manager → 整个 `lib/` 无法脱离宿主测试，170+ 个测试全部要搭 cordis 桩。
- 从 `~/.dsh/profiles/*/cordis.patch.yml` 读端口 → 那是配置，不是运行时真相，`--port` 可以覆盖它。

**当前做法.** 读 `DSH_PORT`，否则假设 3080（DSH 的默认端口）。

**已知代价.** 用非默认端口启动且没设 `DSH_PORT` 时回调 URL 是错的。**不会静默失败**：hub 派发失败会在运行日志里留下带真实 URL 的错误，用户能看到。

**拆掉条件.** 把 `getOrigin` 的结果在 `apply` 里注入 manager（`createManager({config, logger, origin})`），这是**一个明确的重构任务**，不是待发现的问题。

---

## 6. `store.js` 里 `busy` 是模块级变量

**约束.** 单进程内要禁止 `store.update()` 嵌套调用（mutator 内部再调 `update` 会死锁：外层持锁等内层，内层等外层放锁）。

**为什么别的方案更差.** 用 `AsyncLocalStorage` 精确追踪调用栈是对的，但为了一个「不许这么写」的断言引入 ALS，代价与收益不成比例。

**当前做法.** 模块级 `let busy = false`，入口同步判、`finally` 清。

**已知代价.** 一个进程里多个 store 实例（理论上可以有）会互相误判。当前只有一个 store 实例，所以不成立。

**拆掉条件.** 出现第二个 store 实例。

---

## 7. `skill`/工具描述里不写实现细节

不算 hack，但容易被误认为「文档不全」，记一笔：`dsh_connector_*` 的工具描述一律**描述行为**（「会拒绝不能解析的文件」），不描述实现（「用 parseConnector 校验后写临时文件再 rename」）。理由是工具描述会进模型的上下文，实现细节既占 token 又会在重构后变成谎言。实现在 `docs/` 和注释里。

---

## 8. 执行器环境变量过滤（`SCRUBBED`）

**约束.** 连接器的 `run` 是**用户可写的任意命令**。如果原样继承宿主环境，等于「配置一个 todo 同步」变成了「把 DSH 的 API key 交给任意脚本」。

**当前做法.** `scrubEnv` 按模式剔除 `DEEPSEEK_*`、`DSH_*TOKEN`、`DSH_*KEY`、`OPENAI_*`、`ANTHROPIC_*`、`AWS_*`。

**这是黑名单，因此不完美.** 新厂商的变量名不在表里就会漏。但它把「默认泄露」变成了「默认不泄露」，方向是对的。

**拆掉条件.** 改成正向白名单（`PATH`/`HOME`/`LANG` + 用户在 YAML 里显式声明的 `env`），代价是用户可能遇到「我的命令找不到某个变量」——那时再列出需要的即可。**这是更好但更烦的设计**，等有用户抱怨黑名单漏了再说。

---

## 9. 镜像合并里匿名 trash 墓碑按 canonical JSON 去重

**约束.** 上游 `todos.json` 的 `trash` 里，老条目可能没有 `id`（只有 `at` 的匿名移除记录）。按 `id` 并集会直接丢掉它们——删除记录就没了；但也不能给匿名墓碑造一个随机/临时 id，那样每次合并都会多出一条，永远不收敛。

**当前做法.** 有 `id` 的按 id 取并集；没有 `id` 的用 `canonicalJSON(entry)` 当去重键，并列时取 `at` 大者（平局 hub 胜）。匿名墓碑只参与 trash 并集，不参与「墓碑 `at >= todo.updatedAt` 触发删除」（没有 id 可关联），所以不会误删任何 todo。

**已知代价.** 上游若修改匿名条目的内容（不太可能），会产生第二条；无 id 墓碑无法触发删除，只能等上游补上 id。

**拆掉条件.** 上游保证每条 trash 记录都有稳定的 `id`。

---

## 10. `manager.sync()` 的镜像预同步失败只 warn 不中断

**约束.** `fileProxy: hub` 时引擎读 Hub 中央库，而上游插件写本地 `todos.json`；sync 前必须先对账，否则刚新增的待办本次 sync 看不到。但 `mirror.reconcile()` 走网络（GET/PUT Hub）并可能抛 409 / store-corrupt。

**为什么别的方案更差.** 让镜像失败直接 abort 整个 sync：镜像坏了就连下游同步也不做，用户会觉得「整个插件坏了」，而且镜像自己的失败已经记在 `status.mirror.lastError` 里，没必要再牺牲连接器运行。

**当前做法.** `try { await mirror.reconcile() } catch (error) { logger?.warn?.('todo-store 镜像预同步失败：...') }`，然后照常执行 `engine.sync`。

**已知代价.** 镜像持续失败时本地新增不会出现在引擎读到的 Hub 文档里，本次 push 会静默少推；不过这种状态本来就会在 `status.mirror.lastError` 里可见。

**拆掉条件.** 放弃 `fileProxy: hub` 模式，或让引擎直接读本地 store。
