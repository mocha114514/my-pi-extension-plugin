# MPEP

[English](README.md) | 简体中文

MPEP 是一套 Pi 终端扩展，支持折叠工具输出、跟踪任务和多代理协作，无需修改 Pi 源码。

![示例数据演示：Pi 逐步合并工具调用，双击摘要后展开详情](assets/mpep-hero.gif)

每轮结束后，工具调用过程会自动收起，双击摘要即可展开。演示使用 `mpep-blue` 主题，展示了用户消息气泡和增强的 Markdown 渲染效果。

## 快速入门

```bash
# 安装
pi install git:github.com/mocha114514/my-pi-extension-plugin

# 更新已有安装
pi update git:github.com/mocha114514/my-pi-extension-plugin
```

- 输入 `/m-mng` 选择要启用的插件，再运行 `/reload` 使更改生效。
- 输入 `/m-lgg` 选择简体中文、英文或自动检测语言。
- 推荐在 `/settings` 中将 **TUI mode** 设为 **fullscreen**，方便用鼠标导航和预览。

<details>
<summary>查看全屏模式推荐设置</summary>

![Pi 全屏设置：隐藏滚动条，关闭选中即复制](assets/fullscreen-settings.png)

</details>

## 使用场景

**查看代码变更。** 双击状态栏的 Git 区域，浏览工作区和提交历史，点选文件即可查看 Diff。

<details>
<summary>观看演示：从状态栏打开工作区，查看文件差异</summary>

![从 Git 预览面板打开文件，查看具体改动](assets/git-preview.gif)

</details>

**跟踪任务进度。** 让 Pi 把目标拆成有依赖关系的任务，用 `/m-list` 展开或收起清单。上下文压缩后，清单依然保留。

<details>
<summary>查看任务进度和前置依赖示例</summary>

![任务清单中的完成状态和依赖关系](assets/task-list.png)

</details>

**分派工作。** Pi 可以把单项任务交给拥有独立上下文的子代理。开启 **Christina 助手模式** 后，你与前台助手对话，由它协调多名后台员工。

按 `Alt+R` 打开助手模式面板。该模式默认关闭，一旦开启，本次会话内就不能再关闭。

<details>
<summary>观看演示：在 Christina 助手模式下查看后台员工状态</summary>

![Christina 助手模式展示各后台员工的工作状态](assets/christina-mode.gif)

</details>

**对比模型用量。** 输入 `/m-usg 7` 查看近七天各模型的 Token 用量、缓存命中率和费用。点击模型名还可以修改单价。

<details>
<summary>查看按模型汇总的用量报表</summary>

![各模型的 Token 用量、缓存命中率和费用](assets/usage.png)

</details>

### 其他功能

- 在对话轮次间跳转，悬停查看完整文件路径，或用 `/m-export` 将当前会话分支导出为可搜索的 HTML。
- 用 `/m-tips` 管理会话提醒。Pi 可以在任务告一段落时主动请求压缩上下文，随后继续工作。
- 检测到删除操作时会请求审批。任务完成或失败时会发送桌面通知。
- 对使用 `openai-responses` 的模型，WebSocket 传输和带引用的内置网页搜索可分别按需开启。

## 卸载与数据

```bash
pi remove git:github.com/mocha114514/my-pi-extension-plugin
```

MPEP 的偏好设置和用量记录保存在 `~/.pi/agent/mpep-cache/`。若设置了 `PI_CODING_AGENT_DIR`，则保存在该目录下的 `mpep-cache/`。项目级安装也共用这份用户数据。

卸载后可按需手动删除 `mpep-cache/`。这不会清除 Pi 会话中保存的清单和提醒、`models.json` 中修改的模型单价或已导出的 HTML 文件。

## 致谢

TPS 插件基于 [Pi](https://github.com/earendil-works/pi) 官方仓库的实现，默认子代理提示词的设计参考了 [omp](https://github.com/can1357/oh-my-pi)。

## 许可证

[MIT](LICENSE) · Copyright (c) 2026 mocha114514
