# MPEP

English | [简体中文](README.zh-CN.md)

MPEP adds collapsible tool output, task lists, and multi-agent workflows to Pi’s terminal without modifying Pi’s source code.

![Demo with sample data: Pi groups tool calls as they run, then expands the summary on double-click](assets/mpep-hero.gif)

Tool calls collapse automatically at the end of each turn; double-click the summary to expand them. The demo shows user message bubbles and enhanced Markdown rendering in the `mpep-blue` theme.

## Quick start

```bash
# Install
pi install git:github.com/mocha114514/my-pi-extension-plugin

# Update an existing installation
pi update git:github.com/mocha114514/my-pi-extension-plugin
```

- Open `/m-mng` to choose which extensions to enable, then run `/reload` to apply changes.
- Use `/m-lgg` to choose English, Simplified Chinese, or automatic language detection.
- For mouse navigation and previews, set **TUI mode** to **fullscreen** in `/settings`.

<details>
<summary>View recommended fullscreen settings</summary>

![Pi’s fullscreen settings with the scrollbar hidden and copy on select disabled](assets/fullscreen-settings.png)

</details>

## Working in Pi

**Review changes.** Double-click the Git section of the status line to browse your working tree and commit history. Select a file to see its diff.

<details>
<summary>Watch: from the status line to a file diff</summary>

![Opening the Git preview and inspecting changes in a file](assets/git-preview.gif)

</details>

**Track progress.** Ask Pi to break a goal into tasks with dependencies. `/m-list` shows or hides the checklist, which survives context compaction.

<details>
<summary>See task progress and prerequisites</summary>

![A checklist showing completed tasks and which tasks depend on them](assets/task-list.png)

</details>

**Delegate work.** Pi can hand off a specific task to a subagent with its own context. In **Christina Mode**, you talk to a foreground assistant that coordinates multiple background workers.

`Alt+R` opens the Christina Mode panel. The mode is off by default. Once enabled, it stays on for the rest of that session.

<details>
<summary>Watch: checking background worker status in Christina Mode</summary>

![Christina Mode showing the status of background workers](assets/christina-mode.gif)

</details>

**Compare usage.** Run `/m-usg 7` to compare token counts, cache hit rates, and costs by model over the last seven days. Click a model to edit its rates.

<details>
<summary>See the usage report by model</summary>

![Token usage, cache hit rates, and costs for each model](assets/usage.png)

</details>

### More features

- Jump between turns, hover over shortened paths to see them in full, or export the current conversation branch as searchable HTML with `/m-export`.
- Manage session reminders with `/m-tips`. Pi can request context compaction at a task boundary and resume afterward.
- MPEP flags deletion attempts for approval and sends desktop notifications when a run finishes or fails.
- For each `openai-responses` model, you can enable WebSocket transport and built-in web search with citations separately.

## Uninstall and data

```bash
pi remove git:github.com/mocha114514/my-pi-extension-plugin
```

MPEP stores preferences and usage history in `~/.pi/agent/mpep-cache/` (or `$PI_CODING_AGENT_DIR/mpep-cache/` if set). Project-local installs share this per-user directory.

You can delete that directory separately after uninstalling. This won’t remove checklists or reminders saved in Pi sessions, price edits in `models.json`, or exported HTML files.

## Credits

The TPS extension is based on the implementation in the official [Pi](https://github.com/earendil-works/pi) repository. The default subagent prompt design draws on [omp](https://github.com/can1357/oh-my-pi).

## License

[MIT](LICENSE) · Copyright (c) 2026 mocha114514
