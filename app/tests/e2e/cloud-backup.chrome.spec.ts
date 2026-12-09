import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '../chrome/fixtures'
import { chromeShell } from '../helpers/chrome-shell'
import { startFakeS3 } from '../helpers/fake-s3'
import { testApp } from '../helpers/test-app'

test('Chrome：配置 S3、后台增量备份、历史查询与恢复到新目录', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3(), { app } = fixture
  const destination = path.join(app.tmp.dir, 'restored'); fs.mkdirSync(destination)
  app.platform.pickDirectory = async () => destination
  app.write('content/工作/云备份.md', '# 虚构资料\n需要恢复的正文')
  app.write('content/工作/附件.bin', Buffer.from([0, 42, 255]))
  app.write('content/工作/附件.bin.meta.yaml', 'tags: [资料]\n')
  await app.core.syncIndex()
  try {
    await page.goto(fixture.url + '?shell')
    await page.getByTestId('ribbon-settings').click()
    await expect(page.getByTestId('cloud-settings')).toBeVisible()
    await page.getByTestId('cloud-history').locator('summary').first().click()
    await expect(page.getByTestId('cloud-run')).toBeDisabled()
    await page.getByTestId('cloud-connection-settings').locator('summary').first().click()
    await page.getByTestId('cloud-endpoint').fill(remote.endpoint)
    await page.getByTestId('cloud-bucket').fill('fixture')
    await page.getByTestId('cloud-prefix').fill('chrome-fixture')
    await page.getByTestId('cloud-access-key').fill('fixture-access')
    await page.getByTestId('cloud-secret-key').fill('fixture-secret')
    await page.getByTestId('cloud-path-style').check()
    await page.getByTestId('cloud-save').click()
    await expect(page.getByTestId('cloud-access-key')).toHaveValue('')
    await expect(page.getByTestId('cloud-secret-key')).toHaveValue('')
    await expect(page.getByTestId('cloud-connection-state')).toHaveText('待测试')
    await expect(page.getByTestId('cloud-run')).toBeEnabled()
    await page.route('**/__jot-test-ipc', async route => {
      if (route.request().postDataJSON().channel !== 'cloud:test') { await route.continue(); return }
      const response = await route.fetch()
      await expect(page.getByTestId('cloud-connected')).toHaveText('S3 已连接')
      await route.fulfill({ response })
    })
    await page.getByTestId('cloud-test').click()
    await expect(page.getByTestId('cloud-connected')).toHaveText('S3 已连接')
    await page.getByTestId('cloud-run').click()
    await expect(page.getByTestId('cloud-task')).toContainText('增量备份已完成')
    await expect(page.getByTestId('cloud-transfer-bytes')).toContainText('已处理')
    await page.getByTestId('cloud-run').click()
    await expect(page.getByTestId('cloud-task')).toContainText('没有变化')
    await page.getByTestId('cloud-history-refresh').click()
    await expect(page.getByTestId('cloud-backup')).toHaveCount(1)
    await expect(page.getByTestId('cloud-retention-days')).toHaveValue('7')
    await page.getByTestId('cloud-retention-days').fill('14')
    await page.getByTestId('cloud-retention-preview').click()
    await expect(page.getByTestId('cloud-retention-impact')).toContainText('0 个过期恢复点')
    await page.getByTestId('cloud-retention-confirm').click()
    await expect.poll(() => app.core.cloud.status().settings.retentionDays).toBe(14)
    await page.getByTestId('cloud-restore-select').click()
    await page.getByTestId('cloud-pick-directory').click()
    await expect(page.getByTestId('cloud-destination')).toContainText('restored')
    await page.getByTestId('cloud-restore-confirm').click()
    await expect(page.getByTestId('cloud-task')).toHaveAttribute('data-phase', 'done')
    await expect(page.getByTestId('cloud-restored-path')).toContainText('restored')
    expect(fs.readFileSync(path.join(destination, 'content/工作/云备份.md'), 'utf8')).toContain('需要恢复的正文')
    expect(fs.readFileSync(path.join(destination, 'content/工作/附件.bin'))).toEqual(Buffer.from([0, 42, 255]))
    expect(fs.readFileSync(path.join(destination, 'content/工作/附件.bin.meta.yaml'), 'utf8')).toContain('资料')
    for (const width of [1280, 800]) {
      await page.setViewportSize({ width, height: 900 })
      expect(await page.getByTestId('cloud-settings').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    }
  } finally { await app.core.cloud.settle(); await remote.close(); await fixture.close() }
})

test('Chrome：按名称恢复另一笔记库的备份，确认后删除云端恢复点', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3(), source = await testApp()
  const config = { endpoint: remote.endpoint, region: 'us-east-1', bucket: 'fixture', prefix: 'named-backups', forcePathStyle: true,
    enabled: false, intervalMinutes: 5, accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' }
  try {
    const library = path.join(source.tmp.dir, '工作资料')
    await source.core.openVault(library, true)
    fs.writeFileSync(path.join(library, 'content/原笔记.md'), 'named backup', 'utf8')
    await source.core.cloud.configure(config)
    source.core.cloud.run(); await source.core.cloud.settle()
    expect(source.core.cloud.status().task?.phase).toBe('done')
    await fixture.app.core.cloud.configure(config)
    const destination = path.join(fixture.app.tmp.dir, 'recovered'); fs.mkdirSync(destination)
    fixture.app.platform.pickDirectory = async () => destination
    await page.goto(fixture.url + '?shell'); await page.getByTestId('ribbon-settings').click()
    await page.getByTestId('cloud-history').locator('summary').click()
    await page.getByTestId('cloud-history-refresh').click()
    const choice = page.getByTestId('cloud-history-source')
    await expect(choice.locator('option').filter({ hasText: '工作资料' })).toHaveCount(1)
    await choice.selectOption({ value: source.core.cloud.status().settings.vaultId })
    await page.getByTestId('cloud-restore-select').click()
    await page.getByTestId('cloud-pick-directory').click()
    await page.getByTestId('cloud-restore-confirm').click()
    await expect(page.getByTestId('cloud-restored-path')).toContainText('recovered')
    expect(fs.readFileSync(path.join(destination, 'content/原笔记.md'), 'utf8')).toBe('named backup')
    const remove = async () => {
      await page.getByTestId('cloud-backup-more').click()
      await page.getByTestId('cloud-backup-delete').click()
      await expect(page.getByRole('dialog', { name: '删除云端备份' })).toContainText('工作资料')
      await expect(page.getByTestId('cloud-delete-only')).toBeVisible()
    }
    await remove()
    await page.getByRole('dialog', { name: '删除云端备份' }).getByRole('button', { name: '取消' }).click()
    await expect(page.getByTestId('cloud-backup')).toHaveCount(1)
    await remove()
    await page.getByTestId('cloud-delete-confirm').click()
    await expect(page.getByTestId('cloud-backup')).toHaveCount(0)
    expect((await source.core.cloud.history({})).items).toEqual([])
    expect(fs.readFileSync(path.join(destination, 'content/原笔记.md'), 'utf8')).toBe('named backup')
  } finally { await source.close(); await fixture.close(); await remote.close() }
})

test('Chrome：Endpoint 与其他连接字段样式一致，当前库操作按钮等宽对齐', async ({ page }) => {
  const fixture = await chromeShell()
  try {
    await page.goto(fixture.url + '?shell')
    await page.getByTestId('ribbon-settings').click()
    await page.getByTestId('cloud-connection-settings').locator('summary').click()
    const endpoint = page.getByTestId('cloud-endpoint'), bucket = page.getByTestId('cloud-bucket')
    await expect(endpoint).toHaveAttribute('type', 'url')
    const styleOf = (input: HTMLElement | SVGElement) => {
      const style = getComputedStyle(input)
      return ['height', 'backgroundColor', 'border', 'borderRadius', 'padding', 'fontFamily'].map(property => style[property as keyof CSSStyleDeclaration])
    }
    for (const width of [1280, 800]) {
      await page.setViewportSize({ width, height: 900 })
      expect(await endpoint.evaluate(styleOf)).toEqual(await bucket.evaluate(styleOf))
      const card = page.getByTestId('settings-current-vault')
      const buttons = await card.getByRole('button').evaluateAll(items => items.map(item => {
        const { x, width } = item.getBoundingClientRect()
        return [x, width]
      }))
      expect(buttons).toHaveLength(3)
      expect(buttons[1]).toEqual(buttons[0])
      expect(buttons[2]).toEqual(buttons[0])
      expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    }
  } finally { await fixture.close() }
})

test('Chrome：未保存配置和编辑器保存失败阻止立即备份，保留用户草稿', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3(), { app } = fixture
  try {
    await app.call('cloud:configure', { endpoint: remote.endpoint, region: 'us-east-1', bucket: 'fixture', prefix: 'save-protection', forcePathStyle: true,
      enabled: false, intervalMinutes: 5, accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' })
    await page.goto(fixture.url + '?shell')
    await page.getByTestId('ribbon-settings').click()
    await page.getByTestId('cloud-history').locator('summary').first().click()
    await expect(page.getByTestId('cloud-run')).toBeEnabled()
    await page.getByTestId('cloud-connection-settings').locator('summary').first().click()
    await page.getByTestId('cloud-prefix').fill('unsaved')
    await expect(page.getByTestId('cloud-run')).toBeDisabled()
    await page.getByTestId('cloud-prefix').fill('save-protection')
    await page.evaluate(async () => {
      const modulePath = '/src/utils/pendingEdits.ts'
      const { registerPendingEditor } = await import(/* @vite-ignore */ modulePath)
      registerPendingEditor(() => 'content/草稿.md', async () => { throw new Error('虚构草稿保存失败') })
    })
    await page.getByTestId('cloud-run').click()
    await expect(page.getByTestId('cloud-error')).toContainText('虚构草稿保存失败')
    expect([...remote.objects.keys()].some(key => key.includes('/backups/'))).toBe(false)
    await page.getByTestId('settings-nav-model').click()
    await page.getByTestId('settings-nav-vault').click()
    await page.getByTestId('cloud-history').locator('summary').first().click()
    await page.getByTestId('cloud-history-refresh').click()
    await expect(page.getByTestId('cloud-history-source')).toHaveValue('')
    await expect(page.getByTestId('cloud-vault-id')).toHaveCount(0)
    await expect(page.getByTestId('cloud-history-vault')).toHaveCount(0)
  } finally { await remote.close(); await fixture.close() }
})
