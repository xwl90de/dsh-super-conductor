# dsh-super-conductor

**Group chats, reusable Bots, and external CLI dispatch inside DeepSeek Harness.**

[简体中文](docs/lang/README_ZH.md) · [Install](#install-in-dsh) · [Interface language](#interface-language) · [Navigate Commander](#navigate-commander) · [CLI dispatch](#dispatch-to-external-clis)

[![CI](https://github.com/xwl90de/dsh-super-conductor/actions/workflows/ci.yml/badge.svg)](https://github.com/xwl90de/dsh-super-conductor/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Three-column DSH workspace with the native sidebar, the Commander column, and a group conversation](docs/images/group-chat.png)

Commander sits between DSH's session list and the native conversation. Use the native composer to send attachments, reference files or sessions, and use Skills. The screenshots show a demo workspace in Chinese.

## What's new

- **v0.8.8** — Delete and restore groups, and appoint CLI Bots as group supervisors. Group rows and group settings now have a delete action; deleted groups move to **Recently deleted** at the bottom of the Groups list and can be restored later while member Bots are kept. A CLI Bot can now serve as the group supervisor and replies directly to unmentioned messages; model supervisors keep parallel delegation and summaries.
- **v0.8.7** — Delete CLI connections and Bots: connections still bound to a Bot are protected, and deleting a Bot removes it from every group and direct chat while keeping group supervisors safe. CLI Bots for Codex, Claude Code and WorkBuddy AI now offer a model and reasoning effort read automatically from the local CLI configuration; CLI connections can store defaults and Bots can override them.
- **v0.8.6** — WorkBuddy AI (international) support: Commander detects the CLI bundled with the desktop app, opens the default browser for a one-time sign-in when needed, and keeps its CLI login isolated from the desktop app. CLI connections and Bots also gain a credit-spending policy (Allow / Deny): Allow lets every session of that Bot use credit-spending Skills and generation tools automatically, Deny rejects them automatically, and neither shows a confirmation card.
- **v0.8.5** — Codex dispatch works in any directory: the task template now passes `--skip-git-repo-check`, so non-git or untrusted working directories no longer fail with an exit-code 1 error, including model overrides and resumed Bot sessions.
- **v0.8.4** — Check for updates and install a verified GitHub release from Commander. DSH determines whether you need to reload the interface or restart.
- **v0.8.3** — Codex and Claude Code Bots resume separate sessions in each chat, accept tasks over stdin and show live progress. Windows can now launch more npm-installed CLIs. All 12 CLI definitions share one configuration.
- **v0.8.2** — Compatibility fixes: Commander now loads on DSH 0.2.2-rc.5 and other hosts that do not provide the `connection.authentication` service, and on Windows it detects and launches the native `codex.exe` behind npm's `codex.cmd` shim so Codex availability checks and dispatch work.
- **v0.8.1** — Update reminder: on startup, Commander checks npm and GitHub Releases for a newer version and shows a banner in the Commander sidebar. Choose **Update** to view release notes and the upgrade command, **Later** to dismiss it for this session, or **Skip this version** to ignore that release.

## Install in DSH

**Upgrade to 0.8.8 or later** for deleting and restoring groups, CLI Bots as group supervisors, deleting CLI connections and Bots, automatic CLI model and reasoning-effort options, WorkBuddy AI support with automatic browser sign-in and the credit-spending policy, CLI session continuity, DSH 0.2.2-rc.5 compatibility, Windows Codex detection, Codex dispatch in any working directory, DSH access checks on all Commander HTTP routes, and the update reminder. Verify the installed version in Plugins. See [GitHub Releases](https://github.com/xwl90de/dsh-super-conductor/releases) for packaged builds.

1. In DSH, open **插件** (Plugins) → **已安装** (Installed) → **添加插件** (Add plugin).
2. Enter `https://github.com/xwl90de/dsh-super-conductor` as the source and install it.
3. Restart DSH if prompted, then open **Dispatch Center** (**调度中心**) in the left sidebar.

The CLI equivalent installs the bundle into the desktop profile:

```sh
dsh plugin --profile desktop add github:xwl90de/dsh-super-conductor
```

The native group-chat integration was tested with DSH 0.2.3-alpha.2. All `/conductor` routes require DSH host admission through `connection.admit` and an owner session. The panel denies access if verification is unavailable.

## Update from Commander

From 0.8.4 onwards, select **↻** beside Commander to check for updates. The sidebar checks GitHub Releases when opened and every six hours while open. Automatic installation is off by default. Enable it in the update dialog on a trusted device. Updates use the DSH plugin manager and wait for a later check if Commander is busy.

The first update of an unpinned GitHub installation requires confirmation. DSH removes the old copy and installs the release commit. If installation fails, Commander attempts to reinstall the commit from the original lockfile. If the rollback commit cannot be determined or the host lacks the required API, use DSH Plugins. Follow the reload or restart prompt after installation.

## Interface language

In DSH, open **Settings → General → Language** and choose **English** or **中文**. Commander switches with DSH, including group setup, Bot profiles, the mention picker, CLI connections, and delivery controls. Group names, Bot names, and conversation history remain in their original language.

## Navigate Commander

- Select **Commander · Chats & Bots** in the left sidebar to open the current or most recently active group. Start with **+** at the top of the middle column to create a Bot or group.
- Switch between **Groups**, **Bots**, and **Fleet** without leaving the conversation. The **Fleet** list automatically checks local CLIs and shows whether each one is detected on this machine; select **Check again** to re-run detection. Select **Pending** to see groups with questions, failed deliveries to retry, or suggested preferences to review. Select it again to show all groups.
- Select a group to open it, select the trash icon beside a group to delete it, a Bot to chat privately, or the pencil icon to edit a Bot in **Bots**. Ordinary DSH sessions hide the Commander column and restore the model picker.

## Create Bots and start a group

1. Open **Bots → Create Bot**. Choose a DSH model or a saved CLI connection, then set a nickname, role, and avatar. Model Bots let you pick a model and its reasoning effort from the DSH catalog. CLI Bots for Codex, Claude Code and WorkBuddy AI also offer an optional model and reasoning effort; the choices are read automatically from the CLI's local configuration (for example Codex's `config.toml` and `models_cache.json`, or WorkBuddy AI's `~/.codebuddy/local_storage` catalog) and fall back to the connection defaults. A model Bot's display name combines its nickname and model, such as **小审-DeepSeek V4 Pro**. If the model list fails to load, choose **Reload models**. Your edits and saved binding stay intact.
2. Choose **+ → Create group** in the middle column. Select members, confirm the supervisor (a model Bot or a CLI Bot), and link a workspace if needed. Select **Create and open** to go straight into the new conversation. A Bot can join multiple groups.
3. Use the new group's starter guide or send your own task. Without a Bot mention, the supervisor replies: a model supervisor can delegate in parallel, wait for results, and summarize them; a CLI supervisor replies to unmentioned messages directly without model delegation. Type `@` to address one or more Bots, or choose **Everyone**. Select the recipients in the composer to add a mention to the draft. Bot direct chats display the Bot's model or CLI connection. Ordinary DSH sessions keep the model picker.
4. Open the avatar stack in the chat header to manage members, review assignments and delivery failures, or change group settings. Click a message avatar to mention that Bot or start a direct chat.

![The group-member picker opens above the DSH composer when typing an @ mention](docs/images/group-mention.png)

### Questions and delivery retries

When a model Bot asks for clarification during a task, answer in the question card next to the group composer. The Bot resumes that task with your answer.

If a delivery stalls or times out, open **View delivery and retry**, then click **Retry failed deliveries**. Available partial output stays with the failed result. The retry targets failed deliveries in the latest eligible round.

### Group details and history

The Commander column stays in place while group details open on the right. The **Assignments** tab shows each assignment, its status, and the Bot's result. In **Settings** you can rename the group, change the supervisor, link a workspace, edit group rules, or delete the group; deleting moves the group chat to **Recently deleted** at the bottom of the Groups list while keeping member Bots, and it can be restored from there.

![The group details view displays completed assignments while the Commander column remains visible](docs/images/group-details.png)

Groups linked to the same workspace can share its saved project rules, which take precedence over general Bot preferences. Each group and direct chat has its own history. A Bot's general preferences can be edited in its profile. When a Bot suggests a new preference from a group conversation, you decide whether to save it for reuse.

The model picker shows the model’s logo, the provider logo, or an initial. Bot profiles and chat messages use round character portraits. In **Change avatar**, choose a model portrait, a classic crew portrait, or an uploaded image. **Follow model** or **Follow CLI** restores automatic selection. Your personal choice stays separate from the model picker. See the [portrait sources and usage terms](assets/models/NOTICE.md).

Use **Groups → Legacy groups to upgrade** to migrate an old group. Its original messages and task cards are available under **Group details → Archived group history**.

## Dispatch to external CLIs

### Add a CLI Bot to a group

Open **CLI connections** at the bottom of the middle column or choose a CLI in **Fleet**. Add and check a local CLI connection, with an optional absolute executable path and a 30-, 60-, or 120-minute default. Several Bots can share one connection. Sign-in and tool permissions are managed by the CLI. For Codex, Claude Code and WorkBuddy AI, connections can also store a default model and reasoning effort, read automatically from the CLI's local configuration.

Select **Create CLI Bot** on a saved connection to preselect it. Add it as a group member and choose a model Bot or a CLI Bot as the supervisor. A model supervisor can delegate in parallel and summarize results; a CLI supervisor replies to unmentioned messages directly. You can mention the CLI Bot directly or have the supervisor delegate and summarize its result. CLI Bots accept text tasks, including paths to files in the group's workspace. Each dispatch uses context from the current conversation, applicable project rules, and the Bot's general preferences.

Codex and Claude Code keep a separate native session for each Bot in each group or direct chat. Sessions resume after restart. Tasks go through stdin. Progress messages show thinking status, tool calls and file changes, followed by the final answer. Other CLIs continue to receive conversation context as text.

### Dispatch a separate task

Open **Fleet → Fleet activity** to see which CLIs DSH can find and follow runs started through `conductor_dispatch`. **Connect** and **Dispatch** open editable DSH drafts. Review the workspace and task before sending.

The bundle supports Codex, Claude Code, TraeCode, OpenCode, Gemini CLI, Cursor CLI, Kimi CLI, Qwen Code, Copilot CLI, WorkBuddy, WorkBuddy AI, Grok CLI, and Oh My Pi (`omp`). Install and sign in to the tools you plan to use. Detecting an executable only confirms that DSH can find it. Runs use the target CLI account's quota. WorkBuddy AI automatically detects the CLI bundled with the installed WorkBuddy AI desktop app (international edition), so no PATH setup is needed; when that CLI needs a login, Commander opens the default browser for a one-time sign-in. [Oh My Pi installation](https://github.com/can1357/oh-my-pi#install)

Each dispatch defaults to **30 minutes**. For a long task, choose **60** or **120 minutes** in the Dispatch dialog, or pass `timeoutMinutes: 60` or `timeoutMinutes: 120` directly to `conductor_dispatch`. If the task times out, the tool returns the error along with bounded excerpts of stdout and stderr already received.

The fleet log shows recent runs and lets you inspect results or stop a running task. Completed-run summaries, the last 4,000 characters per stream for timed-out runs, and the retention setting are saved locally. The standalone Skill below writes results to its calling session.

### Use the standalone Skill

Copy the Skill into the project or global DSH skills directory. It uses Python's standard library.

```sh
mkdir -p .dsh/skills/conductor
cp -R skills/conductor/. .dsh/skills/conductor/
```

In a DSH conversation, try “Ask Codex to review this README.” From the terminal, you can check CLI availability with `doctor` and preview a dispatch with `--dry-run`.

```sh
python3 skills/conductor/scripts/dispatch.py doctor
python3 skills/conductor/scripts/dispatch.py --dry-run codex "Review this README for clarity."
python3 skills/conductor/scripts/dispatch.py --timeout-minutes 60 omp "Review this README for clarity."
```

The target CLI receives the task and a working directory. Include the relevant context, files, and acceptance criteria in the prompt.

<details>
<summary>Workspace, model, and Windows settings</summary>

- The bundle uses the active session's workspace first and falls back to `CONDUCTOR_CWD` when needed. The standalone script uses `CONDUCTOR_CWD` when set.
- Set `CONDUCTOR_CODEX_MODEL` to override the Codex model. See the [Skill reference](skills/conductor/SKILL.md) for configuration details.
- On Windows, standard npm shims are resolved to native executables or Node.js scripts. For custom batch wrappers, configure a native executable.

</details>

## Data and verification

Group settings and history are stored by your DSH instance. Messages and attachments sent to a Bot use its configured model connection. Tasks sent to external CLIs go to those tools and their providers. Avoid including credentials in messages or dispatch prompts.

Edit CLI definitions in `skills/conductor/scripts/dispatch.json`. Keep that file beside `dispatch.py` when copying the standalone Skill. After changing the definitions or `conductor-dispatch.js`, run `npm run build:dynamic` to refresh the standalone plugin. Tests check that the generated file matches its sources.

```sh
npm test
python3 -m unittest discover -s tests
```

Group chat borrows patterns and utilities from [DS-Bot](vendor/ds-bot/ORIGIN.md). The fleet uses [character art generated for this project](assets/crew-atlas.webp). The project is under the [MIT License](LICENSE).
