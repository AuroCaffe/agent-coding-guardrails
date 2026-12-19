# Agent Coding Guardrails

**一套工程规范，多种 AI 编程助手共用。**

本地 Hook 根据仓库和当前任务加载简短的规则卡。长对话压缩后，哪怕只说一句「继续」，Hook 也会补回此前生效的规则卡，列出最近读过的规则文件。AI 结束回复前，Hook 再检查 Git diff，把具体问题反馈给它。

目前**内置 Codex、Claude Code 和 Antigravity 适配器**。其他工具如果提供相应的 Hook 或等效接口，也可以通过编写适配器复用同一套规则。

[English](README.md) · 简体中文 · [免安装体验](#免安装体验) · [快速开始](#快速开始) · [AI 自动安装指引 (`AGENTS.md`)](AGENTS.md) · [更新日志 (`CHANGELOG.md`)](CHANGELOG.md)

![模拟 Codex 会话，压缩后补回规则卡，定位 src/user.ts 第 3 行新增的 as any，去掉断言后通过检查](docs/images/guardrails-zh.gif)

## 免安装体验

准备好 Git 和 Node.js 18+，就能运行[示例](examples/demo.mjs)。无需安装 npm 依赖、配置全局 Hook 或登录 AI 账号。

```bash
git clone https://gitee.com/AuroCaffe/agent-coding-guardrails.git
cd agent-coding-guardrails
node examples/demo.mjs
```

也可以从 [GitHub](https://github.com/AuroCaffe/agent-coding-guardrails) 克隆。已有仓库的读者在项目根目录执行最后一行即可。

脚本在临时 Git 仓库中模拟 Codex 事件，调用项目的实际检查逻辑。你会看到压缩后补回的规则，以及 `src/user.ts:3` 触发的 `BLOCK`。脚本去掉断言后再次检查，结果变为 `PASS`。

接着，脚本把一个只含 `DEMO=true` 的 `.env` 和代码一起暂存。Hook 提醒助手后，**演示脚本**取消暂存 `.env`，验证文件仍在本地、代码仍在暂存区。实际使用时由助手或你处理提醒。演示结束后自动清理临时目录，保留你原有的配置。

![模拟 Codex 会话，发现误暂存的 .env，演示脚本仅取消该文件的暂存并复查](docs/images/guardrails-env-zh.gif)

---

## 解决什么痛点？

单纯靠 `AGENTS.md` / `CLAUDE.md` 或口头提醒，在多仓库工程实践中常遇到 3 个问题：

1. **写前忘读规范**：把全量规范塞进全局规则既占上下文又稀释注意力；靠模型自觉去读又经常漏。
2. **长会话压缩后规则失忆**：上下文压缩会折叠之前通过工具读进来的详细规范；如果压缩后强迫全量重读，又容易掉进「重读占满窗口 → 再次压缩 → 继续重读」的死循环。
3. **软提醒拦不住确定性低级错**：比如误暂存 `.env` / 私钥或硬编码密钥、残留 Git 合并冲突标记、前端写出 `as any` / `@ts-nocheck` / `debugger` 或手改自动生成文件、后端写出超出生产运行时版本的语法等。

---

## 核心机制

```mermaid
flowchart TD
    A["单一真源<br/>~24行红线速查卡 + config.json"] --> B["注入事件<br/>Codex / Claude: UserPromptSubmit + SessionStart(compact)<br/>Antigravity: PreInvocation"]
    B --> C{"命中业务仓编码上下文<br/>或刚发生上下文压缩?"}
    C -- "否 / 同周期已注入" --> D["静默放行 (0 额外 Token)"]
    C -- "首次命中" --> E["按需注入对应红线卡 (同会话每端仅 1 次)"]
    C -- "压缩后重注入" --> F["重注入红线卡 + 轻量「已读规则索引」<br/>(写前按需回读，不强制全读)"]
    E --> G["Agent 编码与验证"]
    F --> G
    G --> H["事后拦截 Hook (Stop)<br/>扫描未提交 diff 或 15 分钟内 HEAD"]
    H --> I{"命中确定性硬红线?<br/>(且同 diff 未拦截过)"}
    I -- "否" --> J["正常结束回复"]
    I -- "是" --> K["拦截并报出文件:行号，要求先修复"]
    K --> G
```

### 核心特性

- **零外部依赖、跨平台 & Fail-open**：纯 Node.js（`>= 18`）内置模块，原生支持 **macOS / Linux / Windows**（兼容 Windows `cmd /c` 双引号命令、盘符/反斜杠及 `~` 8.3 短路径）；任何异常静默放行，绝不卡死正常会话。
- **通用规则和项目规则分开配置**：用一份 `config.json` 在所有匹配的仓库中检查误暂存的 `.env`，在前端项目中检查新增的 `as any`，在旧版 PHP 服务中检查不兼容的语法。
- **可视化 `rules_loaded:` 回执**：引导 Agent 在每次改完代码的回复末尾附一行 `rules_loaded:` 实读清单（列出实际加载的红线卡与仓库规则/Skill），规则是否生效肉眼可见、方便核对。
- **Code Review 四项固定结论**：预设红线卡约定仅在代码审查（PR / MR / diff）结尾输出 4 项精简结论（标「通过／有问题／未核实」并附一条依据）：是否超出需求、是否新增无依据兜底/吞错/冗余判空、是否优先复用现有逻辑、是否遵循同文件/同模块既有风格，平时写代码零打扰。
- **压缩感知重注入 + 轻量已读规则索引**：
  - 1 MB 分块流式扫描大 transcript 统计压缩次数（`compacted` / `CHECKPOINT` / `compact_boundary`）；
  - 支持压缩事件的宿主在首次续写前恢复当前会话已启用的卡片。若原生事件未送达，下一次提问可通过日志中的新标记补回。索引从最近 512 KiB 工具调用提取规则路径，按 `realpath` 去重，默认最多 8 条。
- **确定性 `Stop` 硬红线拦截**：
  - 只检查新增行（`+`），自动跳过注释行，可选跳过测试文件与字符串字面量防误报；
  - 兼容“刚 `git commit` 完工作区干净”的场景（15 分钟内自动扫 `HEAD`）；
  - 双重防死循环：识别宿主重入标记 + 相同 diff 的 SHA-256 哈希最多拦截 1 次。
- **安全增量安装器**：自动写入当前 `node` 绝对路径（规避桌面端 PATH 找不到 Volta/nvm）、自动备份并增量合并已有 `hooks.json`、支持 `--uninstall` 干净移除与 `--doctor` 状态体检。

---

## 内置适配器

| 宿主 | 事前注入事件 | 压缩事件标识 | 事后拦截事件 | 配置位置 |
| --- | --- | --- | --- | --- |
| **Codex** | `UserPromptSubmit` + `SessionStart` | `source: compact` 或日志中的 `compacted` | `Stop`（`decision: "block"`） | `~/.codex/hooks.json` |
| **Antigravity** | `PreInvocation` | `"type": "CHECKPOINT"` | `Stop`（`decision: "continue"`） | `~/.gemini/config/plugins/agent-coding-guardrails/` |
| **Claude Code** | `UserPromptSubmit` + `SessionStart` | `source: compact` 或日志中的 `compact_boundary` / `compacted` | `Stop`（`decision: "block"`） | `~/.claude/settings.json` |

[Codex](https://developers.openai.com/codex/hooks/#sessionstart) 和 [Claude Code](https://code.claude.com/docs/en/hooks-guide#re-inject-context-after-compaction) 的同步 `SessionStart` 只匹配 `compact`。[Antigravity](https://antigravity.google/docs/hooks/) 在首次看到新检查点的 `PreInvocation` 恢复。如果宿主延迟写入检查点，恢复也会相应延后。

使用 Codex 时，请在 `/hooks` 或设置中的 Hooks 页面审核新增定义。[Codex 会跳过未信任的 Hook](https://developers.openai.com/codex/hooks/#review-and-trust-hooks)。安装器不会更改你的信任设置。

**如何接入其他工具？** 保留现有的[规则配置](guardrails.config.example.json)和[规则卡](presets/)，参照[内置适配器](src/adapters/)把工具提交提示词、准备结束回复时的事件接到[共享检查逻辑](src/core.mjs)，再按工具要求返回结果。要支持压缩后恢复规则，还需识别该工具的压缩标记并读取其会话记录。

---

## 快速开始

### 方式一：命令行一键安装

按[上面的步骤](#免安装体验)克隆项目并进入目录，演示命令可以跳过。

```bash
# 选择宿主：codex | antigravity | claude | all
node src/install.mjs --target all

# 检查安装状态并跑完整测试
node src/install.mjs --doctor
npm test
```

**确认你的仓库能触发检查。** 安装 Hook 后，如果没有任何规则配置匹配仓库，包括误暂存 `.env` 在内的改动检查都不会运行。在本工具目录下执行以下命令，将示例路径换成你的项目目录或其子目录。

```bash
node src/install.mjs --doctor --repo "/path/to/shop-ui"
```

- `Stop profiles: frontend` 表示该仓库匹配前端配置。另看上方所用助手的 Hook 注册状态。
- `NO MATCH` 表示未匹配，命令退出码为 1。命令只打印适配当前 Git 根目录的 JSON 示例，不会修改配置。
- `OUT OF SCOPE` 表示 `workspaceScopePattern` 排除了该 Git 根目录，命令退出码为 1。请先确认工作区范围。

未匹配时，在输出的 `Config file`（默认 `~/.config/agent-coding-guardrails/config.json`）里为对应的 Profile 设置 `repoPathPattern`，然后重新检查。可用命令给出的精确路径，或用 `"(?:^|/)shop-ui$"` 匹配名为 `shop-ui` 的仓库。保留其他仓库需要的匹配范围。也可以[按文件识别仓库](#按文件识别仓库)，让不同目录名的项目复用同一套规则。

### 方式二：直接让你的 AI 自动安装并按你的仓库定制

把下面这句话发给 Codex / Antigravity / Claude Code：

> 读取 `https://github.com/AuroCaffe/agent-coding-guardrails` 里的 `AGENTS.md`，帮我安装到本地并按我当前的工作仓库定制 `~/.config/agent-coding-guardrails/config.json`，最后跑 `npm test` 和 `--doctor` 验证。

---

## 自定义配置说明

安装后会在 `~/.config/agent-coding-guardrails/` 生成：
- `config.json`：全局配置与多 Profile 定义（不会覆盖已有配置；也可通过环境变量 `AGENT_GUARDRAILS_CONFIG` 指定自定义路径，此时会话状态自动隔离在同级 `state/` 目录，亦可通过 `config.stateDir` 或 `AGENT_GUARDRAILS_STATE_DIR` 覆写）：
  - **`globalStopChecks`（跨语言公共拦截）**：自动作用于所有命中的仓库，开箱默认拦 `.env*` 本地密钥文件（精确放行 `.env.example` / `.env.sample` / `.env.template`）、私钥/证书文件（`id_rsa` / `id_ed25519` / `*.pem` / `*.key`）、明显硬编码密钥/私钥头以及未解决的 Git 合并冲突标记（`<<<<<<< ` / `>>>>>>> `）；
  - **`profiles[].stopChecks`（按技术栈拦截）**：前端预设默认拦 `locales/**/all.json`、`as any`、`as unknown as`、`debugger`、`@ts-nocheck`（支持 `includeComments: true`）；老 PHP 预设默认拦低版本不兼容语法与 `php -l` 语法错；
- `cards/*.md`：默认预置的 `general.md`、`typescript-frontend.md`、`php-legacy.md` 红线卡模板（支持 `~/`、`~\` 或相对 `config.json` 的路径），可按团队规范自由编辑（建议控制在 20–30 行内）。

详细字段可参考 [`guardrails.config.example.json`](guardrails.config.example.json)。

### 按文件识别仓库

在 `config.json` 现有的前端 Profile 中加入 `"detectFiles": ["tsconfig.json"]`。只要 Git 仓库根目录有这个文件，规则注入和 Stop 检查都会选用这套规则，在子目录工作也有效。仅靠提示词匹配可以注入规则卡，但不会开启 diff 检查。

- `repoPathPattern` 命中或 `detectFiles` 中任一文件存在即可匹配。填写相对 Git 根目录的具体文件路径。绝对路径、含 `..` 路径段的条目和目录会被忽略。多套规则可以同时生效。
- 如需覆盖其他 Git 仓库，可以在 `profiles` 中加入 `{ "id": "general", "fallback": true, "cardPath": "cards/general.md" }`。本次请求没有匹配常规规则时才选用兜底卡。上下文压缩后，Hook 还会恢复此前生效的常规卡和兜底卡，每张只注入一次。
- Stop 按仓库分别判断是否使用兜底规则，两种匹配都会执行 `globalStopChecks`。仅查看其他仓库的文件不会触发对该仓库的 Stop 检查。两个 Hook 都能从编辑和提交记录中识别仓库，配置 `workspaceScopePattern` 可将范围限定在匹配的 Git 根目录内。

### 拆分规则配置

默认用户配置会自动读取 `~/.config/agent-coding-guardrails/profiles.d/*.json`。例如，可以把上面的兜底配置保存为该目录中的 `90-general.json`。

**使用自定义配置时**，如需继续读取同级附加目录，请在主配置里显式设置 `"profilesDir": "profiles.d"`。只指定你信任的目录，也可以使用绝对路径。附加目录和规则卡的相对路径都从主配置所在目录算起。

主文件需保留 `profiles` 数组，可以为空。每个附加文件可写一个 Profile，或写一个包含 `profiles` 数组的对象。主配置优先，随后按文件名顺序读取非隐藏的 JSON 文件。程序会跳过重复 ID、不可读条目和含无效正则的附加 Profile。运行 `node src/install.mjs --doctor` 可查看相关文件名和错误字段。

### 如何补充你自己的规则？

- **补充确定性硬拦截（`Stop` Hook）**：
  - **跨语言/跨仓库通用**（如禁暂存自定义密钥文件、禁硬编码前缀）：加到 `~/.config/agent-coding-guardrails/config.json` 顶层的 `globalStopChecks`；
  - **按仓库/技术栈生效**（如禁改 `*.pb.go` / 生成产物、禁新增 `FOR UPDATE`、`console.log(`、`eslint-disable` 等）：加到对应 `profiles[].stopChecks`（匹配注释中的指令时加 `"includeComments": true`）；
  - **选规则原则**：只放靠文件名或新增行正则就能 100% 确定判错的项，避免误报。
- **补充语义/风格类红线**（如组件复用、分层约定、发布规范）：直接编辑 `~/.config/agent-coding-guardrails/cards/*.md`（建议控制在 20–30 行内，写清最痛禁令 + 完整规范文档入口）。
- **新增其他语言 Profile（Python / Go / Java 等）**：在 `config.json` 的 `profiles[]` 中追加一项并指向新卡片，修改后运行 `node src/install.mjs --doctor` 确认配置与卡片路径均为 `OK`。

---

## 升级方式

在原检出目录重新运行安装器才能注册压缩事件，无需先卸载。示例仅升级 Codex。使用其他宿主时将 `codex` 换成 `claude` 或 `antigravity`，需要全部三个宿主时再用 `all`。

```bash
cd agent-coding-guardrails
git pull --ff-only
node src/install.mjs --target codex
node src/install.mjs --doctor
npm test
```

升级保留已有 `config.json`、`profiles.d/`、定制卡片和其他 Hook。安装后保留检出目录，注册命令会从这里调用脚本。详见[更新日志](CHANGELOG.md)。

`--doctor` 显示 `PARTIAL` 时按提示核对缺少的事件。`INSTALLED` 仅代表已注册。审核后，在已经注入过规则卡的会话里触发压缩，确认第一条续写请求包含一份完整卡片，再提问一次应无重复注入。

---

## 卸载

仅移除本工具注册的 Hook 条目/插件目录，完整保留你原有的其他 Hook 与自定义配置文件：

```bash
node src/install.mjs --target all --uninstall
```

## License

[MIT](LICENSE)
