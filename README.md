# dsh-skill-pool · 技能池（Skill / MCP）

Skills pile up, and nobody knows which one loads where. **Skill Pool** keeps them in one
place: import from files, ZIP, GitHub or GitLab, auto-group them by repository, and pick the
exact Agent modes and workspaces each skill loads in — from the Settings panel, applied instantly.

在 **设置 → 技能池**（无侧边栏入口）里维护**一个全局技能池**。技能池就是你的资源库：
导入的技能与 MCP 连接**立即成为池成员**，不需要再"搬到池里"。每条成员单独设置
「Agent 模式」与「工作区」条件，命中条件的会话才能看到它。

## 界面

| 技能按仓库分组、默认折叠 | 组头直接设整组条件 |
|---|---|
| ![groups folded](https://raw.githubusercontent.com/rj-yejianping/dsh-skill-pool/main/docs/screenshots/v0.3.7-groups-folded.png) | ![group editor](https://raw.githubusercontent.com/rj-yejianping/dsh-skill-pool/main/docs/screenshots/v0.3.7-group-editor.png) |

| 来源按仓库折叠，组头带检查/更新 | 设置页的整组开关 |
|---|---|
| ![sources folded](https://raw.githubusercontent.com/rj-yejianping/dsh-skill-pool/main/docs/screenshots/v0.3.7-sources-folded.png) | ![group switches](https://raw.githubusercontent.com/rj-yejianping/dsh-skill-pool/main/docs/screenshots/v0.3.7-settings-group-switches.png) |

## 三个 Tab

| Tab | 作用 |
|---|---|
| **资源** | 池成员清单（技能 / MCP）。技能**按仓库分组、默认折叠**（点组名或 ▸ 展开），组头一次设整组的模式/工作区，成员默认继承、可单独覆盖；每行还能改启用状态、删除。MCP 成员是**一行式**的：状态点 + 名称 + 工具数 + 作用域 chip + 注入方式 chip + 启用开关 + `⋯` 菜单（编辑 / 重新发现工具 / 连接 / 删除），点名称才展开详情（作用域、注入、用途描述、逐接口），同一时间只展开一台。顶部可按当前预览条件查看"此处可用 N 项"；底部只读列出系统自带技能 |
| **来源** | 导入来源（Git / ZIP / 文件），**按仓库分组、默认折叠**，组内按每次导入列出。组头直接带「检查 / 更新」对该仓库**全部导入**依次执行，并显示汇总状态；展开后每次导入仍可单独检查更新、更新、删除。ZIP/文件来源只读展示 |
| **设置** | 总开关、MCP 门控、**自动更新来源**（只检查 / 自动拉取、每天固定时间或每 N 小时、上次结果、立即运行）、**下载代理**（HTTP(S) / socks5 地址 + 多行「走代理的域名」列表与连通性测试）、状态文件路径、版本 |

导入入口是页面右上角的**导入资源**：文件、ZIP、GitHub/GitLab、MCP JSON。
**导入只负责导入**：新资源默认对所有模式/工作区生效，导入对话框不问条件；条件在资源行上单独设置，两件事分开。

## 条件语义

条件是**两个并列维度、同时生效（AND）**：

- `模式` 留空 = 所有 Agent 模式；否则需命中其中之一（如 `standard`、`cordis`）。
- `工作区` 留空 = 所有工作区；否则会话工作目录需等于其中之一，或位于其子目录下。
- 两者都留空 = 处处可用（导入默认值）；`启用` 关掉 = 等价于不生效。
- 只填模式 / 只填工作区 / 两个都填，就是"仅模式""仅工作区""两者都要"三种用法。

**整组开关**：组头（资源 tab）的组条件里有一个开关。关掉一个仓库组等于把它所有成员关掉，
但**不改成员自己的开关**——重新打开就恢复原样。

**按仓库分组时**，条件有一层继承：

- 组（`repo:<project>`）上设一份模式/工作区，成员默认 `inherit` 这一份；
- 单个成员可以切到 `self` 单独设置，此时它完全不看组；
- 组不存在（本地 ZIP/文件导入、来源被删）时，成员用自己那份；
- `inherit` 与"显式全部"是两回事：前者跟着组走，后者写死"所有模式/工作区"。

## 删除与排除

- **删除一个技能** = 删磁盘文件 + 移出池 + 在它所属来源的 `excluded[]` 里记一笔。
  之后这个来源**再更新也不会把它装回来**（更新时跳过 `excluded`）。
- **把一个来源的技能删光** = 这个来源记录连同它的「检查更新/更新/删除」入口一起消失，
  仓库组也会在它是该仓库最后一个来源时删掉。想重新用就先重新导入。
- 来源 tab 里，有排除记录的 Git 来源显示「已排除 N 个」和**恢复已排除**按钮：
  清空 `excluded` 并强制重装当前提交（`force`），被删的技能回到池里并重新继承组配置。
- 上游自己删掉了某个技能时，更新会正常清理，不算排除。

**模式列表只列真实预设**（来自 `agentPresets`，如 `standard` / `cordis` / `minimal` / `ptc`）。
宿主在"会话没有任何预设"时会内部兜底一个 `default`，那是实现细节，不提供给用户选择，
免得被当成"全部模式"。

**存储只有一份。** 所有模式、所有工作区读的是同一个库目录；条件只决定**可见性**，
不复制、不隔离文件。

生效方式（`agent/created` 时应用；配置变更后重放到所有活动会话）：

1. **技能严格隐藏（registry 级）**：每个 Agent 注册一个**只列本会话可用技能**的技能来源。
   未通过条件的技能在该 Agent 的技能注册表里**根本不存在**——既不出现在目录里，也无法被加载。
   不再摘改原生 `skill` 工具。
2. **MCP 隐藏**：池外 Server 的 `mcp__<server>__*` 工具被 `restrict` 掉。
3. **提示段**：注入「技能池已激活」，说明模式、工作区与可用资源，并要求不要调用未列出的。

## 自动更新来源（0.7.0）

「设置 → 技能池 → 自动更新来源」让 Git 来源按计划自己保持最新，不需要打开面板：

- **模式**：`关闭` / `只检查` / `自动拉取`。只检查只把远端提交记为 `lastCheck`，来源行会显示
  「有更新」；自动拉取会把有新提交的来源按**同仓库一次克隆**的批量链路重新装进池，并重新应用到活动会话。
- **频率**：`每天`（在指定本地时间运行，默认 `03:00`）或 `每 N 小时`（1–168 小时，默认 6）。
  「每 N 小时」以上次运行时间为锚点；Host 停机错过的时间槽不会补跑成一串任务，只在未来第一个槽运行。
- **上次运行**：显示时间、结果（已完成 / 部分失败 / 失败）以及检查/更新/失败数量，写在
  `settings.autoUpdateLastRun`；**下次运行**由 Host 计算后随面板状态返回。
- **立即运行**：按当前模式手动跑一次，和定时运行共用同一条代码路径（单飞：运行中再次触发会并入当前这次）。
- 默认**关闭**，需要在设置里显式开启；插件级 `enabled=false` 或池总开关关闭时不会运行。
- 时间点是 Host 本机的本地时间；只对 `kind: "git"` 来源生效，ZIP/文件来源没有远端可拉取。
- 已知边界：它不是文件系统 watcher，也不是实时同步；一次运行失败只记在该次结果里，不会禁用计划。

## 按域名下载代理（0.7.5）

「设置 → 技能池 → 下载代理」为 skill-pool 自己的 GitHub / GitLab 下载提供按域名启用的代理：

- **代理地址**：支持 `http://`、`https://`（即常见的 `HTTP_PROXY` / `HTTPS_PROXY` 地址，可直接粘贴
  `HTTP_PROXY=http://...` 形式）以及 `socks5://` / `socks5h://`（`socks://` 视为 `socks5://`）地址，
  也可带 `user:pass@`。留空表示直连。
- **走代理的域名**：多行文本框，每行一条，只填主机名或 `*.domain`（不要写协议、端口或路径）。
  精确条目只匹配自身（`github.com` 不匹配 `api.github.com`）；`*.domain` 匹配任意深度子域
  （含 `api.github.com`、`a.b.github.com`），但不匹配 `domain` 本身。大小写不敏感，匹配忽略目标端口；
  保存时空行与重复项会被去掉。
- **默认直连**：只有域名列表命中的下载才走代理；代理地址或域名列表任一为空时全部直连，允许保存。
  每个请求按起始主机判断一次，后续重定向 / CDN 跳转沿用同一选择（命中则整条链继续走代理，否则直连）。
- **作用范围**：**只在 skill-pool 自身生效**——只传给技能池发起的 git 子进程与 HTTP API / 归档下载，
  不会修改进程、系统或其它插件的代理环境。未命中或直连时显式清掉继承的代理环境变量。
- **连通性测试**：面板固定一个「测试连接」按钮，用当前填写（尚未保存）的代理地址请求
  `https://api.github.com/zen`，**不看域名列表**；显示成功状态码与耗时，或给出连接 / 认证 / HTTP 失败原因。
- **保存即生效**：无需重启；值持久化在 `state.json` 的 `settings.proxyUrl` 与 `settings.proxyDomains`
  （换行分隔的规范化域名）。旧的单条 `settings.proxy`、插件配置 `proxy` / `mirrorPrefix` 与镜像改写逻辑
  已在 0.7.5 移除，不读取、不迁移。
- HTTP/HTTPS 代理走 CONNECT 隧道（支持 Basic 代理认证），SOCKS5 支持无认证与用户名/密码、域名远端解析；
  目标是 HTTPS 时照常校验证书。实现零依赖（`src/proxy.js`）。

## 资源库：独立目录

```
$DSH_HOME/resource-pool/library/skills/<name>/SKILL.md
```

**不与 `$DSH_HOME/skills/` 混放**。技能池拥有自己的目录，也拥有自己的供给方式
（插件注册的技能来源），因此：

- 系统自带技能照常可用，不属于技能池管理；面板里以「系统技能」只读展示。
- 技能池技能的导入/更新/删除完全由本插件负责，不会被其它工具误改。
- 技能正文支持 `disable-model-invocation` / `user-invocable` / `whenToUse` / `metadata`，
  安装时**原样保留**未被使用的 frontmatter 键。
- `description` 写成 YAML 块标量（`>` / `|`）或续行也能正确解析；安装时会被规范化成单行描述，
  其余键不变。

导入方式：

- **文件**：选 `.md`（可多选/目录），或粘贴带 frontmatter 的 Markdown。
- **ZIP**：内置解析（store/deflate），无需系统 `unzip`；支持「一个目录一个技能」与「整包一个技能」。
- **Git**：任意 GitHub / GitLab 地址，**自建（内网）实例同样支持**——主机与 API 路径从 URL 推导，不写死域名。
  - 可直接粘贴浏览器地址：`https://yfgit.example.com/group/repo/-/tree/main/skills`
    会自动识别仓库、**分支 `main`** 与**子目录 `skills`**（GitLab 的 `/-/tree/`、`/-/blob/` 形态）。
  - 也接受 `https://host/group/repo`、`https://host/group/repo.git`、`git@host:group/repo.git`、无协议粘贴。
  - 可选**分支**、**子目录**、**访问令牌**（私有仓库，GitLab 用 `PRIVATE-TOKEN`、GitHub 用 `Bearer`）。
  - 仓库类型默认**自动识别**（含 `/-/tree/` 判定为 GitLab，未知域名默认按 GitLab 处理）；
    GitHub Enterprise 可在导入对话框里显式选 `GitHub / GHE`（走 `/api/v3`）。
  - GitHub 来源优先走**稀疏检出**：`git clone --depth 1 --filter=blob:none --sparse` 后只检出该来源的
    **子目录**，只拉这个目录的 blob（一个技能通常几十 KB），不再为每个来源下载整包 tarball。
    提交号取自克隆本身，省掉一次 commits API 调用（也避开它的频率限制）。
  - 下载是一条固定的**降级链**，每一步都计时并把整条链报给面板：
    **稀疏检出** → 失败 2 秒后**重试一次** → **全量 `git clone --depth 1`** → 最后才是 **tarball + `tar` 解包**。
    第二条是"稀疏腿抖动"的正确答案：它走同一套 git 传输（实测 169–212 KB/s），而 `codeload` 在
    被内网通配 DNS 接管的链路上只有 15–38 KB/s——整包回退过去比主路慢 5–10 倍。
    因此**不强制依赖 `git` 二进制**，但没有 git 时只剩最慢的那条路。
  - 超时分两档：**下载 600 s**（克隆进程、tarball、解包），**检查 30 s**（`ls-remote`、commits API、
    GitLab 目录接口）——检查保持短超时，链路死了就快点失败，不会让「检查全部」卡几十分钟。
    git 传输的停滞判据是 **512 B/s 持续 60 s**。
  - GitLab（含内网实例）走 tarball；若实例**禁用了归档接口**（对 `/repository/archive.*` 返回 406，常见于加固过的内网 GitLab），
    自动改走 `tree` + 逐文件 `raw` 接口重建同一份目录树，导入结果一致（代价是请求数变多）。
- **重新导入/更新已有技能**：若成员原先继承仓库组条件，导入会先把当前**生效的**
  `enabled`/`modes`/`workspaces` 保留下来；新来源没有可解析组时落成 `self`，不会把空列表
  解释成"所有模式/所有工作区"。显式 `scope` 优先并落成 `self`；旧组被禁用时仍保持禁用。
  文件、ZIP、Git 与来源更新共用同一条 `installItems` 路径。若来源更新后仍是**同一个有效组**，
  成员的 own `enabled` 保持不变，组关闭再打开会恢复该成员。若换到**另一个维度值等价的可解析组**，
  成员 own `enabled` 固定为**旧 effective enabled**：旧组 disabled 就保守保持 disabled（新组即使
  enabled 也不会自动打开，需用户显式启用成员）；旧组 enabled 而新组 disabled 则新组关闭会隐藏，
  新组重新启用才恢复。若组丢失或维度值不等价，则把旧 effective scope/enabled 物化为 `self`，
  旧有效范围优先，不采用可能扩大权限的新组值。
  真实 `/source/update` 路由（临时本地 GitLab 归档/commits 服务）有独立测试覆盖同组恢复。
- **检查更新**：按来源查询远端提交（GitHub/GitLab commits API），**不下载归档**即可判断；
  「有更新」后再执行更新。更新只覆盖该来源安装的技能，保留池内条件；上游删除的技能会一并清理。
  - 未配置 token 时，GitHub 的 commits API 可能被限流（403）。此时若安装时记录的也是归档身份
    （`archive:<hash>`），检查会改为下载归档重算哈希再比对，结论依然准确；若记录的是真实 commit
    sha，则如实回报查询失败，不会臆测。
- **删除来源**：只删该来源安装、且没有被其它来源引用的技能；被引用的会跳过并提示。

## 安装

```bash
# npm（公开发布后）
dsh plugin --profile web add dsh-skill-pool

# 本地开发：先从源码目录打包，再装真实包
npm pack                      # → dsh-skill-pool-0.5.4.tgz
plugin_manager(action: "install_bundle", target: "/path/to/dsh-skill-pool-0.5.4.tgz")
```

> 不要用 `link:` / 软链安装：Host 在 profile 目录下按 importer 路径做包解析，
> 软链会让 `@deepseek-ai/dsh-tools` 解析到 profile 之外而启动失败（`ERR_MODULE_NOT_FOUND`）。

**兼容性**：DSH `0.4.x` 可用（从 `0.4.0-rc.1` 起）。`package.json` 用 `engines.dsh`
声明支持范围 `^0.4.0-rc.1`（等价于 `>=0.4.0-rc.1 <0.5.0-0`）；存在 `engines.dsh` 时
DSH 只按它判定兼容性，`peerDependencies` 不再参与判定。0.7.6 起读取工作区目录时优先
使用 DSH 0.4 的 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`
（DSH 0.4 移除了 `Workspace.path`），并保留旧版 `workspace.path` 回退；旧版 DSH 请继续使用 0.7.5。

配置项（`cordis.patch.yml` 的 `config`）：`file`（状态文件路径）、
`enabled`（插件级总开关）。插件级 `enabled=false` 是刻意的"不门控"：此时状态文件损坏不会阻止新 Agent
创建（面板与状态工具仍会报告文件错误）。

> **改代码后必须 `remove_bundle` + `install_bundle`** 才会重新加载；`set_plugin` 会返回
> `overridden` / `restart-required`，不会热加载。装完请确认 profile 的 `dsh.profile.bundles`
> 没有丢条目。

> **包名与数据目录是两件事。** 插件从 `@dsh/resource-pool` 改名为 `dsh-skill-pool` 后，
> 磁盘上的数据目录**仍然是** `$DSH_HOME/resource-pool/`（状态文件、技能库），
> 因此升级不会丢已有技能与配置。只有包名、客户端模块 id、Web 路由前缀变了。

## 数据与状态

`$DSH_HOME/resource-pool/state.json`（原子写，v4）：

```jsonc
{
  "version": 4,
  "settings": { "enabled": true, "mcpGate": true, "gateDefaultSkills": false,
                "autoUpdateMode": "off",          // "off" | "check" | "update"
                "autoUpdateSchedule": "daily",    // "daily" | "interval"
                "autoUpdateTime": "03:00",        // 本地时间，daily 使用
                "autoUpdateIntervalHours": 6,     // 1–168，interval 使用
                "autoUpdateLastRun": { "at": "…", "mode": "update", "status": "ok",
                                       "checked": 9, "updated": 2, "errors": 0, "error": "" } },
  "groups": {
    "repo:larksuite/cli": { "key": "repo:larksuite/cli", "kind": "repo", "enabled": true, "modes": ["standard"], "workspaces": [] }
  },
  "skills": { "<name>": { "enabled": true, "modes": [], "workspaces": [],
                          "modesFrom": "group", "workspacesFrom": "group",
                          "sourceId": "src_x", "digest": "sha256:…", "installedAt": "…" } },
  "mcp":    { "<server>": { "enabled": true, "modes": [], "workspaces": [],
                             "description": "知识库",
                             "disclosure": "full",   // "full" | "progressive"
                             "tools": { "mcp__<server>__<raw>": { "enabled": true, "modes": [], "workspaces": [] } },
                             "definition": { "transport": "streamable-http", "url": "http://…/mcp", "headers": { "Authorization": "Bearer …" } } } },
  "sources": { "<id>": { "kind": "git|zip|files", "skills": ["<name>"], "excluded": ["<name>"],
                         "sha": "…", "lastCheck": { "status": "up-to-date" } } }
}
```

组键：Git 来源用 `repo:<project>`（同仓库多次导入共用一个组），没有仓库的本地导入用
`import:<sourceId>`（一次导入一组），没有来源的成员不分组。

状态文件与技能目录、MCP 连接记录分离。**首次使用**（文件从未存在）视为合法的空配置；
但文件存在却读不懂，或本进程已经观察过的文件随后消失，都按异常处理，不会退回默认配置。
同一 Node 进程内新建的 `StateStore`（例如插件热重载）会通过进程内记录继续记住"该文件曾经存在"；
**非 `ENOENT` 的读取错误（如 EISDIR/权限错误）也会写入该进程内记录**，因此路径随后被删除时不会
被当成首启。这不会创建任何 marker 文件。全新 Host 进程仍无法区分"文件被删"与"真正首次使用"，见下方边界。

**读取和写入都 fail-closed**：普通读取（含面板 GET、`/resolve`、Agent 激活）与更新（`/item`、导入、删除等）
都会先校验完整文档（v4 严格校验，v3 走显式迁移）。非法 JSON、JSON 非对象、不支持的版本、缺少必需段，
以及会被规范化成**更宽权限**的语义错误都会返回显式错误，绝不回退到空默认文档。包括：

- 非布尔开关；成员/组缺少 `enabled`（不再把缺失当成 `true`）；
- 非数组或非法的 `modes`/`workspaces`、非法成员键、无效的继承标记；
- 成员 `sourceId` 指向不存在的来源、且该维度依赖 `group` 继承（无法解析继承时拒绝；
  显式 `self` 的旧悬空来源仍可读）；
- `version: 3` 却带非空 `groups` 或 v4 继承标记（不能静默丢弃这些 v4-only 语义）；
- groups 中会污染对象原型或含控制字符的键。

写入边界也会严格校验 API 入参：`modes:[123]`、相对工作区路径、字符串 `enabled` 等直接 400，
不会落盘成更宽的 `[]`。省略字段仍是"部分更新、保持原值"。面板 GET 返回 500；
原文件**逐字节保留**，不会被自动重写。错误信息固定、单行、有长度上限，
**不回显文件内容、map 键、原始 version 值或任何凭据**。

- **已有 Agent**：重新激活时若读取失败，保留上一次成功安装的限制层并告警，**不会先释放旧层**。
  若插件重载后某个已有会话已经没有旧层可保留，会安装一个**保守回退**：拒绝当时可见的所有 MCP 工具
  （静态名单；动态新增工具仍可能漏过，见已知限制）。
- **新 Agent**：状态无法安全读取时，`agent/created` 监听器抛错，宿主拒绝创建该 Agent；
  不会发布一个没有 MCP 门控的会话。修复文件后，下一次保存或插件重载会恢复正常。
- **空工具快照 vs 全部允许**：只有 `tools.schemas()` 中**一个 MCP 工具都没有**（observed
  count = 0）才保留旧 restrict 层；非空快照即使 `denyMcp` 为空（所有可见 MCP 工具都已允许），
  也会释放旧 deny，避免用户启用后旧限制永久不消失。用户明确 `mcpGate:false`/池中无 MCP 成员
  也立即释放。保留期间是交集，下一次非空快照重放时按新状态注册/释放。
  若被保留的是**保守 fallback**（状态曾不可读），本次仍保持 `conservative` 标志并清空
  signature：文件再次损坏且出现新 MCP 工具时，会再次刷新保守 deny 覆盖新工具，而不是误当成
  健康激活。健康但**零 restrict 层**的 all-allowed 激活（上次成功时全部允许）在之后读取失败时
  不能算“保留旧门控”：会尝试对当前已知全部 MCP 工具安装保守 deny；这一步失败会返回显式
  degraded，不静默放行。上次成功明确 `mcpGate:false`/无 MCP 成员时保持全局关闭语义，不安装。
- **按工具分层保留不可见旧 deny**：每个当前可见的待禁工具各一层；旧层中若有当前不可见的工具名，
  该层保留（DSH restrict 不能注册未知名），可见且已允许的工具层则释放。这样部分快照不会丢掉
  “暂时未注册的 other”旧 deny，other 同名重现时仍被隐藏；等它重新可见后再重建精确层。
  若旧层同时含不可见名和当前可见且已允许名，无法拆分，只能保留整层（暂时过度限制），并通过
  `degraded` 计数/HTTP warning 明确报告，而不是声称完全应用。层数上界是“曾见过的 MCP 工具名数”；
  旧不可见层不能与当前新名单合并（DSH 不能注册未知名）。已覆盖的旧层/成功新层会去重，
  连续失败时 active 层数稳定；后续重放收敛。
  **注册过程中单个 per-tool 失败**时：保留所有旧层 + 已成功的新层，清 signature/保持 degraded；
  下一次非空重放重试并收敛。新 Agent 没有旧授权可依赖时，部分 MCP 覆盖失败仍拒绝创建。
- **恢复路径**：修复文件后显式保存/重放，等所有相关工具重新可见，会释放旧不可见层并重建精确
  per-tool 层；服务端后续重放不再返回该 warning，但面板已有的持久 banner 仍需用户手动关闭
  （不会自动消失）。插件重载会先释放全部层；若状态仍坏则退化为保守层。
  rescope/preset 重放与保存重放走同一逻辑。
- **结构化的 degraded 语义**：`reapplyAll` 返回独立计数
  `failed / under / over / conservative / noVisible / retainedOldGate / fallbackFailed`，不是只靠
  一个 `degraded` 或 error 字符串：
  - `under`（under-restriction）：per-tool deny 注册失败，DSH 拒绝未知名；工具重新注册后、下次
    重放前**可能可调用**。
  - `over`（over-restriction）：旧层实际阻挡了**当前不可见**的名字，或**当前可见且已允许**的名字；
    旧层里的名字全都当前可见且仍应禁止时**不算 over**。
  - `conservative`：已进入保守 deny 模式（可同时 under/over）。
  - `noVisible`：仅在异常降级、无可见 MCP 工具且未安装新 deny 时置位；健康的空池/首次空工具面
    是正常状态，不产生该 flag 或 warning。
  - `retainedOldGate` / `fallbackFailed`：激活失败时**确实存在**旧 restrict 层才置位；
    明确 `mcpGate:false`（无 restrict 层）时返回 `retainedOldGate=false`，提示“没有可保留的旧 MCP
    限制层”，不触发 conservative。保守层结构安装失败记 `fallbackFailed`，不会只落成 generic error。
  同一个 Agent 可同时 under+over；跨 Agent 的各维度独立计数，不会被优先级吞掉。HTTP warning 根据
  这些计数与固定脱敏文案组合显示实际组合；仍返回 200 和已提交 state；面板 warning 需手动关闭。
- **空清单/零层**：没有任何可见 MCP 工具时，不会宣称安装了新 deny；会保留旧层并 reported degraded。
  零 restrict 层但上次仍要求门控时，读取失败会尝试 conservative deny 当前全部已知 MCP，失败明确
  incomplete，不静默放行；明确 `mcpGate:false` 不覆盖。
  真实 DSH 限制层的注册/交集/卸载/重注册，以及“先注册新 deny 再释放旧层”由
  `npm run test:restrict` 验证；新注册的公共名在再次重放前仍可能绕过静态 deny，这是明确残余缺口。
- **降级可见**：面板 GET 返回 `resource-pool/state-*` 错误；`resource_pool_status` 工具在失败时返回
  `stateStatus.ok=false`、错误码与恢复说明。写入成功但重新应用失败时，HTTP 仍返回 200（已提交状态保留）
  并附带脱敏的 `warning`；面板显示**持久、可手动关闭**的警告条（不再使用 3.2 秒成功 toast，也不会被
  后续成功响应清除），不会假装所有活动会话都已生效。服务端只在触发该写操作的响应里返回 warning，
  后续 GET 不会重发；该 banner 是当前面板会话的状态，用户需手动关闭，页面刷新/重新挂载后消失。
- **边界**：全新 Host 进程启动后若状态文件已被删除，无法区分"被删"与"真正首次使用"，
  此时按首次运行处理（同进程内的新 `StateStore` 会记得，见上）。
  插件重载会先释放旧限制层；若重载时文件仍损坏，已有会话只能退化为上述保守层，
  无法重建原来的精确范围。请从备份恢复。插件**不会**自动生成备份。

恢复前请先**自行备份** `state.json`（它按 `0600` 写入，可能含 MCP 令牌），再人工修复或从自己的备份恢复。

`groups` 每项还有必填的 `enabled`（新建组时默认 `true`；读取时缺失会被拒绝，
避免把已关闭的组读成开启）；生效条件 = 成员开关 **且** 组开关。
旧 API 可能写入过任意 group key：只要键本身安全（非原型污染、无控制字符），这类组会作为
**惰性遗留项**保留，但只有 `repo:<project>` / `import:<sourceId>` 才能被来源引用；
新的 `POST /group` 会拒绝其它 key（400），`import:`（空来源名）与 `repo:`（空项目）也返回 400，
不再制造无法引用的组。

**无组/无来源成员的旧格式**：`modesFrom`/`workspacesFrom` 为 `group` 但没有可解析的组，是插件
长期写入的合法默认标记（无组时按成员自己的列表回落；自己的列表为空即"全部"）。strict reader
不会把这种正常旧配置误判为损坏。新的 API 写入则更严格：
- 修改 `modes`/`workspaces` 却仍让该维度保持 `group`（组可解析）会返回 400，提示同时提交
  `modesFrom:'self'` / `workspacesFrom:'self'`，避免"改了但没生效"；
- 没有有效组却提交修改后的 `group` 标记同样 400，提示改用 `self`，避免产生无法解析的继承；
- 只改 `enabled`/用途等部分更新仍保留原标记与原语义，不会被误报为配置损坏。
- 面板的继承按钮合法地执行 self → group 切换（组可解析时允许），不会因“值没变”而误拒。
- group → self 的**仅标记切换**会把当前生效的组值物化到成员自己的列表，再切到 `self`；
  面板发送的空 own 列表也按此处理，避免一次继承开关把 scope 扩成全部模式/工作区。

v3 文档会被**迁移**到 v4 而不是丢弃：按仓库推出组、把成员已一致的取值灌给组并让成员继承，
因此迁移前后每个会话看到的资源完全相同；组内本来就不一致的维度留空，成员保留自己的取值。
v3 文档若包含非空 `groups` 或 `modesFrom`/`workspacesFrom`（v4-only 语义），迁移会丢失/重解释范围，
因此直接拒绝并提示恢复备份，而不是静默迁移。
v1 / v2 / 未来未知版本在**读取时拒绝**（`resource-pool/state-unsupported-version`），
不会重置覆盖（那两版的成员模型不同，猜映射会悄悄改变门控）；纯函数 `normalizeState`
对未知版本仍返回空文档，仅供内部工具与测试使用。

MCP 成员额外保存 `definition`（连接定义：URL/命令/请求头），**这是为了扛住 Host 重启**：
Loader 行本身只存在于运行时，重启即消失；插件激活后会按 `definition` 重建
`rp-<server>` 行，所以导入过的 MCP 不会在重启后变成"0 个工具"的僵尸成员。
没有 `definition` 的历史成员（0.3.5 及更早导入的）会被跳过，重新导入一次即补上。
状态文件因此按 `0600` 写入——`definition.headers` 里可能有令牌。

## MCP 渐进注入与逐接口开关（0.5.0）

从 0.5.0 起，每个 MCP 成员多两个设置：`disclosure`（`full` 默认 / `progressive`）与面板用的
`description`；每个已注册工具还可以用 `tools` 单独设开关与模式/工作区条件。

- **渐进注入（progressive）**：模型在**当前步**只看到该服务的 `<server>_discover` 工具，看不到它的
  业务工具 Schema。调用 discover 后，**下一步**才出现原来的公共名（`mcp__<server>__<raw>`），
  并可直接调用。discover 返回名字、描述摘要与隐藏计数，**不含**工具定义、URL、命令、headers 或 env。
- **逐接口开关**：`tools` 的每个条目与成员使用同一套 `{enabled, modes, workspaces}` 条件
  （两个维度 AND、空=不限）；服务条件与工具条件是 AND。被关闭或作用域不匹配的工具在
  **full 与 progressive 两种模式下都不出现**。展开只解除“渐进层”，**不会解除**逐工具的拒绝。
- **dispatch 兜底**：插件注册一个全局 `tools.guard`。池外服务、未展开的 progressive 服务、
  被逐接口关闭/作用域不匹配的工具，即使此刻还能在注册表里看到，直接调用也会在到达 MCP Server
  之前被拒绝。展开是 **per-Agent 的内存状态**：两个 Agent 各自 discover 互不影响。
- **只有工具 Schema 与调用受影响**：MCP resources（`list_mcp_resources` / `read_mcp_resource`）
  与 server instructions 不受渐进/逐接口隐藏影响。可选 `mcpManager` 报该服务未连接时 discover
  返回 `offline` 且不展开；没有 manager 或其条目时按注册表工具清单降级。

### 面板默认与保存时机（0.5.1）

- **工具列表默认折叠**：MCP 卡片出现时只有「▸ 工具 · N 个工具」一行，点开才渲染逐接口行；
  括号里的工具描述同理，每行默认只显示公共名 + 模式/工作区 + 开关，点工具名（或行首 ▸）
  才展开该工具的描述摘要。
- **作用范围默认继承服务**：工具没单独设置时，模式/工作区 chip 显示 MCP 成员的值并标
  「（继承服务）」；行内编辑器默认停在「继承 · <值>」，切到「单独设置」会把继承值拷贝过来再改，
  不会出现“从继承切到单独设置就变成全部模式/工作区”。
- **用途描述一定提交**：「AI 生成」把文本填回字段后立即排队保存（不再只是本地草稿）；
  关闭设置页时会把还在去抖窗口里的描述、注入模式、逐接口改动先发出去，
  不会因为赶在 320ms 内关页面而丢字。

| 工具列表默认折叠 | 点开后逐行继承服务作用范围 |
|---|---|
| ![工具列表默认折叠](docs/screenshots/v0.5.1-mcp-tools-folded.png) | ![逐行继承](docs/screenshots/v0.5.1-mcp-tool-inherit.png) |

> 这两张图是 **0.5.1 的卡片形态**，留作该版的记录：当时一台服务就铺开注入开关、两段说明、
> 用途描述与工具列表。0.6.1 起改为一行式行 + 详情折叠（见上「0.6.1」），页面里不再有这个形态。

### 0.6.2 分区展开：每个控件只开自己

0.6.1 把一台服务收成一行，但点一下就是整块详情（模式 + 工作区 + 注入 + 用途描述 + 工具）——装上一看
还是长。现在四个分区各有各的触发器，互不牵连：

- 左侧 `▸`（点服务名也行）→ 工具列表，和技能组头那个三角是同一个读法；
- 「模式」chip → 只展开模式编辑器；「工作区」chip → 只展开工作区编辑器。技能行仍是原来的两列合并表单；
- 「渐进注入 / 完整注入」chip → 只展开注入开关与用途描述；
- chip 打开时显示 `▴` 并加一道强调色边框，再点一次收起；「受限」仍用填充底色表示。

同时取消了「记住上次展开的那一行」：现在有四个可独立开合的分区，再记住整组只会让页面重新变长。

### 0.6.3 技能行、组头也用同一套分区展开

0.6.2 只把 MCP 行改成"每个 chip 只开自己"，技能这边还是点任一 chip 就把模式 + 工作区一起铺开。
现在统一：

- **组头**（如 `anthropics/skills`）的「模式」「工作区」chip 各开各的，编辑器进组头下方；
- **技能成员行**的 chip 同理，只开自己那一维，继承/单独设置的选择留在各自面板里；
- 组头的三角仍只负责展开/收起该组下的成员行，跟作用域面板互不牵连；
- chip 同样是打开显示 `▴`、受限显示填充底色。

### 0.6.4 编辑连接真的会重连；未挂载行去掉空心点

- **编辑后连不上（已修）**：`/mcp/update` 之前复用同一行 `rp-<server>`，走 `loader.update` 换 config。
  行没被重建，旧连接和它注册的工具都还在，于是三件事同时发生：新定义根本没连上、挂载探测看到**旧**工具
  立刻判 `已就绪`、面板显示就绪但工具用不了。这解释了"编辑后连不上、删掉重新新增就好了"。
  现在挂载统一按**删除 + 重建**走：先 `loader.remove` 丢掉旧行，等它的工具从注册表消失（默认 2s 窗口），
  再 `loader.create` 新行并重新探测。导入（本来就没行）和启动重挂载走同一条路径，代价是每次编辑多一点重连时间。
  顺带修了 `upsertMcpServer` 的 update 分支：只传 `config` 会让行丢掉插件名，现在与 create 同形。
- **未挂载不再画空心点**：一行的状态已经由「未挂载」徽标说明，再加个空心圆点只是噪声；挂载中/已就绪/失败
  仍保留圆点（脉冲/绿/红）。
- 测试：`test/mount.test.mjs` 覆盖"先删后建 + 等旧工具消失"，`test/web-api-mcp.test.mjs` 覆盖
  `/mcp/update` 的 remove→create 顺序与新 URL 落进新建行。

### 0.7.5 下载代理改为按域名列表匹配

- 设置页「下载代理」改为一个共享代理地址 + 多行「走代理的域名」列表：精确主机名匹配自身，
  `*.domain` 匹配任意深度子域，大小写不敏感、忽略端口；列表或代理任一为空时全部直连且允许保存。
- 选择按请求起始主机做一次，HTTP 重定向 / CDN 跳转整条链沿用同一选择；仅作用于 skill-pool 自身
  的 git 与 HTTP 下载，未命中时保持直连。
- 「测试连接」按钮固定用当前草稿代理地址探测 `api.github.com/zen`，不看域名列表。
- 移除旧的单条 `settings.proxy`、插件配置 `proxy` / `mirrorPrefix` 与镜像改写逻辑，不保留兼容。
- 测试补充域名条目校验、精确 / 通配 / 最长后缀匹配、空值直连、非命中直连与重定向沿用代理。

### 0.7.4 下载代理设置与连通性测试

- 设置页新增「下载代理」卡片：填写 HTTP / HTTPS / SOCKS5 代理地址，保存后即时生效；附带
  「测试连接」按钮，用草稿地址探测 `api.github.com` 并反馈状态码、耗时或失败原因。
- 新增零依赖 `src/proxy.js`：自实现 HTTP CONNECT 隧道（含 Basic 认证）与 SOCKS5 握手
  （无认证 / 用户名密码、IPv4/IPv6/域名），HTTPS 目标照常校验证书，支持重定向。
- 代理只作用于 skill-pool：`settings.proxy` 持久化在状态文件，写入 git 子进程环境（空值显式清掉继承的
  代理环境，保证直连）与技能池的 HTTP 下载，不改全局环境。
- 新增 `POST /proxy/test`；测试覆盖 HTTP CONNECT、SOCKS5、认证与错误、HTTPS（本地 CA）、
  GitLab API 经代理检查以及面板保存 / 测试流程。（0.7.5 起单条代理设置已改为按域名列表匹配。）

### 0.7.2 discover 入口改为按 Agent 集合注册

DSH 0.3 的 `ctx.tools.register` 只收一个参数，旧的 `{ when }` 第二参数被静默丢弃，discover 入口因此对每个
Agent 常驻。现在改走 `ctx.tools.include(registry)` + `registry.set(agent, names)`：入口仍全局只注册一次，
但每个 Agent 的可见集合由它自己的激活记录在 `attach()` 时算出（创建、切 preset、重新 apply、文档同步后都会刷新），
未激活、gate 关闭、服务非渐进或状态不可读的 Agent 看不到入口。业务工具仍由原来的 restrict 层控制，权限矩阵不变。

### 0.7.0 定时检查 / 自动拉取

- 新增 `src/auto-update.js`：Host 侧单计时器调度（`daily` 本地时间 / `interval` 每 N 小时），
  到期调用面板同一条 `check` → `update-all` 核心，不依赖面板打开。错过的时间槽只规划未来第一个，
  不补跑；运行失败只记录、不停止计划。
- 设置新增 `autoUpdateMode` / `autoUpdateSchedule` / `autoUpdateTime` /
  `autoUpdateIntervalHours` / `autoUpdateLastRun`。旧 `state.json` **零迁移**：新字段在读取时可选，
  规范化时补默认值，不会因升级触发 fail-closed。
- 新路由 `POST /auto-update/run {mode:"check"|"update"}`；`GET /` 与所有写响应附带
  `autoUpdate.nextRunAt`。`registerWebApi` 另外返回 `autoUpdate.run`，供 Host 调度器直接调用，
  保证「手动」与「定时」不会走出两条实现。
- 面板：设置页新增自动更新卡片（模式、频率、时间/间隔、上次结果、下次运行、立即运行），中英文案齐全。
- 单飞：定时与手动同时触发只跑一次。

### 0.6.5 状态只看徽标，不再画点

MCP 行左侧的状态圆点全部去掉（含「未挂载」那个空心点）：同一行的徽标已经写着
`挂载中…` / `已就绪` / `挂载失败` / `未挂载`，再画一个点只是重复。导入对话框里那次挂载进度列表的圆点同理去掉，
只留服务名 + 状态文案。`@keyframes dsh-rp-pulse` 也随之删除（不再有需要脉冲的元素）。

保留的是**失败原因**：`挂载失败` 下面那行错误摘要仍然显示，它才是排查时要看的东西。

### 0.5.2 / 0.5.3 修复

- **GitHub 来源不再全量下载**：稀疏检出（`--depth 1 --filter=blob:none --sparse` + 只检出子目录）
  之前只在分支上、没进发布，所以每个来源仍在下载整包 tarball。实测 `anthropics/skills`
  整包 **4.15 MB / 161 s**（25 KB/s 的链路上还会撞上 45 s 超时），同一个子目录稀疏检出 **7.4 s**。
- **「检查」也走 git 了**（0.5.3）：GitHub 来源的提交号优先用 `git ls-remote` 取（一行返回），
  不再每次拉 ~30 KB 的 commits API JSON；分支不存在/是 tag/被代理拦截时自动回退到 API。
  实测同一条链路：API 4.4 s → `ls-remote` 2.9 s，也顺手避开了未认证 60 次/小时的限制。
- **导入对话框分段标签的白框**：分段的底样式从 `border` 简写改为 `borderWidth/borderStyle/borderColor`
  三件长写。React 会删除下一次渲染没给的 inline 长写，而没变的简写不会重新应用，于是
  Files → ZIP 切换时 `border-color` 被删掉、回落 `currentColor`，先选中的那个标签就留下一个
  文字色的 1px 框。切换逻辑里那句 `blur()` 也一并删掉（它从来不是焦点环问题）。

### 0.5.4 面板顺序与描述显隐

MCP 成员卡片里「工具注入」开关移到「用途描述」上方：描述只用于渐进注入的 `<server>_discover`
入口文案（`src/disclosure.js` 的 `describeService`），所以它跟着自己依赖的开关走。成员处于
`full`（完整注入）时，用途描述整块——label、文本框、字数、AI 生成、提示，以及生成失败提示——都不
渲染；完整注入下没有任何代码读取它。切回 `progressive` 后原样出现，已保存文本在隐藏期间不提交、
不清空。

### 0.6.0 下载链路、批量更新与配置

- **45 秒超时只属于整包回退那一段**：全插件原先只有一处 `45_000`，用在 tarball 的
  `AbortSignal.timeout()`；稀疏 clone 进程本身是 180 s。所以你看到的"超过 45 秒就失败"，
  真实墙钟是 **主路失败耗时（12–135 s）+ 45 s**。这也是为什么日志里只有一句 TimeoutError：
  回退处是 `catch {}`，原始错误被吞掉了。
- **超时改为两档**：下载 600 s、检查 30 s（`gitTimeoutMs` / `checkTimeoutMs` 可改）。
- **降级链改为四段并全程计时**：稀疏检出 → 重试一次（2 s）→ 全量 `git clone --depth 1` →
  tarball（600 s）。停滞判据放宽到 512 B/s / 60 s。失败时面板显示整条链，
  例如「稀疏检出失败（HTTP 408，12.8 s）→ 稀疏检出（重试）失败（22.2 s）→ 全量克隆失败 → 整包下载失败」。
- **同一仓库一次克隆**：按 `provider + project + branch` 分组，`/source/update-all` 一次检出该仓库的
  所有子目录再逐个来源安装；4 个 `anthropics/skills` 来源从 4 次克隆降到 1 次。先 `ls-remote`
  判断，整组都没变就完全不下载。单个来源状态每完成一个就落盘，面板轮询显示进度。
- **单来源更新也先短路**：`/source/update` 先 `ls-remote` 比 sha，未变化直接返回，不再"先下载再比"。
- **新配置项**（插件 `Config`，写在 profile 的 `cordis.patch.yml`）：`gitTimeoutMs`、
  `checkTimeoutMs`、`proxy`、`mirrorPrefix`（0.7.5 起 `proxy` 与 `mirrorPrefix` 已移除，改由设置页的
  按域名下载代理接管）。代理同时注入 git 子进程（`http_proxy` 等）与 HTTP 下载；镜像前缀是可选的
  ghproxy 式前缀。
- **本轮不再静默失败**：每个阶段写一条宿主日志（成功/失败、耗时、stderr 末三行）。

### 0.6.1 面板瘦身、工具列表自愈与可编辑连接

- **MCP 成员改成一行式行**：此前一台服务同时铺开注入开关、两段说明、用途描述（含 AI 生成与字数）、
  折叠的工具列表、删除确认，四台服务就是一堵文字墙，第二台的状态要滚动才看得到。现在静止态只有
  `▸` / 状态点 / 名称 / 工具数 / 作用域 chip（超出截断为 `+n`）/ 注入方式 chip / 启用开关 / `⋯`。
  详情怎么展开见下面的 0.6.2（0.6.1 最初是一整块详情，实测仍然太长）。
- **状态四态**：`挂载中`（灰点脉冲）/ `已就绪` / `挂载失败`（红点 + 错误摘要）/ `未挂载`（中性点：
  有定义但本进程没连过）。`未挂载` 不会自动重连——打开设置页时对 N 台服务同时发起连接与 20s 探测
  代价不可控，改成 `⋯ → 连接` 手动触发。
- **工具列表自愈**（修掉"导入后要刷新页面才看得到工具"）：`GET /mcp/tools` 只从**已注册**的
  `mcp__<server>__*` 取工具，而 `/mcp/import` 在后台挂载时就会返回；旧代码把这次"空答复"缓存成
  `ready + []`，再用"有缓存就不请求"的守卫把它锁死，于是徽标显示 8 个工具、折叠区写「当前没有
  可配置的工具」。现在目录记录它被问到时服务的就绪状态，**就绪状态一变就重取**；`ready` 也不再
  是"空列表"的同义词（挂载中显示「尚未挂载」，失败不会被当成终态）。
- **未知挂载态不再冒充就绪**：`normalizeMount` 只认 `mounting`/`ready`/`failed`，其余（含缺失）
  一律按 `未挂载` 处理。
- **可编辑连接**：`⋯ → 编辑` 打开弹窗，可改名称与传输方式（stdio ↔ streamable-http 互相切换，
  互斥的另一半字段会被清掉）、command/args/cwd 或 url/headers/env。保存走新的
  `POST /mcp/update`：落盘前校验（非法 URL、空命令、重名、含 `__` 的名称都会 400），
  解析 `__KEEP__` 占位符找回原有密钥，**改名会同步迁移该服务的逐接口配置**（键前缀
  `mcp__<server>__*` 一起改），随后丢掉旧 Loader 行并后台重挂载。
- **密钥只出境一次形状**：面板收到的是 `[{name, hasValue}]`，输入框留空 = 保留原值，删除整行才删除
  该变量。`test/web-api-mcp.test.mjs` 里有一条用例钉死"任何响应都不含 env/header 真值"。
- **删除链路补齐**：改走 `POST /mcp/remove`（同时清 Loader 行、挂载记录），并清本地工具目录与展开态；
  该行不是池创建的（或已不存在）时回退 `POST /item/remove`，删除不会被半条记录卡住。
- **弹窗可用性**：Escape 关闭、打开时焦点落到第一个输入框；点击遮罩**不**关闭（避免误触丢掉
  正在粘贴的 env 表）。

### 已知边界

1. 渐进只覆盖**工具 Schema 与调用**；MCP resources、server instructions 与服务端自身的其他访问路径
   不受影响，也不构成安全隔离。
2. 展开是 per-Agent 的**内存**状态：Host/插件重启、插件重载、会话恢复后都要重新 discover；
   本插件不持久化展开状态。
3. 动态注册窗口：连接/重连或 `tools/change` 后新出现的工具，在本次 deny 层重算之前**可能短时
   出现在下一步的 Schema 里**（本仓库不声称“Schema 从未出现”）；期间直接调用由全局 guard 拒绝。
   插件订阅 `tools/change`，在事件后的下一次定时重放里只对“观察到的 MCP 名字集发生变化”的存活
   Agent 重新 apply（合并突发、防同步重入、有轮次上限），为未展开渐进服务补 `progressive` 层、
   为配置关闭/作用域不匹配的工具补 `tool` 层；重放失败或达到上限时仍由 guard 兜底，下一次显式
   重放（保存、preset 重放、插件重载）再对齐。
4. 离线服务的残留旧 Schema 不会被当成在线目录（有 `mcpManager` 时优先判离线）；本插件不清理
   残留 Schema，也不把旧目录当成功。
5. 面板与 discover 都不暴露 `definition` 里的**值**：自 0.6.1 起面板会收到打码的定义（键名 + `hasValue`），以便编辑表单预填；`env`/`headers` 的真值永不出网，提交时用 `__KEEP__` 占位符表示保留。MCP 仍不是强安全边界，详见「已知限制」。

### English summary

Progressive disclosure exposes only one `<server>_discover` entry per MCP service in the model step;
calling it reveals that service's original tool names on the *next* step. Per-tool switches and scopes
(`tools`) apply in both full and progressive modes and are never lifted by expansion. A global
dispatch-time guard refuses direct calls to out-of-pool, unexpanded, switched-off or out-of-scope
tools, including a tool registered through `tools/change` until the debounced re-apply installs its deny
layer (the guard refuses the call throughout). Only tool schemas
and calls are hidden: MCP resources and server instructions are unaffected. Expansion is per-Agent,
in-memory, and lost on restart/reload, so the Agent must discover again. This repository claims no
token or latency savings; its probes verify behaviour only.

## MCP 可行性验证（发布门禁）

MCP 工具披露、渐进注入与逐接口开关所依赖的宿主能力**不由普通单测证明**。普通套件
（`npm test`，343 个测试，其中 15 个源码下载链用例需要本机 `git`，缺失时自动跳过）不需要安装 DSH；
两个宿主探针直接驱动**已安装**的 DSH（默认 `/opt/dsh/lib/node_modules/@deepseek-ai/dsh`，
找不到时回退到 `/usr/local/lib/node_modules/@deepseek-ai/dsh`；当前按
`0.4.0-rc.1` 校验，可用 `DSH_FEASIBILITY_ROOT` 指向别的安装树）：

- `test/mcp-feasibility.probe.mjs`：21 项 MCP 身份/作用域/关机/披露通道能力；
- `test/mcp-progressive.probe.mjs`：8 项渐进注入/逐接口/guard/动态注册/重连/重载行为。

| 命令 | 作用 | 结果 |
|---|---|---|
| `npm test` | 可移植单测，**不含**宿主探针 | 无 git 环境 327 通过、16 跳过；不代表宿主能力已验证 |
| `npm run test:lifecycle` | `index.js` 生命周期/恢复探针（需要已安装 DSH） | 当前环境 10/10；不是宿主能力门禁 |
| `npm run test:naming` | 真实 `publicToolName` 命名/歧义探针（需要已安装 DSH） | 当前环境 1/1；不是宿主能力门禁 |
| `npm run test:restrict` | 真实 `tools.restrict` 注册/交集/卸载/重注册探针（需要已安装 DSH） | 当前环境 1/1；不是宿主能力门禁 |
| `npm run test:activation` | 真实 ToolsService + production activation 探针（零层/竞态/多 agent/scope-local/over） | 当前环境 7/7；不是宿主能力门禁 |
| `npm run test:feasibility` | 可选宿主探针 | 运行时缺失/版本不符时**逐项 `unverified` 并跳过，退出码 0** |
| `npm run verify:feasibility` | **发布或能力声明的强制门禁**（Node 包装器，POSIX/Windows 通用） | 缺失、版本不符或任一探针失败均非零退出 |
| `npm run test:progressive` | 可选渐进注入/逐接口/guard 宿主探针 | 运行时缺失/版本不符时**逐项 `unverified` 并跳过，退出码 0** |
| `npm run verify:progressive` | **渐进披露能力的强制门禁**（同一 Node 包装器） | 缺失、版本不符或任一探针失败均非零退出 |

> `test:feasibility` / `test:progressive` 的绿色或跳过**不能**当成能力证据。发布前必须运行
> `npm run verify:feasibility` 与 `npm run verify:progressive`；通过分别表示 21/21 与 8/8 在当前安装的
> 真实运行时通过。可行性探针里包含刻意固定 **OBSERVED FAIL** 的检查：它们通过只说明已知缺陷仍可复现，
> 不代表该能力可用。渐进探针不声称“新注册的 Schema 从未出现”：动态注册检查明确记录窗口并验证
> 直接调用被 guard 拒绝。实测结论与未测项见 `docs/mcp-feasibility-results.md`。

探针只使用临时目录和受控 MCP 子进程：不加载用户 profile、不写用户状态、不访问 OpenViking，
不需要真实凭据。

## 已知限制

- **MCP 仍不是强安全边界**：Server 级门控、可选的渐进披露与逐接口开关只作用于模型的工具
  Schema 与调用；MCP resources、server instructions、程序化注册的 scoped/隐藏服务与服务端自身
  的其他访问路径不受覆盖。动态新增/重连后的工具在 deny 层重算前可能短时出现在下一步
  （直接调用由全局 guard 拒绝），展开是 per-Agent 内存状态，重启/重载后需重新 discover。
  详见上一节「已知边界」。
- 当前代 public 名称无法可靠反查 server/raw（`mcpServerOf` 按第一个 `__` 解析，合法服务名本身含
  `__` 时可能把工具归到错误的 Server）。因此对 **有歧义的 `mcp__*` 名一律 deny**
  （`isAmbiguousMcpToolName`），包括重叠分隔符（`mcp__a___b`）和宿主因截断/字符规范化附加
  `_<12 hex>` 哈希的名字；mount readiness、inventory 与 `/mcp/tools` 也不会把这些名字安全归属到
  某个 server。代价是合法 server/raw 名本身含 `__` 的工具也会被隐藏。断线后 schema/提示可能陈旧。
  这不是全面的 MCP 隔离证明。详见 `docs/mcp-feasibility-results.md`。
- **状态 fail-closed 只解决"损坏状态被当成空池"这一条**：新 Agent 在状态不可读时会被拒绝创建，
  已有 Agent 保留旧限制（没有旧层时退化为拒绝当时可见 MCP 工具的保守层；若随后工具列表
  短暂为空，会保留旧保守 deny 而不是释放它）；它**不**把 MCP
  变成安全边界，也不修复静态 deny 的动态注册缺口。保守层/正常 deny 只覆盖**当前全球工具清单中
  可见的 `mcp__*` 公共名**，不覆盖 MCP resources、server instructions、程序化注册的 scoped/隐藏服务，
  也不能证明 Loader 名单完整。MCP 仍不是强安全边界。
- **GUI 与真实模型运行时未验证**：条件的浏览器交互、真实 Agent 循环的模型请求装配、
  PTC/自定义执行器、真实 approval 服务与审计，均未在真实 profile 中实测；本仓库只验证代码与可移植路径。
- 技能池只管理自己导入的资源；**系统自带技能始终可用**，不参与门控
  （`gateDefaultSkills` 设置位保留，v3 未启用）。
- 工作区按**会话创建时的工作目录**判定；子会话继承父工作区。路径比较是词法的，不解析符号链接。
- 技能文件被外部手改后，下一次重新应用（任一保存、重启插件）才保证刷新。
- 自建 GitHub Enterprise 需要显式选择类型（未知域名默认按 GitLab 处理）。
- 内网实例若使用自签证书，需要运行环境信任该证书（插件不做证书跳过）。
- 由本插件导入的 MCP 使用 `rp-<server>` Loader 行；`dsh-mcp-connector` 管理的 `mcp-<key>` 行不受影响。

## 开发

```
npm run lint                # node --check 全部源码
npm test                    # 可移植单测 test/*.test.mjs（不含宿主探针）
npm run test:feasibility    # 可选宿主探针；缺失运行时会跳过，不能当发布证据
npm run verify:feasibility  # 强制宿主门禁：缺失/版本不符/失败均非零退出
npm run test:lifecycle      # index.js 生命周期/恢复/保守回退探针（需要 DSH）
npm run test:naming         # 真实 publicToolName 歧义/截断哈希探针（需要 DSH）
npm run test:restrict       # 真实 tools.restrict 注册/卸载/重注册探针（需要 DSH）
npm run test:activation     # 真实 ToolsService + activation 零层/竞态/多 agent 探针（需要 DSH）
npm run test:progressive    # 渐进注入/逐接口/guard/动态注册/重载探针；缺失运行时会跳过
npm run verify:progressive  # 强制渐进披露门禁：缺失/版本不符/失败均非零退出
node test-persisted-mcp.mjs # MCP 定义持久化/重挂载检查
```

契约见 `CONTRACTS-v3.md`（v2 在 `CONTRACTS.md`，v1 在 `CONTRACTS-v1.md`）。

## License

MIT © yejianping
