import { jsonObject } from './read'
import { activityText } from './system'

const metric = /\b(?:AP\d*|mAP\d*|F1|accuracy|precision|recall|latency|throughput|duration|elapsed|epochs?|steps?|iterations?|iter|pages?|boxes|samples?|rows?|tests?|errors?|warnings?|coverage|checks?)\b|耗时|步骤|步数|准确率|召回率|覆盖率|成功率|验证|用例|样本|题框|页数|\d\s*(?:[页步秒]|分钟)/i
const totalTime = /\btotal (?:[\w-]+ ){0,2}time\s*[:=]/i
const result = /\b(?:passed|failed|completed|finished|verified|exported|saved|generated|checkpoints?|artifacts?)\b|已(?:完成|通过|生成|导出|保存|验证)|检查点|产物|测试结果|失败|错误|漏切|合题/i
const artifact = /[\w\p{L}-]\.(?:md|jsonl?|ya?ml|csv|tsv|xml|log|txt|html|zip|onnx|pth?|safetensors)(?=$|[\s"'(),:;])/iu
const sensitive = /(?:^|[^a-z])(?:password|passwd|credentials?|secrets?|authorization|cookie|api[_ -]?key|private[_ -]?key|access[_ -]?token)(?:[^a-z]|$)|\btoken\s*[:=]\s*["']?[a-z0-9_-]{8,}|密码|密钥|凭证/i
const secretFile = /(?:^|[\s=:"'\x60\\/])\.(?:env(?:[.\w-]*)?|ssh|aws)(?:[\\/ "'\x60]|$)/i
const logHeader = /^(?:Chunk ID:|Wall time:|Process (?:exited with code|running with session ID)|Exit code:|Original token count:|(?:Final )?Output:|Script (?:completed|running)\b)/i
const privateKeyBlock = /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g

export function textBlocks(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return []
  return value.flatMap(block => {
    if (typeof block !== 'object' || block === null) return []
    if ('text' in block && typeof block.text === 'string' && (!('type' in block) || ['text', 'input_text', 'output_text'].includes(String(block.type)))
      && !('thought' in block && block.thought)) return [block.text]
    if ('functionResponse' in block) {
      const response = block.functionResponse as { response?: { output?: unknown } } | undefined
      return textBlocks(response?.response?.output)
    }
    return []
  })
}

export function toolOutput(value: unknown): { texts: string[]; exitCodes: number[]; running: boolean; failed: boolean } {
  const texts: string[] = [], exitCodes: number[] = []
  let running = false, failed = false
  const blocks = textBlocks(value)
  if (!blocks.length && typeof value === 'object' && value !== null && !Array.isArray(value)) blocks.push(JSON.stringify(value))
  for (const text of blocks) {
    const block = text.length <= 128_000 ? jsonObject(text) : undefined
    failed ||= block?.status === 'rejected'
    const envelope = block?.status === 'fulfilled' && typeof block.value === 'object' && block.value !== null
      ? block.value as Record<string, unknown> : block
    if (envelope && ('chunk_id' in envelope || 'session_id' in envelope || 'exit_code' in envelope)) {
      if (typeof envelope.exit_code === 'number') exitCodes.push(envelope.exit_code)
      running ||= envelope.running === true || envelope.session_id !== undefined && envelope.exit_code === undefined
      if (typeof envelope.output === 'string') { texts.push(envelope.output); continue }
    }
    const exit = /^(?:Exit code:|Process exited with code)\s*(-?\d+)/mi.exec(text)?.[1]
    if (exit !== undefined) exitCodes.push(Number(exit))
    running ||= /^Process running with session ID\b/mi.test(text)
    texts.push(text)
  }
  return { texts, exitCodes, running, failed }
}

function collectResults(field: unknown[], label: string, depth: number): string[] {
  if (depth >= 4 || !/\b(?:results?|evaluations?|scores|metrics|validation|test)\b/i.test(label)) return []
  return field.slice(-2).flatMap(item => item && typeof item === 'object' && !Array.isArray(item)
    ? reportLines(item as Record<string, unknown>, label, depth + 1) : [])
}

// 结构化报告保留字段名和所属数据集，跳过命令、配置和原始明细。
function reportLines(value: Record<string, unknown>, prefix = '', depth = 0): string[] {
  const lines: string[] = [], values: string[] = []
  for (const [key, field] of Object.entries(value).slice(0, 60)) {
    if (sensitive.test(key) || !/^[\w\p{L} ./-]{1,64}$/u.test(key)) continue
    const label = key.replaceAll('_', ' ')
    if (typeof field === 'number' || typeof field === 'boolean') {
      if (metric.test(label) || result.test(label) || /\b(?:running|exit code)\b/i.test(label)) values.push(label + ' ' + field)
    } else if (typeof field === 'string' && (metric.test(label) || result.test(label) || artifact.test(field)) && field.length <= 240) {
      values.push(label + ' ' + field)
    } else if (Array.isArray(field)) {
      const paths = field.slice(-20).filter(item => typeof item === 'string' && item.length <= 240 && artifact.test(item)).slice(-3)
      if (paths.length) values.push(label + ' ' + paths.join('、'))
      lines.push(...collectResults(field, label, depth))
    } else if (depth < 4 && typeof field === 'object' && field !== null) {
      lines.push(...reportLines(field as Record<string, unknown>, prefix ? prefix + ' / ' + label : label, depth + 1))
    }
  }
  if (values.length) lines.unshift((prefix ? prefix + ' · ' : '') + values.join(' · '))
  return lines
}

export function toolEvidence(texts: string[]): string {
  const candidates = new Map<string, number>()
  for (const text of texts) {
    for (const raw of text.replace(privateKeyBlock, '').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.length > 12_000 || logHeader.test(line) || sensitive.test(line) || secretFile.test(line)) continue
      const structured = line.startsWith('{') ? jsonObject(line) : undefined
      for (const item of structured ? reportLines(structured) : [line]) {
        if (sensitive.test(item) || secretFile.test(item)) continue
        const hasTotalTime = totalTime.test(item)
        const hasMetric = (hasTotalTime || metric.test(item)) && /\d/.test(item)
        const hasResult = result.test(item)
        const hasArtifact = artifact.test(item)
        if (!hasMetric && !hasResult && !hasArtifact) continue
        const excerpt = activityText(item, 280)
        if (excerpt) candidates.set(excerpt, (hasMetric ? 2 : 0) + (hasResult ? 1 : 0) + (hasArtifact ? 1 : 0)
          + (structured || hasTotalTime ? 2 : 0))
      }
    }
  }
  return [...candidates].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([text]) => text).join('；').slice(0, 1_200)
}

function visibleLines(text: string): string[] {
  return text.replace(privateKeyBlock, '')
    .replace(/^[ \t]*(?:\x60{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*(?:\x60{3,}|~{3,})[^\n]*$|(?![\s\S]))/gm, '').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !sensitive.test(line) && !secretFile.test(line))
}

export function transcriptEvidence(text: string): string {
  return activityText(visibleLines(text).join('\n'), 2400)
}

export function assistantEvidence(text: string): string {
  const lines = visibleLines(text)
  const excerpt = lines.filter((line, index) => index === 0 || metric.test(line) || result.test(line) || artifact.test(line))
  return activityText(excerpt.map(line => line.slice(0, 420)).join('\n'), 1_000)
}
