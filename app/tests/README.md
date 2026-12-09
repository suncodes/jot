# 测试入口

自动化使用临时笔记库和隔离用户配置。常规测试使用本地假模型，真实模型只在指定的 `llm/` 专项使用虚构资料。

## 当前发行定向入口

在 `app/` 执行：

```powershell
pnpm typecheck
pnpm test:release
pnpm app:dist
pnpm test:packed open-source-release.spec.ts
```

`test:release` 覆盖系统密钥及设置失败、三种模型协议的流式工具调用、推理参数、预算与压缩、内容范围、固定与导航数据、预装技能真实加载和工具链、版本标签及公开源码导出。

`open-source-release.spec.ts` 针对实际 `dist/win-unpacked/Jot.exe`，分别使用 Chat Completions、Responses 和 Anthropic Messages，检查版权文件、完整能力资源、建库、灵感、助手读写、密钥加密及重启后的持久化。只连接测试进程提供的本地假服务。通过 `JOT_PACKED_EXE` 可以选择另一个候选包。

多渠道模型配置和会话路由由 multi-models.test.ts 定向覆盖，包括跨协议历史延续、在途工具快照、默认继承、删除后明确报错和会话压缩模型。

模型表单和标签页右键另使用 `pnpm test:chrome` 验证渠道和模型增删、未保存连接测试、默认模型、保存与重新加载、窄窗布局、批量关闭及保存失败保护、助手切换和历史恢复。使用本机 Google Chrome，找不到时可设置 `JOT_CHROME_EXE` 指向 `chrome.exe`，不会回退到 Edge。`tests/chrome/` 提供真实表单入口，后端使用隔离 Core 和本地原生协议假服务。

## 按改动选择测试

- `unit/`：服务和共享契约，使用 `pnpm exec vitest run tests/unit/具体文件.test.ts`。
- `e2e/`：源码 Electron 交互，先构建，再指定相关 Playwright 文件。
- `packed/`：真实发行包和配套资源，明确指定场景，不默认全跑所有历史阶段。
- `llm/`：需明确配置的真实模型专项，不是普通 PR 的默认检查。
- `perf/`：性能专项，按需要运行。
- `integration/cloud-live.test.ts`：用户明确授权后执行 `pnpm test:cloud-live`，使用本机已配置 S3 的隔离前缀验证 32 MiB／64 MiB 随机附件的上传、增量、恢复与 SHA-256，结束时清理本次对象及其可访问的历史版本。默认测试不收集此文件；多连接时通过 `JOT_CLOUD_SOURCE_VAULT_ID` 指定来源库，`JOT_CLOUD_LIVE_SIZES=50,51` 可调整诊断大小（单位 MiB），`JOT_CLOUD_LIVE_EXTRA_BYTES=1` 可验证精确边界。真实服务会产生流量，凭证仅经隔离 Electron 进程传入内存。摘要输出到终端，临时报告随工作区测试数据一起清理；正式结论写入项目实施文档。

分片上传改动运行 `pnpm exec vitest run tests/unit/cloud-multipart.test.ts tests/unit/cloud.test.ts`，覆盖阈值、8 MiB 分片／3 并发、失败片单独重试、取消及创建中取消、完成失败、Abort 权限错误、任务字节进度和流式下载取消。真实大附件专项可设置 `JOT_CLOUD_LIVE_SIZES=64,256` 和 `JOT_CLOUD_LIVE_CANCEL=1`；校验备份恢复外，还验证取消后应用自行清理 multipart 会话，最终清理当前对象、可访问历史版本和测试前缀下的未完成会话。

增量检查运行 `pnpm exec vitest run tests/unit/cloud-incremental.test.ts`，直接统计内容工作线程、目录枚举与 SQLite Backup API 的调用：无变化周期不调用这些入口，明确修改的文件仅处理该路径，未变大附件不重读。覆盖启动缓存、属性校准补漏、低频全量校验、同连接／外部数据库写入、目录移动删除、在途变化、失败缓存不提交和丢失对象按需补传。真实 S3 专项也断言无变化时文件读取列表为空，笔记增量只读取对应文件。

文件级同步运行 `pnpm exec vitest run tests/unit/cloud-conditional.test.ts tests/unit/cloud-sync-plan.test.ts tests/unit/cloud-sync.test.ts`，覆盖条件写入兼容、过期与竞争拒绝、独立基线、属性关联、首次关联预览、双端冲突、删除与离线复活保护、head 提交确认丢失、正文和属性间中断、下载校验及取消恢复。增量场景检查新下载附件的最终属性缓存，以及本地无变化时只获取远端 head、复用版本清单。

首次使用流程运行 `pnpm exec vitest run tests/unit/cloud-onboarding.test.ts`，覆盖同一 S3 独立上传多库、口令查找和更换、新目录加入、替换保留原库、下载校验、取消重试及后续双向同步。Chrome 同步专项通过两端界面验证上传、设置共享口令、下载并打开和替换确认。

`tests/unit/cloud-retention.test.ts` 覆盖旧恢复点确认、默认期限、最新恢复点保护、并发清理与上传结果，以及清理后的完整恢复。Chrome 云端专项还覆盖无连接配置的邀请加入、分开的保存和测试、按名称恢复及保留期限确认。

`pnpm test:chrome cloud-sync.chrome.spec.ts cloud-backup.chrome.spec.ts` 使用 Google Chrome 检查同步操作、草稿保护和冲突副本，并强制延迟旧响应，验证新进度不会回退。真实服务经授权后运行 `pnpm test:cloud-sync-live`，默认两个隔离设备同步 64／256 MiB 随机附件并验证哈希、冲突保留两份和删除传播；可用 `JOT_CLOUD_LIVE_SYNC_SIZES=1` 缩小协议回归流量。该测试复用原隔离凭证和清理工具，不操作既有备份；原 `pnpm test:cloud-live` 默认继续只运行备份专项。

目录中保留了一些历史阶段场景。它们不是当前全部功能均通过的证明；遇到过期目录或交互预期时先核对当前产品边界，不增加兼容逻辑来迎合旧断言。原型专项场景已删除，不作为发行测试入口。

测试结果、截图和打包候选属于临时产物，不提交到公开源码。验证报告应写清实际执行的范围，不将定向测试称为全量验收。

临时笔记库、Chrome 用户数据、截图和诊断输出必须放在工作区 tmp/ 下。Chrome 测试使用独立浏览器用户目录，关闭浏览器后清理；其余临时产物在任务结束时按实际创建清单清理。禁止将任务临时文件放到 C 盘或系统临时目录。

工作日报真实模型专项在 `app/` 执行 `pnpm verify:llm --no-cache tests/llm/work-reports.llm.test.ts`。测试使用工作区开发模型配置和临时 CLI 会话，覆盖普通日报、跨日补记及次日接续。
