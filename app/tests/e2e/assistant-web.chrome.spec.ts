import type { Citation } from '../../shared/types'
import { test, expect } from '../chrome/fixtures'
import { chromeShell } from '../helpers/chrome-shell'

test('Chrome：助手网页出处可以从回答和来源列表打开', async ({ page }) => {
  const shell = await chromeShell()
  const { app } = shell
  const url = 'https://docs.example/project/readme'
  const citation: Citation = { marker: 'web-fixture', valid: true, web: { title: '项目 README', url, readAt: '2026-12-10T14:00:00.000Z', excerpt: '支持 Windows 安装。' } }
  try {
    const { conversationId } = app.core.agent.create()
    app.fake.setResponder(() => '支持 Windows 安装。[^web-fixture]')
    const { runId } = await app.call('agent:send', { conversationId, text: '查看示例项目的安装说明' })
    await app.core.agent.wait(runId)
    const message = app.core.agent.get(conversationId).messages.at(-1)!
    app.core.state.raw.prepare('UPDATE messages SET citations=? WHERE id=?').run(JSON.stringify([citation]), message.messageId)

    await page.goto(shell.url + '?shell')
    await page.keyboard.press('Control+l')
    await page.getByTestId('agent-history').click()
    await page.getByTestId('agent-conversation').first().locator('.history-main').click()
    await page.evaluate(() => { window.open = url => { document.documentElement.dataset.openedUrl = String(url); return null } })

    const link = page.getByTestId('agent-answer').locator('a.cite.valid')
    await expect(link).toHaveText(citation.web!.title)
    await expect(link).toHaveAttribute('title', /读取于/)
    await link.click()
    await expect(page.locator('html')).toHaveAttribute('data-opened-url', url)
    await page.locator('html').evaluate(element => element.removeAttribute('data-opened-url'))
    const sources = page.getByTestId('agent-sources')
    await sources.locator('summary').click()
    await sources.getByRole('button', { name: /项目 README/ }).click()
    await expect(page.locator('html')).toHaveAttribute('data-opened-url', url)
  } finally { await shell.close() }
})
