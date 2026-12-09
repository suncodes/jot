# 开发与定向测试

## 环境

当前目标是 Windows x64，使用 Node.js 24.x 和 pnpm 9.15.4。锁文件是 `app/pnpm-lock.yaml`，包管理配置使用 hoisted 布局，以便 Electron 原生依赖打包。

```powershell
cd "app"
pnpm install --frozen-lockfile
pnpm dev
```

项目默认使用 npm 和 Electron 官方下载源。受网络限制时可自行配置包管理器或 `ELECTRON_MIRROR`，不要把组织内部镜像和凭证写回公开配置。

开发模型可在界面填写，或从仓库根目录 `.env.example` 创建 `.env`。`JOT_NO_DOTENV=1` 禁止读取开发文件；发行版本身不读取 `.env`。测试使用隔离的 `JOT_USER_DATA` 和临时笔记库。

## 常用命令

| 命令（在 app 中） | 用途 |
| --- | --- |
| `pnpm typecheck` | 主进程、共享契约、测试与 Vue 类型检查 |
| `pnpm lint` | 静态检查 |
| `pnpm test:release` | 开源发行入口和相关文件、设置、技能的定向回归 |
| `pnpm exec vitest run tests/unit/model-protocols.test.ts` | Responses、Anthropic 原生流式、工具、推理、预算及压缩 |
| `pnpm test:chrome` | 使用本机 Chrome 验证模型协议表单与窄窗布局 |
| `pnpm exec vitest run tests/unit/work-reports.test.ts` | 指定业务单元 |
| `pnpm exec vitest run tests/unit/cloud.test.ts` | S3 签名请求、分页、增量快照、WAL 恢复、取消与重试 |
| `pnpm exec vitest run tests/unit/cloud-multipart.test.ts` | 分片阈值、大小／并发、失败片重试、取消清理与流式下载字节进度 |
| `pnpm exec vitest run tests/unit/cloud-incremental.test.ts` | 增量读取／暂存次数、属性补漏、缓存恢复、数据库写入检测与在途事件 |
| `pnpm test:chrome cloud-backup.chrome.spec.ts` | 显式 Chrome 验证云配置、后台备份、历史恢复及保存保护 |
| `pnpm test:cloud-live` | 明确授权后，用已配置 S3 的隔离前缀验证真实大附件、增量和恢复；会产生网络流量 |
| `pnpm exec vitest run tests/unit/cloud-conditional.test.ts tests/unit/cloud-sync-plan.test.ts tests/unit/cloud-sync.test.ts` | 条件兼容、三方比较、双设备收敛、删除、冲突、取消和逐项恢复 |
| `pnpm exec vitest run tests/unit/cloud-onboarding.test.ts` | 自动发现、按名称选择、预览确认、独立开关与连接状态 |
| `pnpm test:chrome cloud-sync.chrome.spec.ts cloud-backup.chrome.spec.ts` | 显式 Chrome 验证首次关联、预览、草稿保护、冲突副本及旧响应排序 |
| `pnpm test:cloud-sync-live` | 授权后的真实 S3 条件竞争和双设备 64／256 MiB 同步、冲突、删除及清理 |
| `pnpm build` | 主进程、预加载和界面构建 |
| `pnpm exec playwright test --config playwright.packed.config.ts open-source-release.spec.ts` | 现有发行包的隔离冒烟 |
| `pnpm app:dist` | Windows x64 安装器及 win-unpacked |
| `pnpm release:artifacts` | 整理 ZIP、安装器和 SHA256 |
| `pnpm licenses:generate` / `pnpm licenses:check` | 生成／核对第三方版权清单 |

改动文件工具就测试实际文件读写、范围和结果；改动设置就测试持久化与失败路径；UI 改动选相关 Electron 场景。只在新风险或失败需要时扩大范围，不默认运行所有历史用例或真实模型验证。

`test:chrome` 使用已安装的 Google Chrome，不使用 Edge；自动查找常见安装位置，也可通过 `JOT_CHROME_EXE` 指定 `chrome.exe`。表单通过隔离后端连接本地假模型，不读取真实模型密钥或笔记库。

`app/tests/` 中包含不同阶段的场景；默认 `pnpm test` 会收集全部单元，不能将历史用例直接等同当前发布门槛。当前发行验证入口为 `test:release` 和指定发布冒烟，见 [测试说明](../app/tests/README.md)。

## 公开源码

当前工程作为正式开发目录。历史文档和原型可保留本地，通过 `.gitignore` 排除；首次公开前单独清理已跟踪文件和历史。`pnpm source:export` 用于审核公开范围与独立构建，只导出明确允许的源码、资源、当前文档与发布配置，排除 `.git`、真实配置、运行数据、开发记录和构建产物，并生成逐文件 SHA256 清单。

导出脚本不会创建仓库、提交或推送；目标必须为空。具体审核及发布方法见 [发布流程](release.md)。
