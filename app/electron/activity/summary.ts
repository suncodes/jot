import { z } from 'zod'
import { JotError } from '@shared/result'
import { TASK_LIMITS, type AiTask, type MaterialResult } from '../agent/executor'

const SUMMARY_TARGET_CHARS = 4800
const SUMMARY_MAX_CHARS = 6000
const SEGMENT_TARGET_CHARS = 30_000
const EVIDENCE_ITEM_LIMIT = 8
const EVIDENCE_TARGET_CHARS = 240

const summarySchema = z.object({
  summary: z.string().trim().min(1).max(SUMMARY_MAX_CHARS),
  tags: z.array(z.string().trim().min(1).max(40)).max(12),
})
const evidenceSchema = z.object({
  items: z.array(z.string().trim().min(1)).max(EVIDENCE_ITEM_LIMIT),
})
export const activitySummaryCheckpoint = z.object({
  through: z.string(),
  materialKey: z.string(),
  analysis: z.unknown(),
})
type ActivitySummary = z.infer<typeof summarySchema>

const evidenceRules = '按项目和事项记录成果、验证、限制和可接续工作。区分用户请求、会话结论、工具证据与提交说明。优先保留关键指标、会话 ID、发生时段和产物线索。证据不足或矛盾时标为待核对。'
const summaryContract = [
  '只返回 JSON 对象 {"summary":"活动概述 Markdown","tags":["主题"]}。',
  'summary 目标控制在 ' + SUMMARY_TARGET_CHARS + ' 个字符以内，最多 ' + SUMMARY_MAX_CHARS + ' 个字符。标签最多 12 个，每个最多 40 个字符。',
  evidenceRules,
  '省略重复内容、原始日志、冗长文件列表和非关键工具输出。',
].join('\n')
const evidenceContract = [
  '只返回 JSON 对象 {"items":["事项及证据线索"]}。最多 ' + EVIDENCE_ITEM_LIMIT + ' 条，每条目标 ' + EVIDENCE_TARGET_CHARS + ' 个字符。',
  evidenceRules,
  '每条概括一个事项，保留可回溯的短证据线索。省略原始日志。',
].join('\n')
// 先前通过长度校验的证据符合现在的约定，可以沿用分段检查点。
const extractionCheckpointContract = evidenceContract.replace('每条目标 ', '每条最多 ')
const extractEvidence = (part: string) => '提取这段活动记录中的核心事项。\n\n' + part
const compressEvidence = (items: string[]) =>
  '压缩并合并这些事项。按发生时间核对并去重，用新增证据更新原有事项。删去重复描述，保留关键成果、验证和回溯线索。\n' + JSON.stringify(items)

function summaryInput(material: string, previous?: string, label = '新增活动证据'): string {
  const instruction = '归纳活动材料。同项目同事项按会话 ID 和时间合并，用新证据更新状态，保留仍成立的早期成果。'
  return [
    instruction,
    ...(previous ? ['上一版活动摘要\n' + previous] : []),
    label + '\n' + material,
  ].join('\n\n')
}

function splitEvidence(task: AiTask, item: string): string[] {
  const input = (part: string) => compressEvidence([part])
  if (task.fits(input(item), evidenceContract)) return [item]
  const split = task.split(item, input, evidenceContract)
  if (split.processed !== item.length) throw new JotError('LLM_CONTEXT_LIMIT', '单条活动证据无法在本次任务预算内完整分段。')
  return split.parts
}

async function fitEvidenceSummary(task: AiTask, items: string[], previous?: string): Promise<string> {
  const direct = summaryInput(JSON.stringify(items), previous)
  if (task.fits(direct, summaryContract)) return direct

  let evidence = previous ? ['上一版活动摘要\n' + previous, ...items] : items
  for (let depth = 0; depth < TASK_LIMITS.reductions && evidence.length; depth++) {
    task.check()
    const parts = evidence.flatMap(item => splitEvidence(task, item))
    const groups = task.batches(parts, compressEvidence, evidenceContract, 1, parts.length)
    const compressed: string[] = []
    for (const group of groups) {
      const result = await task.run(compressEvidence(group), evidenceSchema, evidenceContract)
      compressed.push(...result.items)
    }
    const material = JSON.stringify(compressed)
    const input = summaryInput(material, undefined, '归并后的活动证据')
    if (task.fits(input, summaryContract)) return input
    if (material === JSON.stringify(evidence)) break
    evidence = compressed
  }
  throw new JotError('LLM_CONTEXT_LIMIT', '活动事项无法在本次模型预算内汇总，请缩小材料范围。')
}

export async function summarizeActivity(task: AiTask, text: string, previous?: string): Promise<MaterialResult<ActivitySummary>> {
  let input = summaryInput(text, previous)
  let processed = text.length
  let segmented = false
  if (text.length > SEGMENT_TARGET_CHARS || !task.fits(input, summaryContract)) {
    const maxPartChars = Math.max(SEGMENT_TARGET_CHARS, Math.ceil(text.length / (TASK_LIMITS.segments / 2)))
    const split = task.split(text, extractEvidence, evidenceContract, maxPartChars)
    processed = split.processed
    segmented = split.parts.length > 1
    const evidence: string[] = []
    for (const part of split.parts) {
      const result = await task.run(extractEvidence(part), evidenceSchema, evidenceContract, {
        checkpointContract: extractionCheckpointContract,
      })
      evidence.push(...result.items)
    }
    input = await fitEvidenceSummary(task, evidence, previous)
  }

  const value = await task.run(input, summarySchema, summaryContract, {
    repairPrompt(issues) {
      if (issues.some(issue => issue.code === 'too_big' && issue.path.length === 1 && issue.path[0] === 'summary')) {
        return '上一份 JSON 的 summary 超过 ' + SUMMARY_MAX_CHARS + ' 个字符。把 summary 压缩到 ' + SUMMARY_TARGET_CHARS
          + ' 个字符以内。去掉重复过程和次要细节，保留关键成果、验证、限制及可回溯线索。按要求返回完整 JSON 对象和标签。'
      }
    },
  })
  return { value, coverage: { processed, total: text.length, unit: 'characters', segmented } }
}
