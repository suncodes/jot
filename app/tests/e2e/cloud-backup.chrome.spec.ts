import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '../chrome/fixtures'
import { chromeShell } from '../helpers/chrome-shell'
import { startFakeS3 } from '../helpers/fake-s3'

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
    await expect(page.getByTestId('cloud-run')).toBeDisabled()
    await page.getByTestId('cloud-endpoint').fill(remote.endpoint)
    await page.getByTestId('cloud-bucket').fill('fixture')
    await page.getByTestId('cloud-prefix').fill('chrome-fixture')
    await page.getByTestId('cloud-access-key').fill('fixture-access')
    await page.getByTestId('cloud-secret-key').fill('fixture-secret')
    await page.getByTestId('cloud-path-style').check()
    await page.getByTestId('cloud-save').click()
    await expect(page.getByTestId('cloud-access-key')).toHaveValue('')
    await expect(page.getByTestId('cloud-secret-key')).toHaveValue('')
    await expect(page.getByTestId('cloud-run')).toBeEnabled()
    await page.getByTestId('cloud-test').click()
    await expect(page.getByTestId('cloud-task')).toHaveAttribute('data-phase', 'done')
    await expect(page.getByTestId('cloud-task')).toContainText('校验通过')
    await page.getByTestId('cloud-run').click()
    await expect(page.getByTestId('cloud-task')).toContainText('增量备份已完成')
    await expect(page.getByTestId('cloud-transfer-bytes')).toContainText('已处理')
    await page.getByTestId('cloud-run').click()
    await expect(page.getByTestId('cloud-task')).toContainText('没有变化')
    await page.getByTestId('cloud-history').locator('summary').click()
    await page.getByTestId('cloud-history-refresh').click()
    await expect(page.getByTestId('cloud-backup')).toHaveCount(1)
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

test('Chrome：未保存配置和编辑器保存失败阻止立即备份，保留用户草稿', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3(), { app } = fixture
  try {
    await app.call('cloud:configure', { endpoint: remote.endpoint, region: 'us-east-1', bucket: 'fixture', prefix: 'save-protection', forcePathStyle: true,
      enabled: false, intervalMinutes: 5, accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' })
    await page.goto(fixture.url + '?shell')
    await page.getByTestId('ribbon-settings').click()
    await expect(page.getByTestId('cloud-run')).toBeEnabled()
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
    await expect(page.getByTestId('cloud-vault-id')).toContainText(app.core.cloud.status().settings.vaultId)
  } finally { await remote.close(); await fixture.close() }
})
