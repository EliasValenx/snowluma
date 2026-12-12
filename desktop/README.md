# SnowLuma 桌面版

给 SnowLuma 套的一层 Windows 桌面壳：一个独立窗口、一个系统托盘、一个关窗确认框、一个开机自启开关。

- 适用平台：Windows 10 / 11 x64
- 当前版本：壳 1.0.0，对应 SnowLuma v2.4.2
- 安装位置：`%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop`
- 用户数据：`%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data`

**便携式安装**：壳连同用户数据一起装在 SnowLuma 本体目录里，整个 `SnowLuma-v2.4.2-win-x64` 文件夹就是完整程序，改名、搬到别的磁盘、拷到另一台电脑都能直接跑：

```
SnowLuma-v2.4.2-win-x64\
├─ node.exe  index.mjs  client\  config\  data\  logs\   ← 机器人本体（原样不动）
├─ 打开桌面版.lnk                                        ← 新增：双击进桌面版
└─ Desktop\                                              ← 新增：桌面壳
   ├─ SnowLumaDesktop.exe                               （Chromium）
   ├─ resources\app.asar                                （壳代码，0.2 MB）
   ├─ resources\launch-hidden.vbs                       （隐藏启动器，避免弹控制台）
   └─ data\                                             （配置 / 登录态 / 日志）
```

壳会自动认自己所在的目录（打包后取 `resources\..\..`），所以不需要手工配置路径。

---

## 目录

- [1. 这是什么](#1-这是什么)
- [2. 第一次使用](#2-第一次使用)
- [3. 托盘菜单说明](#3-托盘菜单说明)
- [4. 关闭窗口时的三个选项](#4-关闭窗口时的三个选项)
- [5. 常见问题](#5-常见问题)
- [6. 给开发者](#6-给开发者)
- [7. 卸载](#7-卸载)
- [8. 外观与右键菜单（与 WebUI 对齐）](#8-外观与右键菜单与-webui-对齐)
- [9. 已知限制](#9-已知限制)

---

## 1. 这是什么

**SnowLuma 桌面版是 SnowLuma 的桌面外壳，不是 SnowLuma 的新版本，也不修改 SnowLuma 本体一个字节。**

SnowLuma 本身是一个本地 WebUI：启动后在本机开一个 HTTP 服务，你用浏览器访问它、登录、使用。桌面版做的事情只有三件：

1. **窗口**：把那个网址装进一个独立窗口，看起来像个正常桌面软件，而不是浏览器里的一堆标签页。
2. **托盘**：常驻任务栏右下角，随时打开控制台、重启机器人、开关自启。
3. **启动**：需要的时候替你拉起 `node.exe index.mjs`；如果 SnowLuma 已经在跑（比如你自己开的），就直接连上去，不会重复启动。

所以：

- WebUI 仍然是主体，界面、功能、数据全在 SnowLuma 那边，桌面壳不参与业务。
- 壳对 SnowLuma 目录**全程只读**：不写配置、不改 `index.mjs`、不动 `config/*.json`。
- 你随时可以关掉桌面版，用浏览器直接访问 `http://127.0.0.1:5099`，两者并存不冲突。

一句话总结各自职责：

| 谁 | 负责 |
| --- | --- |
| SnowLuma 本体 | 机器人逻辑、WebUI 页面、账号密码、数据与配置 |
| 桌面壳 | 窗口、托盘、关窗确认、开机自启、按需拉起/停止本机服务 |

用到的真实路径：

| 用途 | 环境变量写法 | 展开后的示例 |
| --- | --- | --- |
| 程序安装目录 | `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop` | `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop` |
| 用户数据（配置/日志/登录态） | `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data` | `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data` |
| SnowLuma 本体目录（默认 `appRoot`） | —— | `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64` |
| 桌面快捷方式 | —— | `%USERPROFILE%\Desktop\SnowLuma 桌面版.lnk` |
| 开始菜单快捷方式 | `%APPDATA%\Microsoft\Windows\Start Menu\Programs` | `%APPDATA%\Microsoft\Windows\Start Menu\Programs\SnowLuma 桌面版.lnk` |

---

## 2. 第一次使用

只有四步，不需要命令行。

**第 1 步：双击桌面上的「SnowLuma 桌面版」。**

如果找不到图标，去开始菜单搜「SnowLuma 桌面版」，或者直接运行：

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\SnowLumaDesktop.exe
```

**第 2 步：等一小会儿。**

窗口会先显示一张深色的启动页：「正在启动 SnowLuma…」，等待几秒后会多一行「正在启动 SnowLuma…已等待 N 秒」。这是壳在探测端口、必要时拉起机器人进程。

- 如果 SnowLuma 已经在运行，这一步几乎是瞬间完成（会直接连上已有实例，不会开第二个进程）。
- 如果是全新启动，通常需要几秒；超过 60 秒会判定失败，窗口切到「连不上 SnowLuma 服务」页，并给出失败原因。

启动成功后，窗口会自动切换到控制台（WebUI 界面），不需要你手动点任何东西。

**第 3 步：用你原来的 WebUI 密码登录。**

就是你在浏览器里访问 SnowLuma 时用的那套密码。桌面版**不做自动登录，也不读密码文件**，密码校验完全由 SnowLuma 自己完成。

**第 4 步：登录一次，之后会被记住。**

登录成功后，会话 cookie 会被 Electron 存到：

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\Cookies
```

即 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\Cookies`。

- 关闭窗口时选「只关闭窗口（机器人继续运行）」，壳进程常驻，下次打开秒回，登录态不会丢。
- 如果选「关闭并停止机器人」或托盘「退出 SnowLuma」，进程重启后 cookie 仍在，正常情况依然免登录；只有 SnowLuma 侧会话过期时才需要重新输入密码。

另外两个默认行为，提前知道一下：

- **首次运行会自动开启开机自启**（对应注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下的一条登录项）。不想要的话，托盘菜单里把「开机自启」的勾去掉即可。
- **开机自启拉起时不会弹窗口**，只在托盘出现图标。点一下托盘图标才会创建并显示窗口——这是为了避免开机瞬间抢焦点，也避免窗口长期隐藏后白屏。

---

## 3. 托盘菜单说明

托盘图标在任务栏右下角（可能需要点一下「^」展开隐藏图标）。图标悬停提示会显示 `SnowLuma 桌面版 · 在线` 或 `SnowLuma 桌面版 · 离线`。

单击图标 = 打开控制台。右键 = 打开菜单，共 6 项（含两条分隔线）：

### 打开控制台

显示并聚焦窗口。

- 窗口被最小化 → 还原；
- 窗口被"只关闭窗口"隐藏了 → 重新显示，位置和尺寸与关闭前一致；
- 窗口被真正销毁了 → 新建一个；
- 如果此时机器人没在跑，会顺手走一遍启动流程（启动页 → 连上 → 进控制台）。

### 重启机器人

> 菜单项名称会随状态变化：机器人在线时显示「重启机器人」，离线时显示「启动机器人」，点哪个都是同一个动作。

先停掉当前监听端口的 SnowLuma 进程，确认端口已释放，再重新拉起。

具体做的顺序是：`taskkill` 监听进程 → 轮询端口释放（最多等 10 秒）→ 端口确实空了才启动新的 → 等 `/` 页面响应后窗口自动刷新回控制台。

适用场景：页面白屏、卡在启动页、你刚改过 `config/runtime.json` 的端口、机器人进程假死。

两个细节：

- 重启进行中时这一项会置灰，防止连点导致两个进程抢同一个端口。
- 如果端口上的程序**不是** SnowLuma（指纹校验不过），它会拒绝操作并报错，绝不乱杀进程。

### 开机自启

勾选项。勾上 = 开机自动在托盘启动；取消 = 删掉自启项。

- 写入的是「当前这个 exe 的完整路径 + `--autostart` 参数」，不是写死某个目录。
- 如果你把 exe 挪了位置或改了名，自启项会指向旧路径；壳下次被手动启动时会自动把路径改回当前 exe（自愈），所以挪完位置后手动开一次就好。
- 只影响 `HKCU`（当前用户），不需要管理员权限。

### 打开日志目录

用资源管理器打开 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data`，也就是：

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data
```

里面有 `desktop.log`（壳自己的日志）、`config.json`（壳的设置）、`managed.json`（壳管理的进程记录）、`Cookies`（登录态）等。排障时第一时间来这里。

### 退出 SnowLuma

关掉整个桌面壳：窗口销毁、托盘图标消失、进程结束。

- **不会弹确认框**，点了就退。
- **不会停止机器人进程**。如果 SnowLuma 服务是壳拉起来的，它是以独立进程方式运行的，壳退出后它继续在后台跑；你下次双击桌面图标时会直接连上它（很快，因为不用重新启动服务）。
- 想连机器人一起停，用「关闭窗口 → 关闭并停止机器人」，或者退出后到任务管理器结束 `node.exe`。

### 「退出」和「关闭窗口」的区别

这是最容易混淆的地方，一张表说清：

| | 点窗口右上角 X | 托盘「退出 SnowLuma」 |
| --- | --- | --- |
| 是否弹确认框 | 会（除非你勾了「记住我的选择」） | 不弹，直接退 |
| 窗口 | 隐藏或销毁（看你的选择） | 销毁 |
| 托盘图标 | 保留 | 消失 |
| 机器人进程 | 按你的选择：继续跑 / 被停止 | 不受影响，继续跑 |
| 下次如何使用 | 点托盘「打开控制台」，秒开 | 重新双击桌面图标（会附着到仍在跑的服务） |

一句话：**X 是"收起"，退出是"关掉外壳"**。机器人进程只有在你明确选择"关闭并停止机器人"时才会被结束。

---

## 4. 关闭窗口时的三个选项

点窗口右上角的 X（或按 Alt+F4）时，会弹出一个**自绘**的确认框（不是系统弹窗）：432px 宽、按内容自适应高度（约 180px）、圆角与配色跟随 WebUI 的明暗主题与强调色。

标题：`关闭 SnowLuma`

正文：`隐藏到托盘后，机器人仍在后台运行；也可以连它一起停止。`

底部有个复选框：`记住我的选择`（默认不勾）。当机器人是外部启动时，会多一行红色提示：`当前机器人由外部启动，停止它可能中断正在执行的任务。`

### 三个按钮

| 按钮 | 实际发生什么 |
| --- | --- |
| **隐藏到托盘**（主按钮） | 窗口隐藏，托盘图标保留，机器人进程继续跑。再点托盘「打开控制台」立刻回来。 |
| **停止并退出** | 先停掉监听端口的 SnowLuma 进程（等端口释放，最多 10 秒），然后退出整个壳：窗口和托盘都消失。 |
| **取消** | 什么都不做，窗口保持原样。 |

快捷键：`Esc` 取消，`Enter` 等同「隐藏到托盘」。

特殊情况：如果当前运行的 SnowLuma **不是**这个壳启动的（比如你自己在命令行里开的），第二个按钮的文案会变成：

```
关闭并停止机器人（当前实例非本程序启动）
```

同时补充说明里会多一行警告：`该进程由外部启动，强制结束可能中断正在执行的任务`。这种情况下按这个按钮仍然会尝试结束该进程——所以看到这行字时请先确认机器人手上没有正在跑的任务。

其他行为细节：

- 连点两次 X、或者 X 加 Alt+F4 连按，只会弹一个框，不会叠出好几个。
- 关机 / 注销时系统会发 `session-end`，壳直接放行，**不会**弹出这个框来阻拦。
- 弹框本身失败（极少数情况）时会保持窗口打开，不替你做决定。

### 「记住我的选择」会怎样

勾上复选框再点按钮，选择会被写进 `config.json`：

- 选「只关闭窗口」→ `closeAction` 变成 `hide`
- 选「关闭并停止机器人」→ `closeAction` 变成 `stop`

之后点 X 就按记住的方式直接执行，不再弹框。点「取消」不会记住任何东西。

### 如何改回来（恢复成每次询问）

编辑这个文件：

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\config.json
```

即 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\config.json`。

把 `closeAction` 改成 `"ask"`：

```json
{
  "appRoot": "C:\\Users\\<用户名>\\Desktop\\SnowLuma-v2.4.2-win-x64",
  "closeAction": "ask",
  "windowBounds": null,
  "wasMaximized": false,
  "autostartInitialized": true
}
```

`closeAction` 的三个合法值：

| 值 | 含义 |
| --- | --- |
| `ask` | 每次点 X 都弹框问（默认） |
| `hide` | 直接隐藏到托盘，不弹框 |
| `stop` | 直接停止机器人并退出，不弹框 |

也可以直接把 `closeAction` 这一行删掉——缺这个键时按默认 `ask` 处理。

也可以整份删掉 `config.json`，但要知道这等于恢复出厂设置：窗口位置尺寸重置、`appRoot` 回到默认的 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64`、自启初始化标记被清掉（下次启动会重新自动开启自启）。

**改文件前请先托盘「退出 SnowLuma」**。壳在运行时会把自己的内存状态整个写回 `config.json`（比如关闭时保存窗口位置），在程序运行时手改会被覆盖。

---

## 5. 常见问题

### 5.1 弹「端口被其它程序占用」

**现象**

窗口停在「连不上 SnowLuma 服务」页，原因一栏写着类似：

```
端口 5099 已被其它程序占用，请修改 config/runtime.json 的 webuiPort 或关闭占用程序
```

托盘提示显示「离线」。

**原因**

桌面壳要连的是 `config/runtime.json` 里配的那个端口（默认 `5099`）。它会先探测端口通不通，再请求一次首页校验页面里是否有 `snowluma` 字样，以此确认"这个端口上跑的是自己人"。

如果端口被别的程序占着，指纹对不上，壳会**明确拒绝**：既不启动新进程（会端口冲突），也不结束占用者（可能是你的别的软件，误杀后果严重）。

**解决**

方案 A：给 SnowLuma 换个端口。

编辑：

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\config\runtime.json
```

把 `webuiPort` 从 `5099` 改成比如 `5100`：

```json
{
  "webuiPort": 5100,
  "webuiHost": "127.0.0.1",
  "webuiTls": { "enabled": false }
}
```

保存后，托盘「重启机器人」。如果改完还是不生效，先托盘「退出 SnowLuma」再重新双击图标——壳只在启动时读这份配置。

方案 B：找出占用端口的程序并关掉它。

```bat
netstat -ano | findstr :5099
```

最后一列是 PID，确认那确实是你不要的程序之后：

```bat
taskkill /PID <上一步查到的PID> /F
```

不确定是什么程序就不要杀，用方案 A 换端口更安全。

补充：桌面壳不硬编码端口，`webuiHost`（默认 `127.0.0.1`）和 `webuiTls.enabled`（默认 `false`）也是从同一个文件读的。改成 `true` 会走 `https`，壳对本地 `127.0.0.1`/`localhost` 的自签证书会自动放行。

### 5.2 窗口白屏 / 停在启动页

**现象**

- 窗口一片白，没有内容；
- 或者一直停在「正在启动 SnowLuma…」，秒数一直往上涨，超过 60 秒后跳到「连不上 SnowLuma 服务」。

**原因**

可能是这几种：

1. 机器人进程没起来（端口不通、`node.exe` 缺失、`index.mjs` 报错退出）；
2. 起来了但没在 60 秒内响应（机器慢、首次初始化建库）；
3. 窗口长时间隐藏后，被 Windows 的遮挡检测节流，重新显示时出现空白帧。

**解决**

1. 托盘 →「重启机器人」。大多数白屏和卡启动页在这一步就恢复了（壳会先杀旧进程、等端口释放、再重新拉起，然后自动刷新窗口）。
2. 还是不行，看壳的日志：

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\desktop.log
```

即 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\desktop.log`。搜 `ERROR`，里面会记录程序目录、`baseUrl`、是"附着已运行实例"还是"由本程序启动"、监听 PID、以及失败原因。如果看到：

```
机器人启动超时，请查看 logs 目录（子进程退出码 N）
```

说明 `node.exe index.mjs` 启动了但自己退了，退出码就是崩溃原因的第一手线索。

3. 再看 SnowLuma 自己的日志（在 SnowLuma 目录下的 `logs`，也就是错误提示里说的那个目录）。
4. 还定位不到，就把壳退出，手动在命令行跑一遍，直接看控制台输出：

```bat
cd /d %USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64
node.exe index.mjs
```

能复现报错就说明是 SnowLuma 侧的问题，与壳无关。

关于空白帧：壳已经加了 `disable-features=CalculateNativeWinOcclusion` 开关，并且开机自启时采用"只建托盘、点开才建窗口"的懒加载策略来规避。

### 5.3 开机没有自动启动

**现象**

重启电脑后，任务栏右下角没有托盘图标，也没有窗口。

**原因**

1. 自启开关被关掉了（托盘里取消过勾，或首次运行时你手动关过）；
2. exe 被移动 / 改名 / 换了安装目录，注册表里的自启项还指向老路径；
3. 其实已经启动了 —— 自启模式下**只出托盘、不弹窗口**，如果你没展开"^"隐藏图标区，看起来就像没启动。

**解决**

1. 先看托盘隐藏区有没有图标。有就说明自启正常，只是没开窗口。
2. 没有图标就手动双击桌面图标启动一次，然后右键托盘，确认「开机自启」是勾上的。没勾就勾上（勾选后会立即写入登录项）。
3. 如果是挪过 exe 目录：壳每次启动时会检查自启项是否指向当前 exe，指向旧路径就自动重写一次（自愈）。所以**手动启动一次，再重启电脑验证**即可，不需要手工改注册表。
4. 想确认登录项是否存在，可以只读地看一眼注册表（不要手改）：`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下应有一条指向 `SnowLumaDesktop.exe` 的项，参数带 `--autostart`。

### 5.4 忘记 WebUI 密码

**现象**

控制台停在登录页，密码想不起来了。

**原因**

密码是 **SnowLuma 本体**校验的，桌面壳完全不参与：不读取密码文件、不做自动登录、不缓存密码。壳只做两件事——把页面显示出来、把 cookie 存在本机。

**解决**

按 SnowLuma 官方文档 / 其目录内的配置说明处理。需要强调的是：壳对 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64` 全程只读，你在那边怎么改密码、改配置，都不会被壳覆盖或干扰。

另外提醒一个常见误区：**删掉 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data` 并不能重置密码**，它只会清掉本机的登录 cookie，效果等于"退出登录"，密码本身还在 SnowLuma 那边。

### 5.5 关机卡住 / 关不掉机

**现象**

点开始菜单的"关机"后，系统长时间停在"正在关闭"。

**原因**

如果程序在窗口关闭事件里弹框询问，就会拦住系统的关机流程。

**解决**

这一点壳已经处理：系统注销 / 关机时 Windows 会发 `session-end` 事件，壳收到后立即放行，不会弹"关闭确认"框，也不会等待你的选择。

如果仍然出现卡住：

1. `Ctrl+Shift+Esc` 打开任务管理器，结束 `SnowLumaDesktop.exe`。这只结束壳，不碰 SnowLuma 的数据。
2. 记下发生时间，到 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\desktop.log` 找那个时间点前后的记录。

补充一句职责边界：关机时壳**不会**主动去停机器人进程（那是你点"关闭并停止机器人"时才做的事），机器人会随系统关机一起结束。

### 5.6 双击图标没反应 / 窗口不见了

**现象**

双击桌面图标，什么都没发生，或者窗口"跑到屏幕外面"了。

**原因**

- 壳是单实例的：已经有一个桌面版在跑（可能藏在托盘里），第二次双击会把已有窗口叫到前面，而不是开新窗口。
- 窗口位置来自上次关闭时保存的坐标；如果那之后你拔了副屏、改了缩放比例，坐标可能落在当前屏幕外。

**解决**

- 先看托盘，图标在那儿就点「打开控制台」。
- 窗口位置问题：壳在显示前会把窗口裁进当前屏幕的可见区域，正常不会跑丢；若确实发生，托盘「退出 SnowLuma」后删掉 `config.json` 里的 `windowBounds`（或整份删除），下次启动回到默认尺寸。

---

## 6. 给开发者

### 6.1 目录结构

```
snowluma-desktop\
├─ package.json               # 脚本入口与依赖；name/productName 决定 userData 目录名
├─ README.md
├─ src\
│  ├─ main.js                 # 唯一 require('electron') 的文件：组装所有 lib
│  ├─ splash.html             # 启动页（零外链）
│  ├─ offline.html            # 连不上服务时的兜底页（零外链）
│  └─ lib\
│     ├─ constants.js         # 纯常量，无任何 require
│     ├─ logger.js            # desktop.log 追加写，1MB 轮转
│     ├─ settings.js          # config.json 原子写（.tmp + rename）
│     ├─ app-root.js          # 校验 appRoot、读 runtime.json 推导 baseUrl
│     ├─ probe.js             # 端口探测、指纹校验、netstat 取 listenerPid
│     ├─ server.js            # 附着 / 启动 / 停止 / 重启机器人进程
│     ├─ window.js            # 窗口创建、边界裁剪、外链拦截
│     ├─ close-flow.js        # 关窗三选项 + 五条防线
│     ├─ tray.js              # 托盘菜单与状态刷新
│     └─ autostart.js         # 只走 setLoginItemSettings，含自愈
├─ build\
│  ├─ make-icon.mjs           # ffmpeg 出 RGBA + python stdlib 拼多尺寸 ICO
│  ├─ build.mjs               # @electron/packager JS API 打包 + 产物瘦身
│  ├─ install.mjs             # 复制到 <SnowLuma>\Desktop + 建三个 .lnk
│  ├─ icon.ico                # 生成物
│  └─ icon-256.png            # 生成物（文档用）
├─ scripts\
│  ├─ smoke.mjs               # 冒烟：require 全 lib + 最小单测 + 静态断言
│  └─ _m*.js                  # 各模块自检脚本
└─ dist\                      # 打包输出（不入库）
```

### 6.2 依赖与环境

| 项 | 版本 / 说明 |
| --- | --- |
| `electron` | `45.1.0`（devDependency，同时是运行时的 Chromium/Node） |
| `@electron/packager` | `^18.3.6`（devDependency，仅打包用） |
| 构建用 Node | ≥ 22（本机 v22.22.2），只跑 build/scripts |
| 运行时 Node | 不需要系统 node：壳 spawn 的是 SnowLuma 目录自带的 `node.exe`（v24.22.1） |
| 图标生成 | 需要 `ffmpeg` 和 `python`（只用标准库，不装 Pillow） |

装依赖：

```bash
cd <仓库目录>/desktop
npm i -D --registry=https://registry.npmmirror.com electron@45.1.0 @electron/packager@^18
```

### 6.3 构建命令

```bash
npm run icon         # → node build/make-icon.mjs，产出 build/icon.ico + icon-256.png
npm run smoke        # → node scripts/smoke.mjs，输出 PASS n / FAIL n
npm run build        # → node build/build.mjs，产出 dist/SnowLuma Desktop-win32-x64/
npm run install-app  # → node build/install.mjs，复制到安装目录并建快捷方式
```

各命令做什么：

| 命令 | 细节 |
| --- | --- |
| `npm run icon` | 用 `ffmpeg` 把 `client/logo.png` 缩成 16/24/32/48/64/128/256 的 RGBA 原始数据，再用 python 标准库给小尺寸补圆角 alpha，最后拼成多尺寸 ICO（32bpp BMP + AND mask） |
| `npm run smoke` | 依次 require 全部 `src/lib/*.js`，断言工厂函数存在；对 constants / probe / app-root / close-flow / server 跑 mock 单测（不打网络、不 spawn、不弹窗）；断言 splash/offline 无外链。退出码非 0 即失败 |
| `npm run build` | packager 参数：`platform: win32`、`arch: x64`、`asar: true`、`executableName: SnowLumaDesktop`、`appVersion: 2.4.2`、`icon: build/icon.ico`。产物后处理会删 `default_app.asar`、`LICENSES.chromium.html`，locales 只留 `en-US.pak` / `zh-CN.pak`；**保留** `libEGL.dll` / `libGLESv2.dll` / `d3dcompiler_47.dll` / `vk_swiftshader*`（远程桌面或无 GPU 环境缺了会白屏） |
| `npm run install-app` | 先 `taskkill /IM SnowLumaDesktop.exe /F`（失败忽略），再 `fs.cp` 递归复制，最后用 PowerShell `WScript.Shell` COM 建桌面与开始菜单两个 `.lnk`。**不写注册表**。支持 `--dry-run` 只打印计划 |

完整顺序（改动后从零出成品）：

```bash
cd <仓库目录>/desktop
npm run icon
npm run smoke
npm run build
npm run install-app
```

开发调试（直接跑源码，不打包）：

```bash
npx electron .
```

### 6.4 产物与安装位置

打包产物：

```
dist\SnowLuma Desktop-win32-x64\SnowLumaDesktop.exe
dist\SnowLuma Desktop-win32-x64\resources\app.asar
dist\SnowLuma Desktop-win32-x64\resources\icon.ico
```

安装后：

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\SnowLumaDesktop.exe
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\resources\app.asar
```

用户数据（`app.getPath('userData')`，由 `productName` 决定）：

| 文件 | 作用 |
| --- | --- |
| `config.json` | 壳的设置：`appRoot` / `closeAction` / `windowBounds` / `wasMaximized` / `autostartInitialized` |
| `desktop.log` | 壳的日志，`[YYYY-MM-DD HH:mm:ss] LEVEL msg` 单行格式，超 1MB 轮转为 `desktop.1.log` |
| `managed.json` | 壳自己启动的实例记录：`listenerPid` / `startedAt` / `appRoot`，用于区分"我启的"和"外部启的" |
| `Cookies` 等 | Electron 默认 session 数据，登录态在这里 |

### 6.5 如何改 `appRoot`

`appRoot` 指向 SnowLuma 本体目录，默认 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64`。两种改法：

**改法一（推荐）**：退出程序后编辑 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data\config.json`：

```json
{
  "appRoot": "D:\\Apps\\SnowLuma-v2.4.2-win-x64"
}
```

JSON 里反斜杠要写两个。改完重新启动。

**改法二**：直接启动程序。如果 `appRoot` 校验不通过，会弹出目录选择框让你挑；挑中的目录校验通过后会自动写回 `config.json`。

校验项（缺任何一条都会报中文错误并拒绝启动）：目录存在、`node.exe` 存在、`index.mjs` 存在、`config\` 目录可写。注意校验只做检查，**不会**向该目录写任何东西。

### 6.6 代码约定（改代码前必读）

1. **`src/lib/*.js` 一律不得 `require('electron')`。** 所有 Electron API（`Tray` / `Menu` / `nativeImage` / `dialog` / `app` / `BrowserWindow` / `shell` / `session` / `screen` / `net`）由 `main.js` 通过工厂函数参数注入。这样全部 lib 模块都能在纯 Node 下被 `smoke.mjs` 直接 require 和单测。`main.js` 是全工程唯一允许 `require('electron')` 的文件。
2. **lib 模块之间只允许依赖 `./constants.js`**，其余跨模块依赖一律走参数注入（例如 `server.js` 不认识 `probe.js` 的实现，只认它注入进来的四个方法）。
3. **不信任 `spawn` 返回的 pid。** 进程树里 `node → node.exe` 可能是两层，一律以 `netstat -ano` 解析出的 **listenerPid** 为准；`taskkill` 只杀 listenerPid。
4. **指纹校验不过就什么都不做。** `verifyServer` 失败意味着端口上不是 SnowLuma：既不 spawn（会端口冲突），也不 kill（会误杀）。
5. **`restart()` 必须先确认端口已释放再启动**，顺序反了必然 `EADDRINUSE`（SnowLuma 自身不处理这个错误）。
6. **关窗流程的五条防线缺一不可**：`isQuitting` 放行、`preventDefault()` 在 await 之前同步调用、`dialogOpen` 重入锁、`await` 之后复检 `win.isDestroyed()`、`session-end` 直接放行。少任何一条就会出现"弹窗叠三层""关不掉机""退出死循环"。
7. **不调用 `reg.exe`、不调用 `convert`**（前者本机被安全策略拦截，后者在 Windows 上是 NTFS 转换工具而不是 ImageMagick）。自启只用 `app.setLoginItemSettings`。
8. **不修改 SnowLuma 目录任何文件**，包括 `config/runtime.json`（只读不写回）。

---

## 7. 卸载

桌面版是免安装目录 + 两个快捷方式，没有卸载器，手动删干净即可。共 5 步：

**第 1 步：退出程序。** 托盘右键 →「退出 SnowLuma」。

**第 2 步：关掉开机自启。** 退出前先在托盘里把「开机自启」的勾去掉；如果已经退出了，重新打开一次、取消勾选、再退出。

**第 3 步：删除程序目录。**

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop
```

即 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop`。

**第 4 步：删除两个快捷方式。**

```
%USERPROFILE%\Desktop\SnowLuma 桌面版.lnk
%APPDATA%\Microsoft\Windows\Start Menu\Programs\SnowLuma 桌面版.lnk
```

后者展开是 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\SnowLuma 桌面版.lnk`。

**第 5 步（可选）：删除用户数据。**

```
%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data
```

即 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64\Desktop\data`。

- **留着**：以后重新装回来，登录态、窗口位置、自启设置都还在。
- **删掉**：等于清空壳的所有痕迹，包括登录 cookie（下次装回来要重新输密码）。

**关于 SnowLuma 本体：零改动。**

桌面壳从头到尾没有写入过 `%USERPROFILE%\Desktop\SnowLuma-v2.4.2-win-x64` 里的任何文件——不碰 `index.mjs`、不碰 `node.exe`、不碰 `config\*.json`、不碰数据目录。卸载桌面版之后，SnowLuma 本体完好如初，继续用浏览器访问 `http://127.0.0.1:5099` 就行，和使用桌面版之前完全一样。

如果哪天想换回纯浏览器，也不用卸载：直接不管桌面版，浏览器照常访问即可（只是会多一个托盘图标）。

---

## 8. 外观与右键菜单（与 WebUI 对齐）

### 右键菜单

WebUI 自带一套自定义右键菜单，但它只在

```
matchMedia('(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))')
```

成立时才启用。带触摸屏的机器上 `any-pointer: coarse` 为真 → 菜单被关掉。浏览器此时会退回 Chromium 的原生菜单，所以"右键有反应"；Electron 没有原生菜单，于是表现为**右键完全没反应**。

处理方式：壳在页面每次加载完成后注入一段补丁，只放行「含 `any-pointer: coarse`」的那条查询，让 WebUI 自己的菜单出现 —— 风格天然一致，不需要另做一套。如果你在 WebUI 设置里关掉了「自定义右键菜单」，壳会自动提供一份原生菜单兜底（复制/粘贴/全选/复制链接/刷新/检查元素）。

**已知联动问题（已修）**：壳先加载 `splash.html` 再加载 WebUI，两者原本在同一条导航历史里，所以点右键菜单的「返回上一页」会退回启动页，永远停在「正在检查服务状态」。现在载入控制台成功后会调用 `webContents.clearHistory()` 清掉启动页条目，`history.back()` 不会再跑到启动页；启动日志里可验证 `history.length` 由 2 变为 1。

### 标题栏与窗口底色

- 窗口标题栏跟随 WebUI 的明暗设置（`config/ui.json` 的 `appearance.mode` 与 `palette`）：页面深色则标题栏深色，反之亦然。壳会监听 `config/ui.json` 的变化（250ms 防抖）并重新读取；窗口重新获得焦点时也会复查一次作为兜底。
- 窗口底色取 WebUI 自己的 `theme-color`（浅色 `#f4f7fb` / 深色 `#0a0f1a`），避免拉伸窗口时闪出白边。
- 说明：Windows 原生标题栏只支持「浅色/深色」两档，**不能**任意指定颜色。要做到与页面完全同色，需要改成无边框 + 自绘标题栏，会侵占 WebUI 顶部工具栏的位置，因此没有采用。

### 关闭确认框

自绘而非系统弹窗：432px 宽、高度按内容自适应（浅色约 179px、带外部实例提示约 204px）、14px 圆角、跟随明暗与强调色。系统弹窗的字体/圆角/按钮排布与 WebUI 完全不同，而且长文案会把它撑成一条很宽的横条。

---

## 9. 已知限制

- **体积实测 304 MB（不是最初估计的 180 MB）。** 原因是 Electron 45 把大部分 Chromium 组件静态链进了主程序，`SnowLumaDesktop.exe` 单文件就有 239 MB，剩下的才是 `dxcompiler.dll`(25 MB)、`resources.pak`(13 MB)、`icudtl.dat`(11 MB) 等。已做过的瘦身：删默认应用壳、删 Chromium 许可证全文、locales 只留中英。想再降只能换更老的 Electron 大版本（约 200 MB），功能上没有收益，因此没有这么做。
- **不会出现 CMD / Windows Terminal 窗口。** 壳自身是 GUI 子系统（PE subsystem = 2），没有控制台；拉起机器人时不直接 spawn，而是走 `resources\launch-hidden.vbs`（`wscript` + `SW_HIDE`）给子进程一个**隐藏的控制台**，让 SnowLuma 内部再 fork 出来的进程继承它 —— 否则那个孙进程会因为「父进程没有控制台」被 Windows 新分配一个可见窗口（Win11 上表现为一个标题为 `node.exe` 的 Windows Terminal）。若 `wscript` 被安全软件拦截，会自动回退为直接启动，此时可能出现控制台窗口。
- **托盘「退出」会连同机器人一起退出。** 机器人由壳拉起时，它处在 Electron 的 job 对象里，壳进程结束时 Windows 会把子进程一并回收（约 4 秒后端口释放）。所以：**关窗口（隐藏到托盘）→ 机器人继续在线；托盘「退出」→ 机器人下线**。想要机器人脱离壳独立常驻，用 `launcher.bat` 或计划任务启动，壳会以「附着」模式连上去，此时退出壳不会影响它。
- **运行内存实测约 550 MB（4 个进程合计）。** 其中渲染进程占大头（WebUI 每 3 秒轮询一次）。这是 Chromium 系壳的固有成本，和用 Edge 打开同一页面处于同一量级。
- **未做代码签名。** 首次运行时 Windows SmartScreen 可能弹「Windows 已保护你的电脑」。处理方式：点「更多信息」→「仍要运行」。这不是病毒提示，只是因为没有购买代码签名证书。
- **只支持 Windows x64。** 产物是 `win32-x64`，没有 arm64、没有 32 位、没有 macOS/Linux 版本。
- **没有自动更新。** 升级需要重新打包 + 重新安装（`npm run build` → `npm run install-app`），安装脚本会先结束旧进程再覆盖文件。
- **不做自动登录。** 不读取密码文件、不注入凭据，每次会话过期都需要你手动输密码。
- **依赖 SnowLuma 本体存在。** 如果 SnowLuma 目录被移动或删除，启动时会弹目录选择框或报错；把目录挪回去，或在 `config.json` 里改 `appRoot` 即可。
- **机器人进程的生命周期是"半托管"的。** 壳能识别自己启动的实例（`managed.json` 里的 listenerPid），也能识别外部启动的实例；对外部实例执行"停止"时会给出更重的警告，但仍会尝试结束它。
