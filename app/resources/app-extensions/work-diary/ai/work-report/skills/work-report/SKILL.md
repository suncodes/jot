---
name: work-report
description: 生成或更新工作日报、周报、月报及 OKR 进展，日报和周报附同文档简报，支持独立评阅已有日报或周报。
required_tools: [read, find_files, list_directory, app_help, app_manage]
---
# 正式工作报告

先确定报告类型、日期和用户材料范围，再加载对应规则。默认简体中文，面向主管说明事实、结果和下一步。

## 读取本次规则

生成日报、周报、月报或 OKR 进展前，调用 use_skill，name 使用本技能的完整标识（默认 work-report:work-report），path 按本次类型选择：

| request.kind | path | 规则 |
|---|---|---|
| daily | references/daily.md | [日报](references/daily.md) |
| weekly | references/weekly.md | [周报](references/weekly.md) |
| monthly | references/monthly.md | [月报](references/monthly.md) |
| okr | references/okr.md | [OKR](references/okr.md) |

例如生成日报时传 `{"name":"work-report:work-report","path":"references/daily.md"}`。读取本入口时省略 `path` 或传 `SKILL.md`。生成报告前先加载对应规则。补充或删减已有报告时，结合本轮要求和同一对话中已经确定的范围，保留用户未要求变动的内容。

## 评价已有日报或周报

用户只要求评分时，用 `use_skill` 加载 [三维评分](references/scoring.md)。直接读取指定成稿。只给日期时，按工作日记配置和 `prepare` 找正式报告。要求评最近几篇时，在正式报告目录按报告日期或周报结束日选实际存在的文件。用用户指定的补充材料核对证据。只指定成稿时，以其正文为依据。把报告期间、三维分数、理由和待核实事项返回到对话，此流程只读取材料。

## 路径与取材

用 app_help 的 group=work_reports 查询分组；查询单项使用 name=work_reports.write 等实际完整名称。返回的 parameters 是 args 的结构，example 是 app_manage 的完整参数，可按实际值填入。`prepare` 返回的 `source` 不要改成路径对象，保存时沿用它。

1. 用 work_reports.profiles 查询入口名称、启停和公开 paths。多入口按用户选择；配置损坏需说明，不能当作未配置。
2. `work_reports.prepare` 的 `request.kind` 从上表选择。只有一个配置完整的入口时可省略 `source`，多入口使用实际的 `extensionId` 和 `profileId`。未指定日期可省略 `date`。后续沿用返回的 `source` 和 `request`，避免重新手拼路径或跨午夜改变周期。
3. 没有入口时使用用户明确的 paths，例如 {"kind":"paths","paths":{"root":"content/实际工作根","draftDirectory":"草稿/{{yyyy}}年{{MM}}月","reportDirectory":"正式/{{yyyy}}年{{MM}}月","filename":"{{yyyy}}-{{MM}}-{{dd}}.md","worklogDirectory":null}}。不猜固定目录，不要求安装应用插件，也不另存 AI 配置。

prepare 只计算候选，不代表文件存在。path 是正式目标，days 是逐日草稿和正式日报，months 含原始 OKR、正式 OKR 和月报，weekly 是相交周报的实际路径。跨月／年使用这些路径，不手算另一套目录。省略日期取本地今天，周报周一至周五，当前周／月截至今天；周报归实际结束日所在月。

用 find_files／list_directory 核对候选，再 read 当前正文；有 nextRead 时继续读取需要范围。工程日志从 worklogDirectory 按“工程名/YYYY/YYYY-MM/YYYY-MM-DD.md”查找，空值不扫描全库猜来源；用户明确指定的外部目录可用绝对路径读取。目录缺失只说明来源缺失，不代表当天没有工作。用户 @ 与“仅根据材料”约束所有读取；prepare 不扩大权限，材料不足时说明或询问。必要时先读已有正式目标以保留人工说明，严格范围外不能回读旧内容。

## 事实与保存

草稿决定日报主线。生成或重新汇总日报时，默认用 `work_reports.activity` 读取目标日的相关活动摘要及新增证据，按日报规则决定是否回溯原始 CLI 会话。用户明确提到加班、跨日补记或要求并入上一日未汇报的进展时，再扩展到前一日。周月报优先汇总正式日报或周报，OKR 从正式材料提炼进展。区分计划、分析、实现、静态校验、真实联调和发布，同一成果只写一次。

生成或重做完整日报、周报时，起草前用 `use_skill` 加载 [三维评分](references/scoring.md)，按报告期间核对目标、交付和验证证据，合并重复事项，再组织正文。定稿前复核事实和阶段，保留关键阻塞与待验收项，随后给三维参考分。局部修改只复核受影响的内容。报告正文和评分分别放在正式文件与对话中。

## 同文档简报

完整日报和周报定稿后，从详稿提炼一节 `## 简报`，作为同一文档的最后一节，随详稿一次保存。详稿的来源与引用放在简报之前。各类型规则给出三级标题，用户指定格式优先。简报自身可直接转发。

- 日报简报通常约 200–300 字，周报约 300–500 字，按项目数量调整。计划归并本期已记录的目标。进展用业务名按项目组织，每个项目优先用一条写主要成果和当前阶段。后续写优先行动，保留会影响交付的待验证项。
- 省略实现细节、过程数字、命令、提交号、来源链接和评分。数字只保留能说明主要交付规模或验收结论的少量指标。按证据选状态用语，例如「已完成需求沟通」「已确认方案」「已发布测试环境，待实际导入验证」。缺少明确计划时简述材料缺口，下一步沿用详稿有依据的安排。
- 重做时替换同名章节。局部修订影响已有简报时，只同步对应事实及后续。读取报告作为后续汇总或评分材料时，详稿和简报里重复的事实只采用一次。

## 保存和回读

用户要求生成或更新正式报告时，调用 `work_reports.write`，沿用 `source` 和 `prepare` 返回的 `request`。`body` 只放正文。需要跨轮累积的日报事项使用单独的 `coverage` 参数。应用保留正式目标原有属性并回读核对。日报写入参数示例。

~~~json
{"operation":"work_reports.write","args":{"source":{"kind":"profile","extensionId":"work-diary","profileId":"today"},"request":{"kind":"daily","date":"2026-11-24"},"body":"# 工作日报\n\n已完成接口联调。","coverage":{"covered":["接口已联调"],"deferred":[]}}}
~~~

示例的入口、日期和正文须换成本次实际值。app_manage 只接收一个完整 JSON 参数对象；正文换行、引号按 JSON 转义，JSON 外不要附带说明文字或第二个对象。调用失败先按错误和 app_help 修正，不原样重复失败参数。

不使用普通 write_files 代替正式报告操作，也不传 path、skipConfirm；草稿和草稿 OKR 不随之修改。用户只要建议／对比／不保存时只回答。

工作日报默认采用可直接转发的正文，去掉来源栏目、脚注、本地路径和会话标识。用户明确要求提供依据时，在对话中给出，或按用户指定写入正文。周报、月报和 OKR 保留对应规则的引用口径。以 `updated` 和 `failed` 判断保存结果。

## 完成前检查

1. 核对本次请求与实际目标：类型、日期／范围、路径是否一致，草稿是否保持。
2. 保存成功后用 read 回读最终报告，核对结构、关键事实和阶段。完整日报和周报同时核对简报只出现一次且与详稿一致。长报告继续读取相关部分，局部修改只核对受影响的段落。
3. 正式目标在严格材料范围外时，不扩大读取范围；依据保存工具的回读一致结果，核对本轮提交正文。说明材料缺口，不能为填满章节编造计划或 OKR。
4. 若有遗漏，在本次授权内定向修正后再核对；无法完成时如实说明。完成后返回实际正式文件链接与仍缺少的材料，不向用户罗列内部检查步骤。
