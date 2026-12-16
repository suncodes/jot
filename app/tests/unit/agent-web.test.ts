import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answerNoteBody } from '@shared/answer-note'
import type { AssistantContext } from '@shared/assistant'
import { readWebPage } from '../../electron/web/read'
import { agentScript, isAgentRequest } from '../helpers/fake-llm'
import { testApp } from '../helpers/test-app'

vi.mock('../../electron/web/read', () => ({ readWebPage: vi.fn() }))

const read = vi.mocked(readWebPage)
const url = 'https://github.com/demo/project'
const source = { url: `${url}/blob/stable/README.md`, title: 'demo/project README', readAt: '2026-12-10T14:00:00.000Z' }
let app: Awaited<ReturnType<typeof testApp>>

beforeEach(async () => {
  app = await testApp()
  read.mockReset()
})
afterEach(async () => { await app.close() })

async function ask(conversationId: string, text: string, context?: AssistantContext) {
  const { runId } = await app.call('agent:send', { conversationId, text, context })
  await app.core.agent.wait(runId)
  return app.core.agent.get(conversationId).messages.at(-1)!
}

function pageOutput(output?: string): { citation: string; nextStart?: number } | undefined {
  return output?.startsWith('{') ? JSON.parse(output) : undefined
}

describe('助手网页工具', () => {
  it('同轮读取、分页和引用真实网页，追问时重新读取用户提供过的链接', async () => {
    const firstSection = '安装说明与环境要求。'.repeat(510) + '\n\n'
    const last = '第二部分包含 Windows 安装说明。'.repeat(230)
    read.mockResolvedValue({ ...source, text: firstSection + last })
    app.fake.setResponder(agentScript([
      () => ({ toolCall: { name: 'read_url', arguments: { url } } }),
      results => {
        const start = pageOutput(results[0])?.nextStart
        return start ? { toolCall: { name: 'read_url', arguments: { url, start } } } : '网页没有返回可继续读取的正文。'
      },
      results => '可以在 Windows 安装。' + (pageOutput(results[1])?.citation ?? '') + ' 伪造[^web-missing]。',
    ]))
    const id = app.core.agent.create().conversationId
    const result = await ask(id, `请读取这个[仓库](${url})的安装说明。`)
    expect(read).toHaveBeenCalledTimes(1)
    expect(result.error).toBeUndefined()
    expect(result.toolCalls).toEqual([expect.objectContaining({ name: 'read_url', ok: true }), expect.objectContaining({ name: 'read_url', ok: true, output: expect.stringContaining('第二部分') })])
    expect(result.citations).toEqual([
      { marker: expect.stringMatching(/^web-/), valid: true, web: { ...source, excerpt: expect.stringContaining('第二部分') } },
      { marker: 'web-missing', valid: false },
    ])
    expect(answerNoteBody(result.text, result.citations!, 'content')).toContain(`[${source.title}](${source.url})`)

    const oldMarker = result.citations![0]!.marker
    app.fake.setResponder(agentScript([
      () => ({ toolCall: { name: 'read_url', arguments: { url } } }),
      results => '已重读[^' + oldMarker + ']。' + (pageOutput(results[0])?.citation ?? ''),
    ]))
    const followUp = await ask(id, '刚才那个仓库的说明有更新吗？')
    expect(read).toHaveBeenCalledTimes(2)
    expect(followUp.citations?.map(item => item.valid)).toEqual([false, true])
    expect(app.core.agent.get(id).messages[1]?.citations?.[0]?.web).toMatchObject(source)
  })

  it('拒绝模型自行选择的地址，返回工具失败后仍可完成回答', async () => {
    app.fake.setResponder(agentScript([
      () => ({ toolCall: { name: 'read_url', arguments: { url: 'https://other.example/guessed' } } }),
      () => '请提供要读取的网页链接。',
    ]))
    const result = await ask(app.core.agent.create().conversationId, `请阅读 ${url}`)
    expect(read).not.toHaveBeenCalled()
    expect(result.error).toBeUndefined()
    expect(result.toolCalls).toEqual([expect.objectContaining({ ok: false, output: expect.stringContaining('用户在对话中提供') })])
  })

  it('没有链接、限定材料或停用工具时，从会话的工具清单移除 read_url', async () => {
    app.fake.setResponder(agentScript([() => '已收到。']))
    const id = app.core.agent.create().conversationId
    const toolNames = () => (app.fake.requests.filter(isAgentRequest).at(-1)!.tools as { function: { name: string } }[]).map(tool => tool.function.name)
    await ask(id, '普通问题')
    expect(toolNames()).not.toContain('read_url')
    const path = 'content/范围.md'
    app.write(path, '本地材料')
    await ask(id, `核对 ${url}`, { agentId: 'default', references: [{ kind: 'file', value: path, title: '范围' }], skillIds: [], strict: true })
    expect(toolNames()).not.toContain('read_url')
    await app.call('capabilities:setToolEnabled', { id: 'read_url', enabled: false })
    await ask(id, `核对 ${url}`, { agentId: 'default', references: [], skillIds: [], strict: false })
    expect(toolNames()).not.toContain('read_url')
    expect(read).not.toHaveBeenCalled()
  })
})
