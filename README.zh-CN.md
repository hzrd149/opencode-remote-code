# Remote Code

[English](README.md)

通过 SSH 使用 OpenCode 操作远程机器。插件将 `shell`、`glob`、`grep`、
`read`、`write`、`edit` 和 `patch` 指向远端：命令通过 SSH 执行，文件工具
通过 SFTP 操作。远端无需安装 Agent。

**在 OpenCode 全局配置中安装一次，即可用 `/remote connect` 将当前会话切换到 SSH。**
其他会话仍使用本地工具；用 `/remote disconnect` 切回本地。

## 环境要求

- OpenCode 2.2.7+（需要 V2 指令来源元数据），兼容 [package.json](package.json) 中的 `@opencode/plugin` 版本。
- 插件的 Node 运行环境及测试需要 Node.js 20+。
- 远端提供 SSH、SFTP 和 POSIX shell；Windows 远端需 OpenSSH for Windows
  和 PowerShell 5.1/7。远端无需 Node.js、Python、Git 或 ripgrep。

## 快速开始：全局安装，按会话连接

### 1. 构建插件

该 scoped npm 包尚未发布。使用 `package.json` 固定的 pnpm 版本构建本地源码：

```sh
git clone https://github.com/hzrd149/opencode-remote-code.git
cd opencode-remote-code
pnpm install --frozen-lockfile
pnpm run build
```

### 2. 全局启用

在 **`~/.config/opencode/opencode.jsonc`** 中的 `plugins` 添加以下条目
（设置了 `XDG_CONFIG_HOME` 时使用 `$XDG_CONFIG_HOME/opencode/opencode.jsonc`）。
将路径替换为已构建源码的绝对路径，并保留其他配置：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-remote-code",
      "options": { "runtime": true }
    }
  ]
}
```

这样即可在各个项目中使用 `/remote`。会话初始使用本地工具，连接前不会建立 SSH。
此全局运行时配置不要设置 `ssh`、`host` 或 `activateIn`。
OpenCode 会自动重新加载配置变更，必要时使用 `/reload`。

### 3. 将当前会话切换到 SSH

在通常的项目目录打开 OpenCode，或使用已有会话，输入：

```text
/remote connect server.example
/remote status
```

连接后，**当前会话**的文件和 shell 工具在远端执行。用户名默认为运行 OpenCode
服务的本地操作系统用户，工作目录默认为通过 SFTP 获取的远端登录主目录。
其他会话不受影响。若需指定用户和项目，先断开再连接：

```text
/remote disconnect
/remote connect alice@server.example --workdir /srv/project --key ~/.ssh/id_ed25519
```

用 `/remote disconnect` 切回本地工具；用 `/remote reconnect` 重新连接上次的目标。
更换目标时先断开。主机可以是 `~/.ssh/config` 中的别名（包括 `ProxyJump`）。
Windows 目标的工作目录可使用 `C:/Users/alice/project`。省略 `--key` 时使用
OpenCode 服务可访问的 SSH agent。全部参数见[连接参数](docs/usage.md#connection-arguments)。

**服务器的主机密钥必须事先受信任**：先用 `ssh` 连接一次，或将 `ssh-keyscan`
的输出追加到 `~/.ssh/known_hosts`（见[主机密钥验证](docs/configuration.md#host-key-verification)）。

发布后可将同一全局配置中的本地 `package` 路径替换为 `@hzrd149/opencode-remote-code`，
保留 `"options": { "runtime": true }`。

终端界面会在侧边栏和输入框旁显示远端目标、连接状态和错误；本地会话不显示。
见[连接状态](docs/usage.md#connection-status-in-the-terminal-ui)。

## 重要行为

### 从终端连接

使用上述全局运行时配置后，也可以在打开 OpenCode 界面之前连接：

```sh
node /absolute/path/to/opencode-remote-code/dist/cli-main.js alice@server.example --workdir /srv/project
```

安装后的命令名为 `remote-opencode`。它捕获终端的 `SSH_AUTH_SOCK`（Windows 上未设置时
使用 OpenSSH agent 管道），创建稳定的本地会话目录，通过类型化 RPC 连接并附加到该会话。
它接受 `/remote connect` 的参数（`--platform`/`--shell` 除外），另支持 `--session ID`。

### 预期行为

- **运行时模式按会话切换。** 若需固定目标，可省略 `runtime` 并在插件选项中配置
  `ssh`/`host`。该模式下 `activateIn` 将激活范围限制为匹配的本地会话目录；省略时
  固定目标在所有目录生效。见[配置参考](docs/configuration.md)。
- **失败即关闭。** 连接失败、重启后恢复、被 fork 或移动的远程会话会阻止 shell 和
  文件工具，直到执行 `/remote reconnect` 或 `/remote disconnect`；不会静默切回本地工具。
- **安全的 SSH 默认值。** 验证主机密钥（`StrictHostKeyChecking=yes`），读取
  `~/.ssh/config`，支持 ProxyJump/ProxyCommand，拒绝 agent 转发。认证依次使用 `key`
  （可选 `passphrase`）、`password` 或本地 SSH agent。密码和私钥口令只能放在插件选项或
  [运行时 RPC](docs/usage.md#runtime-rpc) 中，不能放入聊天或命令文本。
- **直接且原子化。** 所有工具共用一条多路复用的 SSH 连接。文件工具通过 SFTP 直接读写，
  不保留本地副本；写入先写临时文件再重命名到位。patch 的删除块会删除文件。
- **权限。** 每个工具都像对应的原生工具一样请求 OpenCode 权限，远程工作区之外的路径
  还会请求 `external_directory`。
- **Agent 工具。** `remote_subagent` 在远程主机上运行调试子 agent（默认只读）；
  `remote_connect` 和 `remote_disconnect` 让模型切换当前会话（各有独立的权限动作），
  `remote_status` 报告当前状态。已连接会话的原生子 agent 共用其连接。
- `workdir` 是**远程**路径，默认是 SSH 用户的主目录；相对路径和 `~` 均相对于该目录
  解析。Windows 绝对路径必须带盘符。
- 不支持远程 LSP；SFTP 搜索可能比服务器上的 ripgrep 慢。远程命令没有终端：
  请使用有界命令，例如 `journalctl --no-pager -n 200`。

## 文档

### 远程指令

保留 OpenCode 模型提示词、自定义 agent、skills、Code Mode、MCP 指引和会话指令。
插件将 `core/environment` 替换为远程操作系统/shell/工作区信息，将 `core/instructions`
替换为启动时读取的远程根目录 `AGENTS.md`，并标注为不受信任的远程内容
（`remoteAgentsMd: false` 可禁用）。这会替换整个已发现文件来源，包括本地全局及配置的
指令文件；通用规则可放入自定义 agent 指令。不会自动发现远程子目录指令。
generate/compaction 请求含有这些来源时也会同样修改，title 请求不受影响。
历史记录不变，可能仍包含旧的本地指令更新；远程上下文会明确区分。不内置模型提示词模板。

以下参考文档使用英文维护：

- [配置参考](docs/configuration.md)：选项、SSH 语法、路径和搜索限制。
- [使用与故障排查](docs/usage.md)：`/remote` 命令、agent 工具、运行时 RPC、启动器、
  工具行为及限制。
- [测试指南](test/README.md)：测试命令、覆盖范围和平台要求。
- [更新日志](CHANGELOG.md)：Fork 以来的变更及 npm 发布说明。

## 开发

通过 `nvm use` 选择默认开发 Node 版本，使用 `package.json` 固定的 pnpm 版本。
在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run lint
MOCK_SSH_BASH=/bin/bash pnpm test --dialect=posix
```

测试通过 Node + `tsx` 运行；Windows 集成测试需要 Windows 和 PowerShell。
平台要求与运行选项见[测试指南](test/README.md)。

运行 `pnpm dev` 会构建插件，并打开启用本地构建和运行时连接的交互式 OpenCode 会话。
OpenCode 需在 `PATH` 中（或设置 `OPENCODE_BIN`）。启动器使用私有服务器（`--standalone`）
和被忽略的本地会话目录 `tmp_test_artifacts/dev`；常用的模型提供方和凭据仍可使用。
在会话中连接远端：

```text
/remote connect alice@server.example --workdir /srv/project
```

使用终端的 SSH agent，或在连接参数中加入 `--key ~/.ssh/id_ed25519`。用 `/remote status`
确认连接。开发启动器的参数与 `remote-opencode` CLI 相同，会在打开 TUI 之前连接：

```sh
pnpm dev alice@server.example --workdir /srv/project --port 2222 --key ~/.ssh/id_ed25519
pnpm dev --help
```

支持全部 CLI 参数，包括 `--user` 和 `--session`。针对特定目标的开发会话位于
`tmp_test_artifacts/dev` 下，使用的私有服务器在 TUI 退出时停止。`--session` 请使用
开发会话 ID。修改源码后，退出并重新运行 `pnpm dev` 以加载新构建。
`pnpm dev:watch` 仅以监视模式运行 TypeScript 编译器。

## 来源与许可

Fork 自 [vibed-this/opencode-remote-code](https://github.com/vibed-this/opencode-remote-code)，
后者 Fork 自 [zz6zz666 的原始 OpenCode V1 插件](https://github.com/zz6zz666/opencode-remote-code)。
发布包名：`@hzrd149/opencode-remote-code`。许可：MIT。
