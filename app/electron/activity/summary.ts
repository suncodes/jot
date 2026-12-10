import { z } from 'zod'
import { JotError } from '@shared/result'
import { TASK_LIMITS, type AiTask, type MaterialResult } from '../agent/executor'
import { isRetryableModelStatus } from '../llm/model-request'

const SUMMARY_TARGET_CHARS = 4800
const SUMMARY_MAX_CHARS = 6000
const SEGMENT_TARGET_CHARS = 30_000
const EVIDENCE_ITEM_LIMIT = 8
const EVIDENCE_ITEM_CHARS = 240

const summarySchema = z.object({
  summary: z.string().trim().min(1).max(SUMMARY_MAX_CHARS),
  tags: z.array(z.string().trim().min(1).max(40)).max(12),
})
const evidenceSchema = z.object({
  items: z.array(z.string().trim().min(1).max(EVIDENCE_ITEM_CHARS)).max(EVIDENCE_ITEM_LIMIT),
})
export const activitySummaryCheckpoint = z.object({
  through: z.string(),
  materialKey: z.string(),
  analysis: z.unknown(),
})
type ActivitySummary = z.infer<typeof summarySchema>
type EvidenceBatch = z.infer<typeof evidenceSchema>

const evidenceRules = '按项目和事项记录成果、验证、限制和可接续工作。区分用户请求、会话结论、工具证据与提交说明。优先保留关键指标、会话 ID、发生时段和产物线索。证据不足或矛盾时标为待核对。'
const summaryContract = [
  '只返回 JSON 对象 {"summary":"活动概述 Markdown","tags":["主题"]}。',
  'summary 目标控制在 ' + SUMMARY_TARGET_CHARS + ' 个字符以内，最多 ' + SUMMARY_MAX_CHARS + ' 个字符。标签最多 12 个，每个最多 40 个字符。',
  evidenceRules,
  '省略重复内容、原始日志、冗长文件列表和非关键工具输出。',
].join('\n')
const evidenceContract = [
  '只返回 JSON 对象 {"items":["事项及证据线索"]}。最多 ' + EVIDENCE_ITEM_LIMIT + ' 条，每条最多 ' + EVIDENCE_ITEM_CHARS + ' 个字符。',
  evidenceRules,
  '每条概括一个事项，保留可回溯的短证据线索。省略原始日志。',
].join('\n')
const extractEvidence = (part: string) => '提取这段活动记录中的核心事项。\n\n' + part
const combineEvidence = (batches: EvidenceBatch[]) =>
  '合并这些事项。同一事项按时间核对并去重，保留更新后的状态和关键证据。\n' + JSON.stringify(batches.flatMap(batch => batch.items))

function summaryInput(material: string, previous?: string): string {
  const instruction = '归纳活动材料。同项目同事项按会话 ID 和时间合并，用新证据更新状态，保留仍成立的早期成果。'
  return [
    instruction,
    ...(previous ? ['上一版活动摘要\n' + previous] : []),
    '新增活动证据\n' + material,
  ].join('\n\n')
}

export function activitySummaryError(error: unknown): unknown {
  if (!(error instanceof JotError) || error.code !== 'LLM_UNAVAILABLE') return error
  const message = error.message
  const status = Number(message.match(/(?:^|\bHTTP\s+|\bstatus(?: code)?\s*[:=]?\s*)([45]\d{2})\b/i)?.[1])
  if (/\bcontext_length_exceeded\b/i.test(message)) return new JotError('LLM_CONTEXT_LIMIT', message)
  if ([400, 401, 403, 404, 405, 422, 501, 505].includes(status)
    || /\b(?:invalid_api_key|insufficient_quota|model_not_found|authentication_error|permission_error|invalid_request_error)\b/i.test(message)) {
    return new JotError('INVALID_INPUT', message)
  }
  if (isRetryableModelStatus(status)
    || /\b(?:UPSTREAM_TRANSPORT|overloaded|temporarily unavailable|service unavailable|timed out|ECONNRESET|ETIMEDOUT)\b|模型请求(?:超时|已超时或中断)/i.test(message)) {
    return error
  }
  return new Error(message, { cause: error })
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
    let batches: EvidenceBatch[] = []
    for (const part of split.parts) batches.push(await task.run(extractEvidence(part), evidenceSchema, evidenceContract))

    if (previous && batches.some(batch => !task.fits(summaryInput(JSON.stringify(batch.items), previous), summaryContract))) {
      const compacted = await task.mapReduce(previous, evidenceSchema, evidenceContract,
        part => '提取上一版活动摘要中仍需承接的事项。\n\n' + part, combineEvidence)
      if (compacted.coverage.processed < compacted.coverage.total) {
        throw new JotError('LLM_CONTEXT_LIMIT', '模型上下文不足，无法完整承接上一版活动摘要。')
      }
      previous = JSON.stringify(compacted.value.items)
    }

    const merge = () => summaryInput(JSON.stringify(batches.flatMap(batch => batch.items)), previous)
    input = merge()
    for (let depth = 0; !task.fits(input, summaryContract); depth++) {
      const groups = task.batches(batches, combineEvidence, evidenceContract)
      if (groups.length >= batches.length || depth >= TASK_LIMITS.reductions) {
        throw new JotError('LLM_CONTEXT_LIMIT', '活动事项无法在本次模型预算内汇总，请缩小材料范围。')
      }
      batches = []
      for (const group of groups) {
        batches.push(group.length === 1 ? group[0]! : await task.run(combineEvidence(group), evidenceSchema, evidenceContract))
      }
      input = merge()
    }
  }

  const value = await task.run(input, summarySchema, summaryContract, issues => {
    if (issues.some(issue => issue.code === 'too_big' && issue.path.length === 1 && issue.path[0] === 'summary')) {
      return '上一份 JSON 的 summary 超过 ' + SUMMARY_MAX_CHARS + ' 个字符。把 summary 压缩到 ' + SUMMARY_TARGET_CHARS
        + ' 个字符以内。去掉重复过程和次要细节，保留关键成果、验证、限制及可回溯线索。按要求返回完整 JSON 对象和标签。'
    }
  })
  return { value, coverage: { processed, total: text.length, unit: 'characters', segmented } }
}
