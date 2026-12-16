# dsh-super-conductor · 大肥鱼指挥官

**在 DeepSeek Harness 里建群、管理 Bot，也可以派任务给外部 CLI。**

[English](../../README.md) · [安装](#在-dsh-中安装) · [界面语言](#界面语言) · [指挥官导航](#指挥官导航) · [外部-cli-派遣](#外部-cli-派遣)

[![CI](https://github.com/xwl90de/dsh-super-conductor/actions/workflows/ci.yml/badge.svg)](https://github.com/xwl90de/dsh-super-conductor/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)

![DSH 群聊三栏，左侧是工作区和原生会话，中间是指挥官，右侧是群聊消息和原生发送栏](../images/group-chat.png)

左边是 DSH 工作区和会话列表，中间是指挥官，右边直接聊天。图片、文件和会话引用、Skill 都可以通过 DSH 原生发送栏使用。配图使用演示工作区。

## 更新内容

- **v0.8.8** — 新增删除与恢复群聊，并支持指认 CLI 连接的 Bot 为群主管：群聊行与群详情「设置」可删除群聊，删除后移到「最近删除」并可随时恢复，成员 Bot 保留；CLI 主管会直接回复未点名的群消息，模型主管仍可并行派工与汇总。
- **v0.8.7** — 新增删除 CLI 连接与删除 Bot：仍被 Bot 绑定的连接不可删除；删除 Bot 会自动移出所有群聊并清理私聊，群主管受保护。Codex、Claude Code 与 WorkBuddy AI 的 CLI Bot 创建时可选模型和推理强度，选项从本机 CLI 配置自动读取；CLI 连接可保存默认值，Bot 可单独覆盖。
- **v0.8.6** — 新增 WorkBuddy AI（国际版）支持：自动探测桌面版内置 CLI，需要登录时自动用默认浏览器完成一次授权，CLI 登录态与桌面版隔离；CLI 连接和 Bot 新增「消耗积分」策略（同意 / 不同意），同意后该 Bot 的所有会话自动允许消耗积分的技能与生成工具，不同意则自动拒绝，均不弹确认卡片。
- **v0.8.5** — 修复 Codex 在非受信任目录投递失败：派活模板自带 `--skip-git-repo-check`，非 git 或未受信任的工作目录不再报退出码 1，模型覆盖与 Bot 续聊同样适用。
- **v0.8.4** — 指挥官支持在侧栏检查并安装 GitHub 正式版，根据 DSH 返回的应用状态提示重新加载界面或重启。
- **v0.8.3** — Codex 和 Claude Code Bot 按群聊和私聊分别续聊，通过标准输入接收任务，并实时显示工具调用和文件变更。Windows 支持更多 npm 安装的 CLI，12 个 CLI 共用一份配置。
- **v0.8.2** — 兼容性修复：在 DSH 0.2.2-rc.5 等未提供 `connection.authentication` 服务的旧宿主上也能正常注册并加载指挥官；Windows 下自动识别并启动 npm `codex.cmd` shim 背后的原生 `codex.exe`，Codex 检测与派活均可正常使用。
- **v0.8.1** — 新增更新提醒功能：启动时比对 npm 与 GitHub Releases 的最新版本，在指挥官侧栏顶部提示新版本。可选择「更新」查看更新说明与升级命令、「稍后」本次会话不再提示，或「跳过此版本」忽略该版本。

## 在 DSH 中安装

**请升级到 0.8.8 或更高版本**，以使用删除与恢复群聊、CLI Bot 担任群主管、删除 CLI 连接与 Bot、CLI 模型与推理强度自动读取、WorkBuddy AI 自动登录与积分消耗授权、CLI 续聊功能、兼容 DSH 0.2.2-rc.5、在 Windows 上检测 Codex、在任意工作目录派遣 Codex，并由 DSH 校验指挥官所有 HTTP 路由的访问权限及使用更新提醒。安装后可在「插件」中核对版本。[GitHub 发布页](https://github.com/xwl90de/dsh-super-conductor/releases)

1. 在 DSH 左栏打开「插件」，进入「已安装」，点击「添加插件」。
2. 输入 `https://github.com/xwl90de/dsh-super-conductor`，点「安装」。
3. 如有提示，重启 DSH，再从左栏打开「**调度中心**」。

命令行也可以把插件装到桌面配置。

```sh
dsh plugin --profile desktop add github:xwl90de/dsh-super-conductor
```

原生群聊已在 DSH 0.2.3-alpha.2 上验证。所有 `/conductor` 路由均通过 DSH 宿主的 `connection.admit` 校验请求，且仅允许所有者会话访问。鉴权不可用时，面板会拒绝访问。

## 在指挥官内更新

从 0.8.4 起，点击指挥官标题旁的 **↻** 可手动检查更新。打开侧栏时会检查 GitHub 正式版，保持打开期间每 6 小时再检查一次。自动安装默认关闭，可在更新弹窗中为可信设备开启。更新通过 DSH 插件管理接口执行，指挥官任务运行时会暂缓，稍后可手动重试或等待下次检查。

未固定提交的 GitHub 安装首次更新需要确认迁移。DSH 会先移除旧版，再安装正式版对应的提交。若安装失败，指挥官会尝试用锁文件记录的原提交恢复。无法确定原提交或宿主缺少所需接口时，请使用 DSH 插件管理。安装后根据提示重新加载界面或重启 DSH。

## 界面语言

在 DSH 打开「设置 → 通用设置 → 语言」，选择「中文」或「English」。指挥官的建群流程、Bot 资料、提及浮窗、CLI 连接和投递操作会随 DSH 一起切换。群名、Bot 名称和聊天记录仍按原文显示。

## 指挥官导航

- 点左栏「调度中心」，右侧会打开当前群或最近有活动的群。第一次使用时，点中栏顶部的「＋」创建 Bot 或群聊。
- 在中栏切换「群聊」「Bot」「舰队」时，右侧对话保留。「舰队」列表会自动检测本机 CLI 并显示每个 CLI 是否已检测到，点「重新检测」可再次探测。点「待处理」只看有提问、投递待重试或偏好建议待确认的群，再点一次恢复全部。
- 点群名打开群聊，点群名右侧的垃圾桶图标可删除群聊；点 Bot 名称打开私聊，点铅笔图标编辑资料。切到普通 DSH 会话时，中栏自动收起，发送栏恢复模型选择。

## 创建 Bot 和群聊

1. 打开「Bot → 创建 Bot」，选择 DSH 模型或已保存的 CLI 连接，填写昵称和分工，也可以更换头像。模型 Bot 会自动读取 DSH 模型目录，并可选择模型和推理强度。Codex、Claude Code 和 WorkBuddy AI 的 CLI Bot 还可以选择模型和推理强度，选项会从 CLI 本地配置自动读取（例如 Codex 的 `config.toml` 和 `models_cache.json`，或 WorkBuddy AI 的 `~/.codebuddy/local_storage` 模型目录），未选择时跟随连接默认值。模型 Bot 的显示名由昵称和模型名组成，例如「小审-DeepSeek V4 Pro」。如果模型列表加载失败，点「重新加载模型」。重试会保留已填写的内容和原有绑定。
2. 在中栏点「＋ → 创建群聊」，挑选成员、确认主管（模型 Bot 或 CLI Bot 均可），可按需关联工作区。点「创建并打开」会直接进入新群。同一只 Bot 可以加入多个群。
3. 新群有上手指南，也可以直接发任务。不点名时由主管接手：模型主管可以并行派工，等成员交回结果后汇总；CLI 主管会直接回复群消息，不经过模型派工。输入 `@` 可以点名一位或多位 Bot，也可以选「所有人」。也可以点击发送栏的回复对象，把成员提及插入草稿。Bot 私聊显示绑定的模型或 CLI，普通 DSH 会话照常选模型。
4. 点聊天标题旁的头像组，管理成员、查看分工和失败投递、调整群设置。点消息旁边的头像，可以提及这只 Bot 或和它单独对话。

![在 DSH 原生发送栏输入 @ 后，成员候选浮窗贴着发送栏打开](../images/group-mention.png)

### 群内提问与失败重试

模型 Bot 在任务中需要你确认时，会在群聊发送栏旁显示问题卡片。提交答案后，同一只 Bot 会继续这项任务。

投递停滞或超时后，可以打开「查看投递与重试」，点击「重试失败投递」。已收到的部分输出会随失败结果保留。重试会处理最近一个仍可重试轮次中的失败投递。

### 群详情与历史

群详情在右侧打开，中栏继续显示群聊和 Bot。「分工」里可以查看每项任务的状态和交回结果。「设置」里可以修改群名、更换主管、关联工作区、编辑群规则或删除群聊；删除后群聊会移到「群聊」列表底部的「最近删除」，成员 Bot 会保留，可随时点「恢复」找回。

![群详情的分工页展示两项已交回任务，中间的指挥官栏仍然可见](../images/group-details.png)

同一工作区内的群可以共享明确保存的项目规则，项目规则优先于 Bot 的通用偏好。群聊与私聊分别保留自己的历史。Bot 的通用偏好可以手动编辑。Bot 从群聊提出新偏好时，由你确认是否同步。

模型选择框和列表优先显示模型图标，缺失时使用连接方图标或首字。Bot 资料和消息使用圆形角色头像。在「更换头像」中可以选择模型头像、经典头像，或上传自己的图片。手选头像只影响这只 Bot，不会改变模型列表。点「跟随模型」或「跟随 CLI」可恢复自动匹配。[头像来源与使用条件](../../assets/models/NOTICE.md)

已有旧群可以从「群聊 → 待升级的旧群」迁移。原消息和任务卡可以在「群详情」里的「旧群记录」查看。

## 外部 CLI 派遣

### 让 CLI 加入群聊

点中栏底部的「CLI 连接」，或在「舰队」里选一个 CLI，添加连接并检测。可以留空可执行路径让 DSH 从 PATH 查找，也可以填写绝对路径。连接可设定 30、60 或 120 分钟的默认时限，由多个 Bot 共用。CLI 登录和工具权限由各自的程序管理。Codex、Claude Code 和 WorkBuddy AI 连接还可以设置默认模型和推理强度，选项会从 CLI 本地配置自动读取。

在已保存的连接下点「创建 CLI Bot」，会自动选中该连接。创建后即可加入群聊。群主管可以由模型 Bot 或 CLI Bot 担任：模型主管可以并行派工并在收到结果后汇总；CLI 主管会直接回复未点名的群消息。你可以 `@` CLI Bot，也可以让主管派工，CLI 回执会出现在群里，主管收到结果后再汇总。CLI Bot 支持文字任务。需要处理工作区文件时，可以在任务中提供路径。

CLI Bot 的私聊、不同群的消息和分工分别保留。派工只带入当前会话的相关文字、适用的项目规则和 Bot 的通用偏好。

Codex 和 Claude Code 按会话和 Bot 分别保存原生会话 ID，重启后可继续对话。任务通过标准输入传递。聊天中会显示思考状态、工具调用、文件变更和最终答复。其他 CLI 继续使用文字上下文。

### 单独派遣

打开「舰队 → 派工记录」，可查看本机能找到哪些 CLI，以及通过 `conductor_dispatch` 发出的任务进度。「连接」和「派遣」会打开一条可编辑的 DSH 草稿，核对工作区和任务后再发送。

支持 Codex、Claude Code、TraeCode、OpenCode、Gemini CLI、Cursor CLI、Kimi CLI、Qwen Code、Copilot CLI、WorkBuddy、WorkBuddy AI、Grok CLI 和 Oh My Pi（`omp`）。使用哪个 CLI，就安装并登录哪个。舰队页能检测可执行程序，登录状态由各 CLI 自己管理，任务消耗目标 CLI 的账号额度。WorkBuddy AI 会自动探测已安装的 WorkBuddy AI 桌面版（国际版）内置 CLI，无需配置 PATH；该 CLI 未登录时会自动弹出默认浏览器完成一次登录。[Oh My Pi 安装说明](https://github.com/can1357/oh-my-pi#install)

单次派遣默认 **30 分钟**。长任务可以在「派遣」窗口选择 **60** 或 **120 分钟**，也可以给 `conductor_dispatch` 传入 `timeoutMinutes: 60` 或 `timeoutMinutes: 120`。超时回执会附上已收到的标准输出和错误输出摘录。

航海日志可以查看最近的任务回执，也能终止正在跑的任务。完成摘要、保留设置，以及超时任务的两路输出尾部（每路最多 4,000 字符）存放在本机。下面的独立 Skill 会把结果交回调用它的会话。

### 单独使用 Skill

把 Skill 复制到项目的 DSH 技能目录，也可以放进全局的 `~/.dsh/skills/`。脚本仅使用 Python 标准库。

```sh
mkdir -p .dsh/skills/conductor
cp -R skills/conductor/. .dsh/skills/conductor/
```

安装后，可以在 DSH 里说「让 Codex 检查一下这份 README 是否容易上手」。从终端使用时，`doctor` 检查本机 CLI，`--dry-run` 预览派发命令。

```sh
python3 skills/conductor/scripts/dispatch.py doctor
python3 skills/conductor/scripts/dispatch.py --dry-run codex "检查这份 README 是否容易上手"
python3 skills/conductor/scripts/dispatch.py --timeout-minutes 60 omp "检查这份 README 是否容易上手"
```

外部 CLI 能看到派发时指定的任务和工作区。派工时把目标、相关文件和验收条件写清楚。

<details>
<summary>工作目录、模型与 Windows 配置</summary>

- 插件优先使用当前会话的工作区，取不到时读取 `CONDUCTOR_CWD`。单独运行脚本时，可用这个变量指定工作目录。
- 可用 `CONDUCTOR_CODEX_MODEL` 指定 Codex 模型。配置方式见 [Skill 说明](../../skills/conductor/SKILL.md)。
- Windows 上会自动解析标准 npm 启动脚本，直接运行原生程序或通过 Node.js 启动脚本。自定义批处理请改配原生可执行文件。

</details>

## 数据与验证

群设置和历史由你的 DSH 实例保存。发给 Bot 的消息和附件会走该 Bot 配置的模型连接；派给外部 CLI 的任务会交给相应的 CLI 和服务商。发消息或派任务时请避免附带密钥。

CLI 定义统一维护在 `skills/conductor/scripts/dispatch.json`。单独复制 Skill 时，请将此文件与 `dispatch.py` 放在同一目录。修改定义或 `conductor-dispatch.js` 后，运行 `npm run build:dynamic` 重新生成动态插件。测试会检查生成文件是否同步。

```sh
npm test
python3 -m unittest discover -s tests
```

群聊交互参考了 [DS-Bot](../../vendor/ds-bot/ORIGIN.md)，并复用了部分工具代码。舰队使用 [为本项目生成的角色头像](../../assets/crew-atlas.webp)。项目采用 [MIT 协议](../../LICENSE)。
