# 09 文档纠错

这份任务只改说明，不改行为。代码与文档不一致时，以当前代码为准，把文档改到和代码一致。不要为了让文档成立去改实现；那属于 01–08。

`README.md` 与 `README.zh.md` 成对修改。英文是准的那一份；中文跟着英文，除非下面单独指出中文说错了边界。

版本号读 `packages/local-plugin/package.json` 的 `version`，不要把本文里的数字抄进去之后就不再核对。写这份任务时该字段是 `1.1.4`。

## 根 README 与中文 README

- 支持环境表把插件写成 **1.1.2**。同一 README 的安装钉扎和 `package.json` 已经是当前版本。表改成和 `package.json` 相同，中文表一起改。
- 「Use」仍要求在设置页输入 SSH 目标并点击 **Save and connect** / **保存并连接**。设置页只扫描 `~/.ssh/config`，对未注册别名调用 `addHost({ sshTarget: entry.alias, autoConnect: true })`，按钮文案是 `locale.ts` 里的 Connect / 连接。改成现在的操作。
- 新建工作区把确认写成 **Add**。对话框主按钮是 `dialog.create`：Create workspace / 创建工作区。位置是 This computer / 本机，远端是分组标题 Remote devices / 远端设备下的主机名，不是一个叫 Remote device 的按钮。

## 中文安全节

`README.zh.md` 的安全节把 agent 的写能力限定为 workspace/session 创建、prompt 和 cancel。英文 `README.md` 的 Security 还包括终端分配和输入，并写明文件读取只读。中文改成和英文同一边界。协议路由在 `packages/protocol/src/routes.ts` 的 `POST /terminals` 与 `/terminals/:id/input`。

## 插件 README

`packages/local-plugin/README.md`：

- 「On plugin restart, old mirrors are archived and recreated.」与 `RemoteMirrorService.start()` 相反。启动是从 `mirrors.json` 加载后就地同步。已归档的会话不会被重建回来。改成实际行为。
- 创建会话的控件写成 `+ 新会话`。本仓库文案里没有这个字符串。根 README 写的是 **New session**。改成和根 README 相同的说法。

## 机制文档

`docs/remote-workspace-mechanism.md`：

- §5.2 写 `isMirrorNoise` 丢掉全部 `compaction/*`，并把每一种替换式 `surfaceOp` 降成 `append`。代码只丢 `compaction/start` 和 `compaction/end`；检查点和摘要保留。放得下的检查点按本地区间做 `replace`。同文后面的排障表已经写检查点会重放。把 §5.2 改成和 `isMirrorNoise`、`toSeedEvent` 一致。
- 门面表写 `model.current/select()` 读取本地 `model/selection`。同文后部写明 `RemoteMirrorAgent.model.current()` 固定返回 `undefined`，这是有意的。改表，不要改函数。
- 仍要求维护 `client/remote-files.ts` 里的浏览器侧 `workspaceFiles` 代理。仓库里没有这个文件。代理已删除，Host 侧 `remote/files.ts` 才是文件路由。把这段改成现在的机制，或删掉创建该文件的步骤。不要把代理加回去。

## 协议注释与示例

`packages/protocol/src/git.ts` 的文件头和字段注释仍写：允许表只读、`args[0]` 就是子命令、环境只保留 `GIT_*` 和 `LC_ALL`。

`packages/remote-agent/src/git.ts` 的允许表在只读命令之外明确列出 `add`、`reset`、`worktree`。`parseSubcommand` 会先跳过 `-c`、`--work-tree` 等全局选项。`childEnv` 丢掉的是 `CLIENT_LOCAL_ENV`（`HOME`、`PATH` 等），其余会转发，包括 `GIT_CONFIG_*`。模块自己的注释说明了原因。

把协议注释改成和 agent 模块一致。不要收紧允许表，也不要改 `childEnv`。

`packages/protocol/README.md` 的示例调用 `followSession(sessionId, snapshot.cursor, signal)`，这两个名字在片段里没有声明。前面的 id 是 `session.sessionId`。`followSession` 的签名是 `(sessionId, cursor, signal: AbortSignal)`。改成可以照抄运行的片段，不要发明未声明的变量。

## AGENTS.md

「Things that look dead but are not」里有两处已经过时：

- 写没有任何测试把 `phase.*` 对上 `HostPhase`。`packages/local-plugin/test/i18n.test.ts` 已经按 `HOST_PHASES` 检查 `phase.${phase}`。改这段话。`detail.*` 对 `HOST_DETAILS` 的循环还在，不要写成也没有测试。
- 写 `@deepseek-ai/dsh-api-terminal-controller` 是唯一不是 optional 的 `@deepseek-ai/dsh-*` peer。`package.json` 里它和 `@deepseek-ai/dsh-user-questions` 都不在 `peerDependenciesMeta.optional` 中。改成现在的清单。

下面几条仍然成立，不要删：`env.d.ts` 的 `*.css` 声明、`patch-contract.ts` 的方法字符串、没有浏览器侧 `workspaceFiles` 代理、`panel.css` 的 `dshwp-dot-*` 由阶段名拼出来。

## 完成标准

上面每一条都能在当前代码里找到对应实现，文档不再说相反的话。不要改 `package.json` 的版本。不要提交。
