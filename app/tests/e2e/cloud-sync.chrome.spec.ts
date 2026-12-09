import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import type { CloudSyncManifest } from '../../shared/cloud'
import { test, expect } from '../chrome/fixtures'
import { chromeShell } from '../helpers/chrome-shell'
import { startFakeS3 } from '../helpers/fake-s3'

const passphrase = 'fixture-cloud-notes'

async function connect(page: Page, url: string, endpoint: string) {
  await page.goto(url + '?shell'); await page.getByTestId('ribbon-settings').click()
  await page.getByTestId('cloud-connection-settings').locator('summary').first().click()
  await page.getByTestId('cloud-endpoint').fill(endpoint); await page.getByTestId('cloud-bucket').fill('fixture')
  await page.getByTestId('cloud-access-key').fill('fixture-access'); await page.getByTestId('cloud-secret-key').fill('fixture-secret')
  await page.getByTestId('cloud-path-style').check(); await page.getByTestId('cloud-save').click()
  await expect(page.getByTestId('cloud-connection-state')).toHaveText('待测试')
  await page.getByTestId('cloud-test').click()
  await expect(page.getByTestId('cloud-connected')).toHaveText('S3 已连接')
}

async function find(page: Page, value: string) {
  await page.getByTestId('sync-passphrase').fill(value)
  await page.getByTestId('sync-passphrase-submit').click()
}

test('Chrome：邀请加入、双向同步、草稿保护与批量处理冲突', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3(), { app } = fixture
  const second = await chromeShell(), guest = second.app, guestPage = await page.context().newPage()
  const root = path.join(guest.tmp.dir, 'joined')
  fs.mkdirSync(root)
  guest.platform.pickDirectory = async () => root
  app.write('content/同步笔记.md', 'initial')
  app.write('content/另一份笔记.md', 'initial second')
  guest.write('content/本机笔记.md', 'local retained')
  await app.core.syncIndex()
  const resumeFromUI = async () => {
    const previous = app.core.cloud.status().task?.id
    await expect(page.getByTestId('sync-pause')).toHaveText('开启同步')
    await page.getByTestId('sync-pause').click()
    await expect.poll(() => app.core.cloud.status().task?.id).not.toBe(previous)
    await app.core.cloud.settle()
    await expect(page.getByTestId('sync-message')).toContainText('已同步')
    await expect(page.getByTestId('settings-backup')).toHaveCount(0)
    await expect(page.getByTestId('cloud-sync-settings')).not.toContainText(path.basename(app.root))
  }
  try {
    await connect(page, fixture.url, remote.endpoint)
    await page.getByTestId('sync-upload').click()
    await expect(page.getByRole('dialog')).toContainText('独立的云端笔记库')
    expect(app.core.cloud.status().sync).toBeUndefined()
    await page.getByTestId('sync-upload-confirm').click()
    await expect(page.getByTestId('sync-message')).toContainText('已同步')
    expect(app.core.cloud.status().settings.enabled).toBe(false)
    const remoteId = app.core.cloud.status().sync!.vaultId
    await page.getByTestId('sync-more').click()
    await page.getByTestId('sync-share').click()
    await find(page, passphrase)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(fixture.url).origin })
    await page.getByTestId('sync-invite-confirm').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const invite = await page.evaluate(() => navigator.clipboard.readText())
    expect(invite.startsWith('jot://join?')).toBe(true)
    expect(invite).not.toContain('fixture-secret')

    await guestPage.goto(second.url + '?shell'); await guestPage.getByTestId('ribbon-settings').click()
    const findInvite = async () => {
      await guestPage.getByTestId('sync-join').click()
      await guestPage.getByTestId('sync-passphrase').fill(invite)
      await expect(guestPage.getByTestId('sync-invite-target')).toContainText(remote.endpoint)
      await guestPage.getByTestId('join-access-key').fill('fixture-access')
      await guestPage.getByTestId('join-secret-key').fill('fixture-secret')
      await guestPage.getByTestId('sync-passphrase-submit').click()
    }
    await findInvite()
    await expect(guestPage.getByTestId('sync-found')).toHaveText('找到「vault」')
    await expect(guestPage.getByTestId('sync-join-new')).toBeChecked()
    expect(fs.readdirSync(root)).toEqual([])
    await guestPage.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    expect(guest.core.cloud.status().sync).toBeUndefined()
    expect(guest.core.cloud.status().settings.bucket).toBe('')
    await findInvite()
    await Promise.all([
      guestPage.waitForNavigation(),
      guestPage.getByTestId('sync-join-confirm').click(),
    ])
    expect(guest.core.vault.path).toBe(root)
    expect(guest.core.cloud.status().sync).toMatchObject({ vaultId: remoteId, enabled: true, canShare: false })
    expect(guest.core.cloud.status().settings.enabled).toBe(false)
    expect(fs.readFileSync(path.join(root, 'content/同步笔记.md'), 'utf8')).toBe('initial')
    expect(fs.readFileSync(guest.file('content/本机笔记.md'), 'utf8')).toBe('local retained')
    expect(fs.existsSync(path.join(root, 'content/本机笔记.md'))).toBe(false)
    const service = guest.core.cloud
    await service.settle()
    fs.writeFileSync(path.join(root, 'content/同步笔记.md'), 'remote update', 'utf8')
    service.runSync(); await service.settle()
    await page.getByTestId('sync-pause').click(); await expect(page.getByTestId('sync-message')).toContainText('已暂停')
    await expect(page.getByTestId('sync-run')).toHaveCount(0)
    await expect(page.getByTestId('sync-preview')).toHaveCount(0)
    expect(fs.readFileSync(path.join(app.root, 'content/同步笔记.md'), 'utf8')).toBe('initial')
    await resumeFromUI()
    expect(fs.readFileSync(path.join(app.root, 'content/同步笔记.md'), 'utf8')).toBe('remote update')
    const originalTime = fs.statSync(path.join(root, 'content/同步笔记.md')).mtime
    expect(app.core.index.searchIndexed({ text: 'edited' }).total).toBe(0)
    fs.writeFileSync(path.join(root, 'content/同步笔记.md'), 'remote edited', 'utf8')
    fs.utimesSync(path.join(root, 'content/同步笔记.md'), originalTime, originalTime); service.runSync(); await service.settle()
    await page.getByTestId('sync-pause').click(); await resumeFromUI()
    expect(app.core.index.searchIndexed({ text: 'edited' }).items.some(item => item.doc.path === 'content/同步笔记.md')).toBe(true)
    await app.core.syncIndex()
    await page.evaluate(async () => {
      const appModule = '/src/stores/app.ts', tabsModule = '/src/stores/tabs.ts'
      const { useAppStore } = await import(appModule), { useTabsStore } = await import(tabsModule)
      useAppStore().showSettings = false; await useTabsStore().open('content/同步笔记.md', { newTab: true })
    })
    const document = page.locator('[data-testid="doc-view"]:visible')
    await document.getByTestId('doc-toggle').click()
    fs.writeFileSync(path.join(root, 'content/同步笔记.md'), 'second remote update', 'utf8')
    fs.writeFileSync(path.join(root, 'content/另一份笔记.md'), 'other cloud version', 'utf8')
    app.write('content/另一份笔记.md', 'other local version')
    service.runSync(); await service.settle()
    await document.locator('.cm-content').fill('不能丢失的草稿')
    app.core.cloud.runSync(); await app.core.cloud.settle()
    expect(fs.readFileSync(path.join(app.root, 'content/同步笔记.md'), 'utf8')).toContain('不能丢失的草稿')
    await expect(document.locator('.cm-content')).toHaveText('不能丢失的草稿')
    await expect(document.locator('.cm-content')).toHaveAttribute('contenteditable', 'true')
    app.core.cloud.previewSync(); await app.core.cloud.settle()
    await page.getByTestId('ribbon-settings').click(); await expect(page.getByTestId('sync-conflict')).toHaveCount(2)
    await page.getByTestId('sync-conflicts').locator('summary').click()
    await page.getByTestId('sync-conflict-select').first().check()
    await expect(page.getByTestId('sync-conflict-all')).toHaveJSProperty('indeterminate', true)
    await page.getByTestId('sync-conflict-all').check()
    await expect(page.getByTestId('sync-conflict-selected')).toHaveText('已选 2 项')
    await page.getByTestId('sync-batch-both').click()
    const batch = page.getByRole('dialog', { name: '批量处理冲突' })
    await expect(batch).toContainText('对选中的 2 项冲突执行')
    await batch.getByRole('button', { name: '取消' }).click()
    await expect(page.getByTestId('sync-conflict')).toHaveCount(2)
    await page.getByTestId('sync-batch-both').click()
    await page.getByTestId('sync-batch-confirm').click()
    await expect(page.getByTestId('sync-conflict')).toHaveCount(0)
    expect(fs.readdirSync(path.join(app.root, 'content')).filter(name => name.includes('.conflict-'))).toHaveLength(2)
    const heading = page.getByTestId('cloud-sync-settings').getByRole('heading', { name: '云端笔记库' })
    const center = (element: HTMLElement | SVGElement) => {
      const box = element.getBoundingClientRect()
      return box.y + box.height / 2
    }
    for (const width of [1280, 800]) {
      await page.setViewportSize({ width, height: 900 })
      expect(await page.getByTestId('cloud-sync-settings').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
      expect(Math.abs(await heading.evaluate(center) - await page.getByTestId('sync-pause').evaluate(center))).toBeLessThan(1)
    }
  } finally { await guestPage.close(); await second.close(); await fixture.close(); await remote.close() }
})

test('Chrome：清空 S3 后批量保留本地并重新上传正文、属性与附件', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3(), { app } = fixture
  const note = 'content/项目/笔记.md', attachment = 'content/项目/附件.bin'
  const files = new Map([
    [note, '原始正文'],
    [note + '.meta.yaml', 'tags: [项目]'],
    [attachment, 'fixture attachment'],
  ])
  try {
    for (const [relative, data] of files) app.write(relative, data)
    await connect(page, fixture.url, remote.endpoint)
    await page.getByTestId('sync-upload').click()
    await page.getByTestId('sync-upload-confirm').click()
    await expect(page.getByTestId('sync-message')).toContainText('已同步')
    await app.core.cloud.settle()
    const headKey = [...remote.objects.keys()].find(key => key.endsWith('/sync/head.json'))!
    expect(headKey).toBeDefined()
    const prefix = headKey.slice(0, -'sync/head.json'.length)
    const repositoryKey = `${prefix}sync/repository.json`
    const { vaultId, name } = JSON.parse(remote.objects.get(repositoryKey)!.body.toString()) as { vaultId: string; name: string }

    remote.objects.clear()
    const newNote = 'content/新目录/新增.md'
    files.set(note, '清空后编辑的正文')
    files.set(newNote, '清空后新增的笔记')
    app.write(note, files.get(note)!)
    app.write(newNote, files.get(newNote)!)
    app.core.cloud.runSync()
    await app.core.cloud.settle()
    const conflicts = app.core.cloud.status().sync!.conflicts
    expect(conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: note, canResolve: true }),
      expect.objectContaining({ path: attachment, canResolve: true }),
    ]))
    expect([...remote.objects.values()].some(item => item.body.toString() === files.get(note))).toBe(false)
    await page.getByTestId('sync-conflicts').locator('summary').click()
    await page.getByTestId('sync-conflict-all').check()
    await page.getByTestId('sync-batch-local').click()
    const previousTask = app.core.cloud.status().task?.id
    await page.getByTestId('sync-batch-confirm').click()
    await expect.poll(() => app.core.cloud.status().task?.id).not.toBe(previousTask)
    await app.core.cloud.settle()
    expect(app.core.cloud.status().task).toMatchObject({ operation: 'sync', phase: 'done' })
    await expect(page.getByRole('dialog', { name: '批量处理冲突' })).toHaveCount(0)
    await expect(page.getByTestId('sync-conflicts')).toHaveCount(0)

    expect(JSON.parse(remote.objects.get(repositoryKey)!.body.toString())).toMatchObject({ vaultId, name })
    const { revisionId } = JSON.parse(remote.objects.get(headKey)!.body.toString()) as { revisionId: string }
    const manifest = JSON.parse(remote.objects.get(`${prefix}sync/manifests/${revisionId}.json`)!.body.toString()) as CloudSyncManifest
    for (const [relative, data] of files) {
      const entry = manifest.entries.find(item => item.path === relative)
      expect(entry?.kind).toBe('file')
      if (entry?.kind === 'file') expect(remote.objects.get(`${prefix}objects/${entry.sha256}`)?.body.toString()).toBe(data)
      expect(fs.readFileSync(app.file(relative), 'utf8')).toBe(data)
    }
  } finally { await fixture.close(); await remote.close() }
})

test('Chrome：部分云端库缺少目录时确认一次并补传完整目录', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3(), { app } = fixture
  const directory = 'content/活动记录', note = `${directory}/子目录/笔记.md`
  const attachment = `${directory}/子目录/附件.bin`, emptyDirectory = `${directory}/空目录`
  const files = new Map([[note, '原始正文'], [note + '.meta.yaml', 'tags: [记录]'], [attachment, 'fixture attachment']])
  const affected = (entry: { path: string }) => entry.path === directory || entry.path.startsWith(directory + '/')
  try {
    for (const [relative, data] of files) app.write(relative, data)
    app.write('content/其他笔记.md', 'already synchronized')
    fs.mkdirSync(app.file(emptyDirectory))
    await connect(page, fixture.url, remote.endpoint)
    await page.getByTestId('sync-upload').click()
    await page.getByTestId('sync-upload-confirm').click()
    await expect(page.getByTestId('sync-message')).toContainText('已同步')
    await app.core.cloud.settle()

    const headKey = [...remote.objects.keys()].find(key => key.endsWith('/sync/head.json'))!
    const prefix = headKey.slice(0, -'sync/head.json'.length)
    const readHead = () => JSON.parse(remote.objects.get(headKey)!.body.toString()) as { version: 1; vaultId: string; revisionId: string; manifestSha256: string }
    const readManifest = (revision: string) => JSON.parse(remote.objects.get(`${prefix}sync/manifests/${revision}.json`)!.body.toString()) as CloudSyncManifest
    const oldHead = readHead(), original = readManifest(oldHead.revisionId), partialRevision = randomUUID()
    const partial = { ...original, revisionId: partialRevision, parentRevisionId: original.revisionId, entries: original.entries.filter(entry => !affected(entry)) }
    const partialBytes = Buffer.from(JSON.stringify(partial))
    remote.objects.set(`${prefix}sync/manifests/${partialRevision}.json`, { body: partialBytes })
    remote.objects.set(headKey, { body: Buffer.from(JSON.stringify({ ...oldHead, revisionId: partialRevision,
      manifestSha256: createHash('sha256').update(partialBytes).digest('hex') })) })
    for (const entry of original.entries.filter(affected)) {
      if (entry.kind === 'file') remote.objects.delete(`${prefix}objects/${entry.sha256}`)
    }

    files.set(note, '本地已修改正文')
    files.set(`${directory}/新增笔记.md`, '本地新增内容')
    for (const [relative, data] of files) app.write(relative, data)
    app.core.cloud.runSync()
    await app.core.cloud.settle()
    await page.getByTestId('sync-conflicts').locator('summary').click()
    const conflict = page.getByTestId('sync-conflict')
    await expect(conflict).toHaveCount(1)
    await expect(conflict).toContainText(directory)
    await expect(page.getByTestId('sync-conflict-select')).toHaveCount(0)
    const repair = conflict.getByTestId('sync-repair-directory')
    const confirmation = page.getByRole('dialog', { name: '补传云端目录' })
    await repair.click()
    await expect(confirmation).toContainText(`${files.size} 个文件`)
    await confirmation.getByRole('button', { name: '取消', exact: true }).click()
    expect(readHead().revisionId).toBe(partialRevision)

    const start = remote.requests.length
    await repair.click()
    const previousTask = app.core.cloud.status().task?.id
    await confirmation.getByTestId('sync-repair-directory-confirm').click()
    await expect.poll(() => app.core.cloud.status().task?.id).not.toBe(previousTask)
    await app.core.cloud.settle()
    expect(app.core.cloud.status().task).toMatchObject({ operation: 'sync', phase: 'done' })
    await expect(page.getByTestId('sync-conflicts')).toHaveCount(0)
    const head = readHead(), restored = readManifest(head.revisionId)
    expect(restored.parentRevisionId).toBe(partialRevision)
    expect(restored.entries.filter(entry => !affected(entry))).toEqual(partial.entries)
    expect(restored.entries).toContainEqual({ path: emptyDirectory, kind: 'directory' })
    const writes = remote.requests.slice(start).filter(request => request.method === 'PUT')
    expect(writes.filter(request => request.key === headKey)).toHaveLength(1)
    expect(writes.at(-2)?.key).toBe(`${prefix}sync/manifests/${head.revisionId}.json`)
    expect(writes.at(-1)?.key).toBe(headKey)
    for (const [relative, data] of files) {
      const entry = restored.entries.find(item => item.path === relative)
      expect(entry?.kind).toBe('file')
      if (entry?.kind === 'file') expect(remote.objects.get(`${prefix}objects/${entry.sha256}`)?.body).toEqual(Buffer.from(data))
      expect(fs.readFileSync(app.file(relative), 'utf8')).toBe(data)
    }
  } finally { await fixture.close(); await remote.close() }
})

test('Chrome：S3 忽略条件写入时拒绝开启双向同步', async ({ page }) => {
  const fixture = await chromeShell(), remote = await startFakeS3({ ignoreConditions: true })
  try {
    await connect(page, fixture.url, remote.endpoint)
    await page.getByTestId('sync-upload').click()
    await page.getByTestId('sync-upload-confirm').click()
    await expect(page.getByTestId('cloud-task')).toContainText('未遵守条件写入')
    expect(fixture.app.core.cloud.status().sync).toBeUndefined()
    expect(remote.objects.size).toBe(0)
    await expect(page.getByTestId('sync-upload')).toBeEnabled()
  } finally { await fixture.close(); await remote.close() }
})

test('Chrome：从已同步的本地库加入另一云端库，替换后仍可查看原库位置', async ({ page }) => {
  const fixture = await chromeShell(), second = await chromeShell(), remote = await startFakeS3(), { app } = fixture
  const ownerPage = await page.context().newPage()
  app.write('content/本机.md', 'local retained')
  second.app.write('content/云端.md', 'cloud data')
  try {
    for (const [devicePage, url] of [[ownerPage, second.url], [page, fixture.url]] as const) {
      await connect(devicePage, url, remote.endpoint)
      await devicePage.getByTestId('sync-upload').click()
      await devicePage.getByTestId('sync-upload-confirm').click()
      await expect(devicePage.getByTestId('sync-message')).toContainText('已同步')
    }
    await ownerPage.getByTestId('sync-more').click(); await ownerPage.getByTestId('sync-share').click(); await find(ownerPage, passphrase)
    await expect(ownerPage.getByTestId('sync-invite-confirm')).toBeEnabled()
    await ownerPage.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click()
    await page.getByTestId('sync-more').click()
    await page.getByTestId('sync-join').click(); await find(page, passphrase)
    await expect(page.getByTestId('sync-found')).toBeVisible()
    await page.getByTestId('sync-join-replace').check()
    await expect(page.getByRole('dialog')).toContainText('同级恢复目录')
    expect(fs.readFileSync(app.file('content/本机.md'), 'utf8')).toBe('local retained')
    await Promise.all([page.waitForNavigation(), page.getByTestId('sync-join-confirm').click()])
    await page.getByTestId('ribbon-settings').click()
    const recovery = app.core.cloud.status().sync!.recoveryPath!
    await expect(page.getByTestId('sync-recovery-path')).toHaveText(recovery)
    expect(fs.readFileSync(path.join(recovery, 'content/本机.md'), 'utf8')).toBe('local retained')
    expect(fs.readFileSync(app.file('content/云端.md'), 'utf8')).toBe('cloud data')
  } finally { await ownerPage.close(); await second.close(); await fixture.close(); await remote.close() }
})
