# sing-box-proxy

在服务器上安装和管理 sing-box / AnyTLS / VLESS Reality / SOCKS5 / Snell / TrustTunnel 的脚本，以及一个在本机通过 SSH 管理多台服务器的图形控制台。

---

## 服务端脚本

### 快速开始

在服务器上以 root 直接运行：

```bash
curl -fsSL https://raw.githubusercontent.com/Z-WICK/sing-box-proxy/main/sing-box-proxy-manager.sh | bash
```

如果当前用户不是 root：

```bash
curl -fsSL https://raw.githubusercontent.com/Z-WICK/sing-box-proxy/main/sing-box-proxy-manager.sh | sudo bash
```

也可以先下载再运行：

```bash
curl -fsSL https://raw.githubusercontent.com/Z-WICK/sing-box-proxy/main/sing-box-proxy-manager.sh -o sing-box-proxy-manager.sh
chmod +x sing-box-proxy-manager.sh
sudo ./sing-box-proxy-manager.sh
```

`curl | bash` 入口会自动下载主脚本和全部协议模块；某个模块下载失败时只禁用对应协议，不影响其它模块。

当前菜单分为三级：主菜单 → `Proxy` 菜单 → 具体协议菜单。

### 协议说明

- **AnyTLS / VLESS Reality**：新建时会先检查 `443`，被占用则默认改用 `8443`；如果机器上已有现成服务，会优先保留现有端口。VLESS Reality 默认启用防偷跑模式，Reality fallback 接到本机内部过滤入口，只放行伪装域名对应的 TLS SNI，其它 fallback 连接会被拒绝。
- **SOCKS5**：创建独立的 `sing-box-socks5.service`，默认监听 `0.0.0.0:1080`，被占用时改用 `1081`。脚本会生成用户名和密码，不创建匿名公开代理。
- **Snell**：创建独立的 `snell-server.service`，使用 Surge 官方 `snell-server` 二进制，不经过 sing-box。配置在 `/etc/snell/config.conf`，默认端口 `2345`，被占用会建议 `2346`。
  - 支持 v4 / v5 / v6，新装默认 v6。安装或更新时会从 Surge 官方发布页解析所选协议的全部构建并选择最高版本，获取失败时回退到内置版本（v6 回退 `v6.0.0`；官方页已不再列出 v5，因此 v5 直接使用内置 `v5.0.1`）。
  - 提供 v4/v5 到 v6 的保配置升级，迁移时保留监听端口、PSK、DNS、TFO、`egress-interface` 和未知配置项，失败会回滚二进制和配置。
  - v6 的 PSK 必须为 12–255 位；`listen` 支持逗号分隔的多个地址（如 `0.0.0.0:2345,[::]:2345`），端口不变时原样保留；启用 TFO 时只设置 `net.ipv4.tcp_fastopen`，不修改全局 BBR 或其它网络参数。官方只提供 `amd64`、`i386`、`aarch64` 构建，不支持 `armv7l`。
- **TrustTunnel**：使用官方 endpoint 安装脚本下载独立的 `trusttunnel_endpoint`，默认安装到 `/opt/trusttunnel` 并创建 `trusttunnel.service`。配置向导生成 `vpn.toml`、`hosts.toml`、`credentials.toml`、`rules.toml`，默认启用 HTTP/1.1 + HTTP/2。客户端连接地址可以是公网 IP，但 TLS 主机名 / SNI 必须是域名；可使用自签证书或已有 PEM 证书。查看参数时会调用 endpoint 原生导出 `tt://?` 深链和 TOML 客户端配置。官方安装来源为 `https://raw.githubusercontent.com/TrustTunnel/TrustTunnel/refs/heads/master/scripts/install.sh`。

如果 AnyTLS、VLESS Reality、SOCKS5、Snell 或 TrustTunnel 通过 HAProxy 从公网端口转发到本机内部端口，查看参数和生成的客户端配置会自动使用 HAProxy 前端端口。也可以分别用以下环境变量显式指定公网端口：

`ANYTLS_PUBLIC_LISTEN_PORT`、`VLESS_REALITY_PUBLIC_LISTEN_PORT`、`SOCKS5_PUBLIC_LISTEN_PORT`、`SNELL_PUBLIC_LISTEN_PORT`、`TRUSTTUNNEL_PUBLIC_LISTEN_PORT`。

内部监听端口只用于服务自身，不会直接展示给客户端。

### 非交互模式

控制台依赖主脚本的非交互模式，也可以直接在服务器上调用：

```bash
sudo ./scripts/sing-box-proxy-manager.sh --agent status
sudo ./scripts/sing-box-proxy-manager.sh --agent params socks5
sudo ./scripts/sing-box-proxy-manager.sh --agent service sing-box-socks5.service restart
sudo ./scripts/sing-box-proxy-manager.sh --agent logs snell-server.service 100
```

`service` / `logs` 只接受本脚本管理的服务（`sing-box*.service`、Snell、TrustTunnel、导入链接服务）。

安装、配置和卸载也可以非交互执行：答案按 `键=值` 逐行从 stdin 传入（不会出现在进程参数里），没给的答案使用交互模式下的默认值。

```bash
printf 'snell_version=6\nsnell_port=2345\nkeep_existing=n\n' \
  | sudo ./scripts/sing-box-proxy-manager.sh --agent run snell.configure --answers-stdin
```

可用的操作见 `--agent help`；每个问题对应的键写在脚本的 `ask_text` / `prompt_yes_no` 调用处。答案不合法时脚本会报出对应的键并退出，不会重复询问。

---

## 图形控制台

`gui/` 是运行在本机的图形控制台，通过 SSH 同时管理多台服务器。

### 启动

```bash
cd gui
npm install
npm run app        # 构建前端并启动，macOS 会自动在浏览器中打开
```

启动后终端会打印 `http://127.0.0.1:8787/#token=…`，必须用这个带令牌的链接打开。

开发模式：`npm run dev:server` 与 `npm run dev:web` 分别启动后端和 Vite，然后打开 `http://127.0.0.1:5173/#token=<后端打印的令牌>`。测试：`npm test`。

### 连接服务器

控制台调用本机 `ssh`，沿用 `~/.ssh/config` 和 ssh-agent，**只支持公钥登录，不保存密码**。

- **从 ssh 配置添加**：默认读取 `~/.ssh/config`（含 `Include`）里的 Host 别名，可勾选多台批量添加。只保存别名，HostName、User、端口、`IdentityAgent` 仍由 ssh 配置决定。也可以手动填写主机、端口、用户和密钥路径。
- **SSH Agent**：系统自带的 ssh-agent、1Password SSH Agent 或其它符合标准的 Agent 都可以。配了 1Password SSH Agent（`IdentityAgent` 或 `SSH_AUTH_SOCK`）时直接可用，连接时由 1Password 弹窗授权（Touch ID）；没有 1Password 时，用系统 ssh-agent 或直接填私钥路径即可，不需要安装任何额外依赖。
  - 使用系统 ssh-agent（macOS）：`ssh-add --apple-use-keychain ~/.ssh/id_ed25519`，或在 `~/.ssh/config` 对应主机下配置 `IdentityFile`、`AddKeysToAgent yes`、`UseKeychain yes`。
  - 直接填私钥路径：连接时会使用 `ssh -i <路径> -o IdentitiesOnly=yes`。普通密钥填私钥文件；使用 1Password 等 Agent 时可填导出的 `.pub` 公钥路径。
  - SSH 使用 `BatchMode=yes`，不会弹出密钥口令提示。带口令的私钥需先加载进 ssh-agent。
- **登录用户与权限**：可以用 root 登录，也可以用配置了免密 sudo（NOPASSWD）的普通用户。
- **主机指纹**：第一次连接自动信任（`StrictHostKeyChecking=accept-new`），之后指纹变化会被拒绝。
- **连接复用**：SSH 连接复用 10 分钟，减少 Agent 授权弹窗；状态刷新最多 3 台并发。

### 服务器清单与同步

- 服务器清单保存在 `~/.config/sing-box-proxy-gui/servers.json`（权限 0600），记录名称、主机、端口、用户、密钥路径和地区。
- 每次操作前会比对哈希，把本地 `scripts/` 和 `tools/` 推送到服务器的 `/root/sing-box-proxy`。同步的是当前工作区内容，包括尚未提交的改动。

### 功能

- **概览**：查看所有服务器的连通性、sing-box 版本和服务状态。
- **参数与客户端**：查看各协议参数、客户端链接和二维码。
- **服务与日志**：启动 / 停止 / 重启服务，查看日志。
- **安装与配置**：sing-box 的安装 / 更新 / 卸载，以及 AnyTLS、VLESS Reality、SOCKS5、Snell、TrustTunnel 的安装、重新配置、升级和卸载都有图形表单，执行日志实时显示。表单留空的项沿用现有配置或脚本默认值。
- **终端**：可以运行原始交互菜单或打开 root shell。
- **安全**：只监听 `127.0.0.1`，校验 Host 头和 WebSocket Origin，所有接口都需要每次启动时随机生成的令牌。服务器上不会开放新端口，也没有常驻 agent。

### 配置分发

侧栏「配置分发」用于把服务器上的节点参数同步进本地客户端配置，并把配置上传到对象存储。

#### 节点同步

- 通过 SSH 读取每台服务器上 AnyTLS / SOCKS5 / Snell / VLESS Reality 服务的连接参数，作为节点来源。
- 本地配置目录默认是仓库旁的 `../config`，支持 Clash/Mihomo YAML 和 Surge conf。
- 配置里的条目按「协议 + 端口 + 密码 / PSK / UUID」对应到服务器节点，名字可以各不相同。
- 节点统一命名为「国旗 + 服务器名_协议」，例如 `🇯🇵tokyo_AnyTLS`；国旗取自服务器表单里的「地区」字段（两位国家代码，如 US、HK、JP）。
- 左边选择配置文件，右边勾选要放进去的节点。名称或参数和服务器不一致的条目会标出来，确认后可按服务器参数更新。

更新条目时的规则：

- 保留配置里额外的选项；AnyTLS 节点一律带 `skip-cert-verify: true`（不管服务端参数写什么），其它协议也不会把它从 `true` 改成 `false`；不会覆盖已写明的 `sni`。
- 同一配置里对应同一服务器节点的重复条目只保留第一个；组里引用的不存在节点会被清理。
- 保存时只修改 `proxies` / `[Proxy]` 和代理组成员，其余内容和注释原样保留。

#### 存储桶

- 使用本机 MinIO Client（`mc`）已配置的别名上传到 S3 / R2。控制台会检测 `mc` 是否可用，未安装时给出安装和 `mc alias set` 配置指引。
- 添加存储桶目标时可以指定 mc 别名、存储桶、路径前缀、名称、公开访问地址，以及上传全部配置或指定配置。
- 逐个文件对比本地和远端（MD5 / ETag），区分已同步、有差异、未上传、仅远端、未纳入；可以只上传差异、把远端文件拉回本地、复制订阅链接（`公开访问地址/文件名`）。
- 密钥只保存在 `~/.mc/config.json`，控制台不会读取或保存。
- 控制台没有删除远端文件的入口，删除需在对象存储控制台或通过 `mc rm` 操作；远端不存在的本地文件会显示为「未上传」，再次点击「上传差异」会重新上传。
- 远端对比只非递归列出目标前缀下的直接文件，前缀下的子目录不参与对比。

#### 本地数据

- 配置分发设置和读取到的节点参数缓存在 `~/.config/sing-box-proxy-gui/distribution.json`（权限 0600）。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `SBP_GUI_PORT` | 控制台端口，默认 `8787` |
| `SBP_GUI_CONFIG_DIR` | 覆盖清单目录（默认 `~/.config/sing-box-proxy-gui`） |
| `SBP_GUI_SSH_CONFIG` | 使用独立的 ssh 配置文件，等同 `ssh -F` |
| `SBP_GUI_TOKEN` | 固定访问令牌（默认每次启动随机生成） |
| `SBP_MC_BIN` | 指定 `mc` 可执行文件路径 |

启动参数：`--port <端口>`、`--no-open`（不自动打开浏览器）、`--open`（强制打开）。

### 已知限制

- 终端连接建立后，窗口尺寸变化不会同步到远端，调整窗口后需要重新连接。

---

## 目录结构

- `sing-box-proxy-manager.sh`：兼容旧习惯的入口脚本，实际实现位于 `scripts/`
- `scripts/sing-box-proxy-manager.sh`：主脚本（菜单与通用能力）
- `scripts/modules/anytls.sh`：AnyTLS 模块
- `scripts/modules/vless_reality.sh`：VLESS + Reality + Vision 模块
- `scripts/modules/socks5.sh`：SOCKS5 模块
- `scripts/modules/snell.sh`：Snell Server 模块，管理 Surge 官方 `snell-server`
- `scripts/modules/trusttunnel.sh`：TrustTunnel endpoint 模块
- `gui/`：本地图形控制台（Node + React），通过 SSH 管理多台服务器
- `tools/`：辅助脚本，例如导入配置的 HTTP 服务
- `docs/reference/`：整理后的上游参考文档
- `data/`：运行时生成的元数据和客户端导入文件，仅远端会使用

## 新增协议模块

主脚本提供了模块注册入口，新增协议时只需要：

1. 在 `scripts/modules/` 新建协议模块文件
2. 在模块里实现 `register_<protocol>_menu_items`，并调用 `register_protocol_menu_item "<协议分类>" "<菜单项>" "<处理函数>"`
3. 在主脚本 `load_protocol_modules()` 里增加一次 `load_protocol_module` 调用
4. 在入口脚本 `sing-box-proxy-manager.sh` 的模块下载列表里增加该模块文件名

## 远端目录

远端机器 `/root/sing-box-proxy` 与本地保持同样结构：

- `scripts/`
- `scripts/modules/`
- `tools/`
- `docs/reference/`
- `data/metadata/`
- `data/client-import/`
- `data/client-import-publish/`
- `/etc/sing-box/vless-reality-meta/`：VLESS Reality 客户端导入所需的 Public Key 元数据
- `/etc/sing-box/socks5-meta/`：SOCKS5 客户端回显所需的服务器地址元数据
- `/etc/snell/`：Snell Server 配置与版本记录
- `/opt/trusttunnel/`：TrustTunnel endpoint、配置和客户端导出文件
- `/etc/trusttunnel-meta/`：TrustTunnel 客户端地址和显示名称元数据
- `archive/`：不再直接使用、但先保留的旧文件
