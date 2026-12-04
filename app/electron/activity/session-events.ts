import { localIso } from '../util/time'
import { activityText } from './system'
import { jsonObject } from './read'
import { assistantEvidence, textBlocks, toolEvidence, toolOutput, transcriptEvidence } from './session-evidence'
import type { ActivityCli } from '@shared/activity'
import type { ActivityEvent, SessionContext } from './types'

type Fields = Record<string, unknown>
type SessionItem = Pick<ActivityEvent, 'description' | 'files' | 'tokens' | 'commitPrefix' | 'evidence'>

export const fields = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}
export const string = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : []

export function sessionTime(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const date = new Date(typeof value === 'number' && value < 1e11 ? value * 1000 : value)
  return Number.isFinite(date.getTime()) ? localIso(date) : undefined
}

const metadataMessage = /^\s*(?:# AGENTS\.md instructions|<(?:environment_context|permissions|collaboration_mode|user_info|system|skill|local-command|developer))/i

function userTask(value: unknown, ctx: SessionContext, transcript: boolean): SessionItem[] {
  const input = textBlocks(value).filter(block => !metadataMessage.test(block)).join('\n')
  const text = transcript ? transcriptEvidence(input) : activityText(input)
  if (!text || text === ctx.userMessage) return []
  ctx.userMessage = text
  ctx.assistantMessage = undefined
  ctx.assistantMessageCandidate = undefined
  return [{ description: '用户任务 · ' + text }]
}

function assistantResult(value: unknown, ctx: SessionContext, transcript: boolean): SessionItem[] {
  const input = textBlocks(value).join('\n')
  const text = transcript ? transcriptEvidence(input) : assistantEvidence(input)
  if (!text || text === ctx.assistantMessage) return []
  ctx.assistantMessage = text
  return [{ description: '会话结论 · ' + text, evidence: 'assistant' }]
}

function usage(value: unknown): number | undefined {
  const stats = fields(value)
  const total = stats.totalTokens ?? stats.total_tokens ?? stats.total
  if (typeof total === 'number' && Number.isFinite(total) && total > 0) return Math.round(total)
  const sum = [stats.input_tokens ?? stats.input, stats.output_tokens ?? stats.output]
    .reduce<number>((result, part) => result + (typeof part === 'number' && Number.isFinite(part) ? part : 0), 0)
  return sum > 0 ? Math.round(sum) : undefined
}

function usageItem(value: unknown): SessionItem[] {
  const tokens = usage(value)
  return tokens ? [{ description: '模型用量', tokens }] : []
}

function toolCall(ctx: SessionContext, id: unknown, name: unknown, input: unknown): void {
  if (typeof id !== 'string' || typeof name !== 'string') return
  const args = typeof input === 'string' ? jsonObject(input) ?? {} : fields(input)
  const file = string(args.file_path ?? args.filePath ?? args.path)
  const tool = activityText(name, 70)
  const patch = /apply_patch/i.test(tool) ? string(args.patch) ?? (typeof input === 'string' ? input : '') : ''
  const files = patch
    ? [...patch.matchAll(/^\*{3} (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(match => match[1]!).slice(0, 80)
    : /(?:^|[_-])(?:edit|write|multiedit|notebookedit)(?:$|[_-])/i.test(tool) && file ? [file] : undefined
  const cmd = string(args.cmd ?? args.command) ?? array(args.command).filter(value => typeof value === 'string').join(' ')
  const check = /\b(pnpm|npm|yarn|bun|uv|python3?|mvn|gradlew?|go|cargo|dotnet)\s+(?:run\s+)?(test|typecheck|lint|build|verify|check|pytest)\b/i.exec(cmd)
  const validation = check ? check[1] + ' ' + check[2] : /\b(pytest|vitest|eslint|vue-tsc)\b/i.exec(cmd)?.[1]
  ctx.tools ??= {}
  ctx.tools['call:' + id] = {
    name: tool, files: files?.map(value => activityText(value, 1000)).filter(Boolean),
    gitCommit: /(?:^|[\s;&|])git(?:\.exe)?\s+commit(?:\s|$)/i.test(cmd),
    validation,
  }
  const keys = Object.keys(ctx.tools)
  if (keys.length > 100) delete ctx.tools[keys[0]!]
}

function toolResult(ctx: SessionContext, id: unknown, value: unknown, explicitError?: boolean): SessionItem[] {
  if (typeof id !== 'string') return []
  const key = 'call:' + id
  const tool = ctx.tools?.[key]
  if (!tool) return []
  delete ctx.tools![key]
  const { texts, exitCodes, running, failed } = toolOutput(value)
  const error = explicitError === true || failed || exitCodes.some(code => code !== 0)
  const success = !running && (explicitError === false || exitCodes.includes(0)
    || texts.some(output => /^(?:Success\. Updated the following files:|Successfully (?:wrote|replaced)|Updated successfully)/mi.test(output)))
  const action = tool.validation ? '执行检查 · ' + tool.validation : (tool.files?.length ? '文件操作 · ' : '工具调用 · ') + tool.name
  const status = error ? '失败' : running ? '进行中' : success ? '成功' : '结果已记录'
  const commitPrefix = tool.gitCommit && success && !error
    ? texts.map(output => /^\[[^\]\r\n]+ ([0-9a-f]{7,64})\]\s/m.exec(output)?.[1]).find(Boolean)
    : undefined
  const files = success && !error ? tool.files : undefined
  const snippet = toolEvidence(texts)
  const label = action + ' · ' + status
  const items: SessionItem[] = [{ description: label, files, commitPrefix }]
  if (snippet) items.push({ description: '工具结果 · ' + label + ' · ' + snippet, evidence: 'tool' })
  return items
}

function codex(entry: Fields, ctx: SessionContext, transcript: boolean): SessionItem[] {
  const payload = fields(entry.payload)
  if (entry.type === 'session_meta') {
    ctx.id = string(payload.id ?? payload.session_id) ?? ctx.id
    ctx.cwd = string(payload.cwd) ?? ctx.cwd
    ctx.model = string(payload.model) ?? ctx.model
    return []
  }
  if (entry.type === 'turn_context') {
    ctx.cwd = string(payload.cwd) ?? ctx.cwd
    ctx.model = string(payload.model) ?? ctx.model
  }
  if (entry.type === 'token_usage_record') {
    ctx.usageRecords = true
    return usageItem(payload.usage)
  }
  if (entry.type === 'event_msg') {
    if (payload.type === 'user_message') return userTask(payload.message, ctx, transcript)
    if (payload.type === 'agent_message' && payload.phase === 'final_answer') return assistantResult(payload.message, ctx, transcript)
    if (payload.type === 'task_started') {
      ctx.userMessage = undefined
      ctx.assistantMessage = undefined
      ctx.assistantMessageCandidate = undefined
    }
    if (payload.type === 'task_complete' || payload.type === 'turn_complete') {
      return assistantResult(payload.last_agent_message ?? ctx.assistantMessageCandidate, ctx, transcript)
    }
    if (payload.type === 'token_count' && !ctx.usageRecords) {
      const info = fields(payload.info)
      const total = usage(info.total_token_usage)
      if (!total || total === ctx.usage) return []
      const count = usage(info.last_token_usage) ?? Math.max(0, total - (ctx.usage ?? 0))
      ctx.usage = total
      return count ? [{ description: '模型用量', tokens: count }] : []
    }
  }
  if (entry.type !== 'response_item') return []
  if (payload.type === 'message' && payload.role === 'user') return userTask(payload.content, ctx, transcript)
  if (payload.type === 'message' && payload.role === 'assistant') {
    if (payload.phase === 'final_answer') return assistantResult(payload.content, ctx, transcript)
    if (payload.phase === undefined || payload.phase === null) {
      const input = textBlocks(payload.content).join('\n')
      ctx.assistantMessageCandidate = transcript ? transcriptEvidence(input) : assistantEvidence(input)
    }
  }
  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    ctx.assistantMessageCandidate = undefined
    toolCall(ctx, payload.call_id, payload.name, payload.arguments ?? payload.input)
  }
  if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
    return toolResult(ctx, payload.call_id, payload.output)
  }
  return []
}

function messageItems(message: Fields, ctx: SessionContext, transcript: boolean): SessionItem[] {
  if (message.role === 'toolResult') return toolResult(ctx, message.toolCallId, message.content, typeof message.isError === 'boolean' ? message.isError : undefined)
  const items: SessionItem[] = []
  for (const value of array(message.content)) {
    const block = fields(value)
    if (block.type === 'tool_use' || block.type === 'toolCall') toolCall(ctx, block.id, block.name, block.input ?? block.arguments)
    if (block.type === 'tool_result') items.push(...toolResult(ctx, block.tool_use_id, block.content, typeof block.is_error === 'boolean' ? block.is_error : undefined))
  }
  if (message.role === 'user') items.push(...userTask(message.content, ctx, transcript))
  if (message.role === 'assistant') {
    ctx.model = string(message.model) ?? ctx.model
    items.push(...usageItem(message.usage))
    const hasToolCall = array(message.content).some(value => ['tool_use', 'toolCall'].includes(String(fields(value).type)))
    if (!hasToolCall && !['tool_use', 'toolUse', 'aborted', 'error', 'max_tokens', 'length'].includes(String(message.stop_reason ?? message.stopReason))) {
      items.push(...assistantResult(message.content, ctx, transcript))
    }
  }
  return items
}

export function sessionItems(cli: ActivityCli, entry: Fields, ctx: SessionContext, transcript = false): SessionItem[] {
  if (cli === 'Codex') return codex(entry, ctx, transcript)
  if (cli === 'Claude Code') {
    ctx.id = string(entry.sessionId) ?? ctx.id
    ctx.cwd = string(entry.cwd) ?? ctx.cwd
    return entry.type === 'user' || entry.type === 'assistant' ? messageItems(fields(entry.message), ctx, transcript) : []
  }
  if (cli === 'Pi') {
    if (entry.type === 'session') {
      ctx.id = string(entry.id) ?? ctx.id
      ctx.cwd = string(entry.cwd) ?? ctx.cwd
    }
    if (entry.type === 'model_change') ctx.model = string(entry.modelId) ?? ctx.model
    return entry.type === 'message' ? messageItems(fields(entry.message), ctx, transcript) : []
  }
  if (entry.type === 'user') return userTask(entry.content, ctx, transcript)
  if (entry.type !== 'gemini' && entry.type !== 'assistant') return []
  ctx.model = string(entry.model) ?? ctx.model
  const items = usageItem(entry.tokens ?? entry.usage)
  for (const value of array(entry.toolCalls)) {
    const tool = fields(value)
    toolCall(ctx, tool.id, tool.name, tool.args ?? tool.arguments)
    const status = string(tool.status)
    items.push(...toolResult(ctx, tool.id, tool.result, status === 'success' ? false : status === 'error' ? true : undefined))
  }
  if (!['thinking', 'in_progress', 'error'].includes(String(entry.status))) items.push(...assistantResult(entry.content, ctx, transcript))
  return items
}
