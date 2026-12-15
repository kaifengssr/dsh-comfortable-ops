# 更舒服的操作

DSH 插件。对DSH平时操作比较难用的点进行了优化，如删除会话、立刻重启、自动计划等

![更舒服的操作](assets/screenshot-1.png)

## 插件内容

- **删除对话**：右键删除，确认后把这个会话 id 的本地目录和投影缓存删掉，工作区里的置顶、归档、成员记录也一起清掉，不然侧栏过一会儿又会闪出。启动时会清理那种文件已经没了、只剩工作区记录的幽灵会话。
- **完整重启**：点一下就直接完整重启。会完全关闭后再打开，因为我没有找到直接接入原生重启的地方。
- **设置**：左侧栏“更舒服的操作”里有自动计划、防删除档位、忽略的版本和完整重启。
- **工具气泡**：主对话里工具在跑的时候，上面有计时显示该工具运行了多久，如果不想跑了能点 X 取消。
- **更新**：能忽略左下角的更新提示。
- **防删除**：四档，关 / 提示词自检 / Agent 自证 / 用户确认。
- **自动计划**：开了以后，默认模式下每个新请求前会自动进一次计划模式，防止大肥鱼一上来就动手；执行中插话不会再进一次。默认没开。

## 几个要知道的

- 删除不检查当前会话是不是正在运行。文件被占用删不掉会报错，那种就重启后再删。
- 兼容 `0.2.2-rc.5`；`0.3.0` 只做了接口适配，没实机装过。



## 安装

打开 DSH 侧栏的「插件」页，选择安装本地插件，指向解压后的包目录
（或粘贴仓库的 git 地址）。Host 会直接加载；界面没出现就刷新页面，还不行再完全退出 DSH 重开。

如果装了 dsh 命令行，也可以（手头有 tgz 时）：

```
dsh plugin add file:<绝对路径>\<插件包>.tgz
```

用 CLI 装完，重启 DSH 最稳。

更多细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## License

MIT，见 [LICENSE](LICENSE)。

---

# Comfortable Ops

A DSH plugin. It smooths over the parts of DSH that are annoying to use, like deleting chats, restarting right away, and auto plan.

## What's in it

- **Delete a chat**: Right-click, delete, confirm. It removes that session id's local directory and projection cache, plus the workspace pin/archive/membership records, so the sidebar doesn't flash the row back in a moment later. On startup it also cleans up ghost sessions whose files are gone but whose workspace row is still there.
- **Full restart**: One click and it does a full restart. It shuts DSH down completely and opens it again, since I couldn't find a native hook for restarting it directly.
- **Settings**: Under "更舒服的操作" in the left sidebar: auto plan, delete-protection levels, ignored versions, and full restart.
- **Tool bubble**: When a tool is running in the main conversation, a timer above shows how long it's been running. If you don't want it to keep going, hit the X to cancel.
- **Update**: Lets you ignore the update notice in the bottom-left.
- **Delete protection**: Four levels: off / prompt-only self-check / agent self-check / user confirmation.
- **Auto plan**: When it's on, every new request in default mode gets a plan-mode pass first, so the big fat fish doesn't charge straight into doing things. Messages sent while a turn is running don't add another plan. Off by default.

## A few things to know

- Deleting doesn't check whether the session is currently running. If a file is locked and can't be removed, it reports an error; restart and delete again.
- Works on `0.2.2-rc.5`; `0.3.0` only got interface-level adaptation, not a real install test.


## Install

Open the **Plugins** page in the DSH sidebar, choose to install a local plugin, and point it at the unzipped package directory (or paste the repository's git address). The host side loads it right away; if the UI doesn't show it, refresh the page. If it still doesn't, fully quit and reopen DSH.

If you have the `dsh` CLI, you can also run (when you have a tgz):

```
dsh plugin add file:<absolute path>\<plugin package>.tgz
```

With the CLI, restart DSH afterwards to be safe.

More details: [docs/DETAIL.md](docs/DETAIL.md).

## License

MIT, see [LICENSE](LICENSE).
