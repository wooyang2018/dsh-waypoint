# 安全模型与加固清单

这页写给安全审计者与负责部署的运维，回答一个问题：这套插件的信任边界到底画在哪，以及为了守住它必须做到哪几条。操作步骤不在这页——加主机、重装 agent、清进程见 [operations.md](operations.md)；协议侧的攻击面清单见 [protocol.md](../internals/protocol.md) 的"安全说明"一节。

## 1. 谁以什么权限运行

- **本地插件**以本地 DSH 进程的权限运行。它能起 SSH 连接、能读本地 DSH 凭据存储、能替换本地 Host 服务上的方法，所以它的权限边界就是本地 DSH 的权限边界，不多也不少。
- **Provisioning** 以 SSH 账户的身份运行，可以在这个账户里装 pnpm、DSH 与远端 agent。Node.js **只在操作者明确要求时**才安装，因为下载并解包一个运行时是操作者应当刻意做出的变更。
- **远端主机是可信的。** 一个被攻陷的远端账户能控制它自己的 DSH 运行时，也能影响镜像出来的转写内容。这不是可以靠本插件修好的问题，而是部署前提。

## 2. 核心事实：token 就是 shell

**agent 的 bearer token 等价于远端账户上的 shell 访问。** 它背后是终端分配与输入、一个 Git 桥、`/commands/execute`、附件准入，以及对该账户能读的任意文件的读取。所以：

- 把 token 当**凭据**对待，不要贴进聊天、issue 或提交；
- 让监听器待在 loopback 上：agent 自己不监听 TCP 端口，它注册在远端 DSH web 服务器上，而那个服务器必须绑 `127.0.0.1`；
- 隧道两端都只绑 `127.0.0.1`。

这条事实有几个直接推论，值得写清楚，因为它们常被误解：

- **`/git` 的白名单不是权限边界。** 同一台主机上已经有完整 PTY，所以想跑任意命令的人根本不需要那条路由。白名单挡的是**误用**（一个写错的面板参数在 spawn 之前失败），不是攻击者。
- **收窄 argv 买不到容器化。** 一个仓库自己的 `.git/config` 就能通过一次普通 `git diff` 运行程序。任何"我们把 Git 限制住了"的说法都不成立。
- **文件面是只读的，终端面不是。** 只读文件面意味着"不能经这条路改文件"，不意味着"这条路安全"：`POST /terminals` 加 `POST /terminals/:id/input` 能敲进登录 shell。

## 3. 凭据落在哪台机器上

模型 key 有两种落点，区别是本插件唯一一处真正的信任边界选择。

| | 直连（**Remote direct**） | 代理（**Local proxy**） |
|---|---|---|
| 真 key 在哪 | **远端** `dsh web` 的服务环境里 | 只在本机；远端只拿到一个按主机的占位令牌 |
| 本地是否解析 key | 是，从本地 DSH 凭据存储 | 是，但只用它去调上游 |
| 隧道方向 | 只 `-L` | `-L` 加 `-R 127.0.0.1:47821` |
| 适用前提 | 远端账户完全可信 | 远端账户不可完全信任，但仍能被攻陷 |
| 失败时的样子 | 远端 DSH 直接调上游 | 本地代理拒掉没有令牌的请求 |

直连模式下 key 落在两种地方，而这两种的暴露程度**不同**：

- **systemd 部署**：key 写进 unit 文件的 `Environment=` 行，文件权限 `0600`。
- **nohup 部署**（容器、无 user bus 的主机上的常态）：key 是该进程的**环境变量**（`DEEPSEEK_API_KEY=… nohup dsh web …`），没有文件可以设权限。同一个远端 Unix 用户跑的任何进程都读得到它（`ps e`、`/proc/<pid>/environ`）。

两种方式下，**文件权限都保护不了一个账户内的其它进程**：以同一个远端 Unix 用户跑的进程读得到 key。nohup 那一支连"至少没人闲逛时看不到"这层都没有，这也是把 `remoteStart: systemd` 留作默认的理由。

代理模式下真 key 不离开本机，本地代理校验按主机令牌后才注入 key。**但这不是对"完全被攻陷的远端账户"的边界**：一个以同一远程 Unix 用户运行的进程仍能经隧道使用代理。它买到的是"key 不出本机"，不是"远端账户攻不进来"。

一个次要但真实的效果：因为每个模型请求都回到本机，代理模式还会把本机的 provider 列表投影到远端（`mirrorLocalProviders`）。这不是安全问题，但它决定了一台被代理的主机会提供哪些模型——细节见 [model-credentials.md](../internals/model-credentials.md)。

## 4. 主机密钥

SSH 主机密钥默认 `accept-new`，也就是首次连接即信任（TOFU）。这在首次连接时无法区分"新主机"与"中间人"，这是 TOFU 的固有性质，不是实现缺陷。

需要严格校验时：准备一份已核实的 `known_hosts`，并把 `strictHostKeyChecking` 设为 `yes`。设成 `ask` 只有在你确实会盯着终端回答时才合理——插件在后台起连接，没人会被问到，于是它表现为挂住。

## 5. 加固清单

- [ ] 远端 DSH 只监听 `127.0.0.1`。插件在 unit 与 nohup 两条启动路径里都写死了 `--host 127.0.0.1`，所以这一项通常已经是真的；要确认的是没有人手工改过那份 unit。
- [ ] 隧道与端口转发只绑 loopback（每条端点一个 `127/8` 地址；整台机器拒绝所有 alias 时绑 `127.0.0.1`、浏览器 authority 为 `localhost`），不绑任何对外网卡。
- [ ] Web UI 的 handoff 服务同理：只绑本机 loopback，随隧道停止；它只提供一页固定的跳转文档，目标 origin 在启动时嵌入，令牌只出现在 URL fragment，不进入请求或日志。
- [ ] 主机密钥已核实，或是你有意选择的 TOFU。
- [ ] agent 令牌与 `hosts.json` 权限是 `0600`，**且它们所在的目录是 `0700`**。插件对这两个文件写 `0600`，对目录只在**新建时**设 `0700`——如果你把 `stateDir` 指到一个已经存在、权限更宽的目录（放到加密卷上时很常见），插件不会替你收紧，而 `0600` 的文件在 `0755` 的目录里仍然可被枚举。
- [ ] `loopbackOnly` 保持 true，除非前面有一个会认证的可信反向代理。
- [ ] 真模型 key 走代理而不是被拷到远端主机。
- [ ] 只用可信的远端账户；远端 DSH 拥有它们的权限。
- [ ] `~/.ssh/config` 里的目标确实是你要连的那台机器（发现流程读的就是它）。
- [ ] 不把 `.secret/`、本地主机记录或远端状态文件提交进 Git。

## 6. 明面上的网络行为

插件不含隐藏遥测。它接触的网络端点只有：配置的 npm registry（含 `corepack prepare pnpm@…` 自己发起的请求）、启用自动安装远端 Node.js 时从 **GitHub** 取 nvm 安装脚本、nvm 自己再从 `nodejs.org` 取 Node.js 构建、配置的模型端点，以及 SSH 目标。`remoteInstallProxy` 存在的原因是这些下载可能得经一个代理，而那个代理可能只从账户的登录 shell 里可见。

## 7. 报告漏洞

用仓库的 **Security → Report a vulnerability** 流程开一个私密安全公告：

https://github.com/wooyang2018/dsh-waypoint/security/advisories/new

能够暴露凭据、执行命令或影响远端主机的问题**不要**开公开 issue。报告里请给出受影响的版本、复现步骤，以及问题影响的是本地 DSH、远端 agent 还是安装器——这三者的修复路径完全不同。

安全修复只应用到最新已发布的 major 版本。本插件跟随 DSH 的预发布 API 变化，更早的版本可能拿不到 backport。

相关页：[operations.md](operations.md)、[protocol.md](../internals/protocol.md)、[model-credentials.md](../internals/model-credentials.md)、[configuration.md](configuration.md)
