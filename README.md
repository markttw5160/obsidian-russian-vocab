# Russian Vocab for Obsidian

An Obsidian desktop plugin for gaokao Russian vocabulary drills: four question types with per-type accuracy tracking, spaced repetition, and daily backups. Note: the bundled word list file (words.json) is not included in this repository.

More study tools by the author on Xiaohongshu: 皓天科技工作室

---

# 俄语单词 1.1.0

桌面专用。词表 1,404 词，默认每天最多补 10 个新词。今日复习先做已到期词，错词优先出现在练习队列。

- **四题型**：俄译中（翻卡后自评）、中译俄（选择）、句中选词（选择原形）、拼写（输入俄语）。各自显示正确率和实际作答数。随机抽背可不评分。
- **复习**：间隔为 1、3、7、14、30、60 天。手动掌握的词 60 天后进入维护队列。词条历史可撤销掌握，即时回到今日队列。
- **来源**：教材卷册和课次来自本地词表。用法、词形、重音和已有例句均标词表来源。词表只有 2 个词带例句。句中选词也可使用词表原有的用法短语，按原文词形核对。缺发音素材时，优先使用设备已安装的俄语语音，并明确标为系统发音。
- **备份**：首次打开当天自动生成快照，插件运行时会检查跨日。设置或命令面板可导出和导入 JSON。导入先预览匹配及未匹配数，按词条识别新格式，按原有次序兼容旧 data.json。重复导入合并事件。对应不到的条目随导出保留。设置可恢复导入前快照。
- **未过关词**：默认自动写入俄语-未过关单词.md。错词连续答对两次后移出。面板可另生成 Markdown 打印词表。
- **快捷键**：Alt+1–4 切换题型，空格翻卡，数字键选择或评分，Enter 检查拼写或继续。命令面板可为备份、打印、历史和各题型绑定快捷键。

首次迁移保存 progress-backups/before-upgrade.json。普通备份与导入回滚快照都位于插件的 progress-backups 内。基础词表 words.json 随安装包分发。
