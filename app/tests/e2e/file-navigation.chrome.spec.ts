import path from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../chrome/fixtures'
import { chromeShell } from '../helpers/chrome-shell'

test.use({ actionTimeout: 10000 })
async function openFiles(page: Page, paths: string[], keep = true): Promise<void> {
  await expect(page.getByTestId('shell')).toBeVisible()
  await page.evaluate(async ({ paths, keep }) => {
    const modulePath = '/src/stores/tabs.ts'
    const { useTabsStore } = await import(/* @vite-ignore */ modulePath)
    for (const path of paths) await useTabsStore().open(path, { newTab: keep })
  }, { paths, keep })
}

const tab = (page: Page, file: string) => page.getByTestId('tab').and(page.locator('[data-path=' + JSON.stringify(file) + ']'))
const fileRow = (page: Page, file: string) => page.getByTestId('library-file-row').and(page.locator('[data-path=' + JSON.stringify(file) + ']'))

test('Chrome：十层目录直接打开、聚焦返回和定位文件，侧栏无横向溢出且保留编辑器', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const base = 'content/工作/项目A/服务端/设计资料/接口/鉴权/登录/版本/说明'
  const file = base + '/登录接口规范与错误处理的完整中文说明.md'
  app.write(file, '# 登录接口\n初始正文')
  app.write('content/工作/正在编辑.md', '# 当前工作\n保留编辑位置')
  for (let index = 0; index < 30; index++) app.write('content/工作/目录' + index + '/资料.md', '虚构资料')
  await app.core.syncIndex()
  try {
    await page.goto(fixture.url + '?shell')
    await openFiles(page, ['content/工作/正在编辑.md'])
    const doc = page.locator('[data-testid="doc-view"]:visible')
    await doc.getByTestId('doc-toggle').click()
    const editor = doc.locator('.cm-content')
    await editor.fill('编辑中的草稿')
    const handle = await editor.elementHandle()
    const sidebar = page.getByTestId('library-sidebar')
    await sidebar.getByTestId('library-expand-all').click()
    await expect(fileRow(page, file)).toBeVisible()
    const directory = sidebar.locator('[data-directory-path=' + JSON.stringify(base) + ']')
    await directory.getByTestId('folder-more').click()
    await page.getByTestId('folder-focus').click()
    await expect(sidebar.getByTestId('library-focus-path')).toHaveAttribute('title', base)
    await expect(fileRow(page, file)).toBeVisible()
    expect(await handle!.evaluate(element => element.isConnected)).toBe(true)
    await expect(editor).toHaveText('编辑中的草稿')
    await fileRow(page, file).getByTestId('library-file').focus()
    await expect(page.getByTestId('library-path-hint')).toContainText(file)
    expect(await sidebar.locator('nav').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await fileRow(page, file).getByTestId('library-file').click()
    await expect(doc).toHaveAttribute('data-path', file)
    await expect(tab(page, file)).toHaveAttribute('data-preview', 'true')
    await page.getByTestId('library-focus-reset').click()
    await expect(sidebar.getByTestId('library-focus')).toHaveCount(0)
    await expect(fileRow(page, file)).toBeVisible()
    await page.getByTestId('library-expand-all').click()
    await page.getByTestId('library-locate').click()
    await expect(fileRow(page, file)).toHaveClass(/located/)
    await tab(page, 'content/工作/正在编辑.md').getByRole('tab').click()
    await expect(editor).toHaveText('编辑中的草稿')
    expect(await handle!.evaluate(element => element.isConnected)).toBe(true)
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: 850 })
      await expect(page.getByTestId('tabs-opened')).toBeVisible()
      expect(await sidebar.locator('nav').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    }
    await page.evaluate(async () => {
      const result = await window.jot.invoke('settings:set', { appearance: { theme: 'dark' } })
      if (!result.ok) throw new Error(result.error.message)
    })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.screenshot({ path: path.join(process.env.JOT_CHROME_TEST_ROOT!, 'navigation-dark.png') })
  } finally { await fixture.close() }
})

test('Chrome：同名标签可搜索，预览复用，编辑与光标保留，最近访问和快捷切换', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const files = ['content/工作/项目A/需求.md', 'content/工作/项目B/需求.md', 'content/工作/参考.md']
  for (const file of files) app.write(file, '# 资料\n' + Array.from({ length: 100 }, (_, index) => '第 ' + index + ' 行虚构材料').join('\n'))
  await app.core.syncIndex()
  try {
    await page.goto(fixture.url + '?shell')
    await openFiles(page, [files[0]!], false)
    await expect(tab(page, files[0]!)).toHaveCount(1)
    const original = page.locator('[data-testid="doc-view"]:visible')
    await original.getByTestId('doc-toggle').click()
    const editor = original.locator('.cm-content')
    await editor.press('Control+End')
    await editor.press('End')
    await editor.press('X')
    const selection = await editor.evaluate(element => ({ text: element.textContent, scrollTop: element.closest('.cm-scroller')?.scrollTop }))
    const handle = await editor.elementHandle()
    await expect(tab(page, files[0]!)).toHaveAttribute('data-preview', 'false')
    await openFiles(page, [files[1]!], false)
    await expect(tab(page, files[0]!)).toContainText('项目A')
    await expect(tab(page, files[1]!)).toContainText('项目B')
    await openFiles(page, [files[2]!], false)
    await expect(tab(page, files[1]!)).toHaveCount(0)
    await expect(tab(page, files[0]!)).toHaveCount(1)
    await page.getByTestId('tabs-opened').click()
    await page.getByTestId('quick-open-input').fill('项目A 需求')
    await expect(page.getByTestId('quick-open-item')).toHaveCount(1)
    await page.keyboard.press('Enter')
    await expect(original).toHaveAttribute('data-path', files[0]!)
    expect(await handle!.evaluate(element => element.isConnected)).toBe(true)
    expect(await editor.textContent()).toBe(selection.text)
    expect(await editor.evaluate(element => element.closest('.cm-scroller')?.scrollTop)).toBe(selection.scrollTop)
    await editor.focus()
    await editor.press('Y')
    await expect(editor).toHaveText(selection.text + 'Y')
    await page.keyboard.press('Control+Tab')
    await expect(page.locator('[data-testid="doc-view"]:visible')).toHaveAttribute('data-path', files[2]!)
    await page.keyboard.press('Control+Tab')
    await expect(page.locator('[data-testid="doc-view"]:visible')).toHaveAttribute('data-path', files[0]!)
    await page.keyboard.press('Control+o')
    await expect(page.getByTestId('quick-open-item').first()).toHaveAttribute('data-path', files[0]!)
    await page.getByTestId('quick-open-input').fill('项目B 需求')
    await expect(page.getByTestId('quick-open-item')).toHaveCount(1)
    await page.keyboard.press('Control+Enter')
    await expect(tab(page, files[1]!)).toHaveAttribute('data-preview', 'false')
    await tab(page, files[1]!).getByRole('tab').click({ button: 'right' })
    await page.getByTestId('tab-menu-close').click()
    await tab(page, files[0]!).getByRole('tab').click()
    await page.getByTestId('library-quick-open').click()
    await expect(page.getByTestId('quick-open')).toBeVisible()
    await page.keyboard.press('Escape')
    expect(await handle!.evaluate(element => element.isConnected)).toBe(true)
  } finally { await fixture.close() }
})

test('Chrome：保存失败阻止替换及关闭，保留标签和最近访问跟随路径变化', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const files = ['content/工作/甲.md', 'content/工作/乙.md']
  for (const file of files) app.write(file, '# 虚构资料\n正文')
  await app.core.syncIndex()
  try {
    await page.goto(fixture.url + '?shell')
    await openFiles(page, [files[0]!], false)
    await page.evaluate(async file => {
      const pendingPath = '/src/utils/pendingEdits.ts'
      const { registerPendingEditor } = await import(/* @vite-ignore */ pendingPath)
      ;(window as unknown as { removePending: () => void }).removePending = registerPendingEditor(() => file, async () => { throw new Error('本次测试模拟保存失败') })
    }, files[0]!)
    await openFiles(page, [files[1]!], false)
    await expect(tab(page, files[0]!)).toHaveCount(1)
    await expect(tab(page, files[1]!)).toHaveCount(0)
    await expect(page.getByTestId('toast').filter({ hasText: '本次测试模拟保存失败' })).toBeVisible()
    await page.getByTestId('toast').filter({ hasText: '本次测试模拟保存失败' }).getByRole('button', { name: '关闭', exact: true }).click()
    await tab(page, files[0]!).getByRole('tab').click({ button: 'right' })
    await page.getByTestId('tab-menu-close').click()
    await expect(page.getByTestId('toast').filter({ hasText: '本次测试模拟保存失败' })).toBeVisible()
    await expect(tab(page, files[0]!)).toHaveCount(1)
    await page.evaluate(() => (window as unknown as { removePending: () => void }).removePending())
    await openFiles(page, [files[1]!], true)
    await expect(tab(page, files[0]!)).toHaveCount(1)
    await tab(page, files[0]!).getByRole('tab').click({ button: 'right' })
    await page.getByTestId('tab-menu-keep').click()
    await expect(tab(page, files[0]!)).toHaveAttribute('data-preview', 'false')
    await page.evaluate(async () => {
      const modulePath = '/src/stores/tabs.ts'
      const { useTabsStore } = await import(/* @vite-ignore */ modulePath)
      const store = useTabsStore()
      store.retarget('content/工作/甲.md', 'content/工作/新目录/甲.md')
      if (!store.recent.some((entry: { path: string }) => entry.path === 'content/工作/新目录/甲.md')) throw new Error('最近访问未跟随路径变化')
    })
  } finally { await fixture.close() }
})

test('Chrome：完整十层树与聚焦滚动恢复，目录移动同步，切库重置导航状态', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const directory = 'content/工作/项目/服务端/接口/鉴权/登录/版本/资料/设计'
  app.write(directory + '/说明.md', '# 说明')
  for (let index = 0; index < 35; index++) app.write('content/工作/目录' + index + '/资料.md', '# 资料')
  await app.core.syncIndex()
  try {
    await page.goto(fixture.url + '?shell')
    await openFiles(page, [directory + '/说明.md'])
    const sidebar = page.getByTestId('library-sidebar'), nav = sidebar.locator('nav')
    await sidebar.getByTestId('library-expand-all').click()
    await expect(sidebar.locator('[data-directory-path="content/工作/项目/服务端/接口/鉴权"]')).toBeVisible()
    await expect(fileRow(page, directory + '/说明.md')).toBeVisible()
    expect(await nav.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await nav.evaluate(element => { element.scrollTop = 320 })
    await expect.poll(() => nav.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    const previousTop = await nav.evaluate(element => element.scrollTop)
    await page.evaluate(async directory => {
      const modulePath = '/src/stores/library.ts'
      const { useLibraryStore } = await import(/* @vite-ignore */ modulePath)
      useLibraryStore().focusDirectory(directory)
    }, directory)
    await expect(sidebar.getByTestId('library-focus')).toBeVisible()
    await page.getByTestId('library-focus-reset').click()
    await expect(sidebar.getByTestId('library-focus')).toHaveCount(0)
    await expect.poll(() => nav.evaluate(element => element.scrollTop)).toBe(previousTop)
    await page.evaluate(async directory => {
      const modulePath = '/src/stores/library.ts'
      const { useLibraryStore } = await import(/* @vite-ignore */ modulePath)
      useLibraryStore().focusDirectory(directory)
    }, directory)
    const moved = await app.call('folder:move', { path: directory, toDir: 'content/工作', name: '已移动资料' })
    await expect(sidebar.getByTestId('library-focus-path')).toHaveAttribute('title', moved.path)
    await expect(tab(page, moved.path + '/说明.md')).toBeVisible()
    await page.getByTestId('library-focus-parent').click()
    await expect(sidebar.getByTestId('library-focus-path')).toHaveAttribute('title', 'content/工作')
    await page.evaluate(async vault => {
      const modulePath = '/src/stores/app.ts'
      const { useAppStore } = await import(/* @vite-ignore */ modulePath)
      await useAppStore().openVault(vault, true)
    }, path.join(app.tmp.dir, 'second-vault'))
    await expect(sidebar.getByTestId('library-focus')).toHaveCount(0)
    await expect(page.getByTestId('tab')).toHaveCount(0)
    const recent = await page.evaluate(async () => {
      const modulePath = '/src/stores/tabs.ts'
      const { useTabsStore } = await import(/* @vite-ignore */ modulePath)
      return useTabsStore().recent
    })
    expect(recent).toEqual([])
  } finally { await fixture.close() }
})

test('Chrome：单子目录独立展示，在父目录创建同级文件夹并保留当前草稿', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const parent = 'content/工作/A', child = parent + '/A1', sibling = parent + '/A2'
  const note = 'content/工作/当前工作.md'
  app.write(child + '/资料.md', '# 子目录资料')
  app.write(note, '# 当前工作\n原始正文')
  await app.core.syncIndex()
  const directory = (relative: string) => page.getByTestId('library-sidebar').locator('[data-directory-path=' + JSON.stringify(relative) + ']')
  try {
    await page.goto(fixture.url + '?shell')
    await openFiles(page, [note])
    const doc = page.locator('[data-testid="doc-view"]:visible')
    await doc.getByTestId('doc-toggle').click()
    await doc.locator('.cm-content').fill('保留正在编辑的草稿')
    const editor = await doc.locator('.cm-content').elementHandle()
    await directory('content/工作').getByTestId('library-toggle').click()
    await expect(directory(parent).getByTestId('library-directory')).toHaveText('A')
    await directory(parent).getByTestId('library-toggle').click()
    await expect(directory(child).getByTestId('library-directory')).toHaveText('A1')
    await directory(parent).getByTestId('library-directory').click({ button: 'right' })
    await page.getByTestId('menu-folder').click()
    await expect(page.getByTestId('folder-action-path')).toHaveText('创建于：' + parent)
    await page.getByTestId('folder-name').fill('A2')
    await page.getByTestId('folder-confirm').click()
    await expect(page.getByTestId('app-dialog')).toHaveCount(0)
    await expect(directory(sibling)).toHaveClass(/located/)
    await expect(directory(child)).toBeVisible()
    const childBounds = await directory(child).getByTestId('library-directory').boundingBox()
    const siblingBounds = await directory(sibling).getByTestId('library-directory').boundingBox()
    expect(childBounds!.x).toBe(siblingBounds!.x)
    await expect(doc).toHaveAttribute('data-path', note)
    await expect(doc.locator('.cm-content')).toHaveText('保留正在编辑的草稿')
    expect(await editor!.evaluate(element => element.isConnected)).toBe(true)
    expect((await app.call('content:directories', { parentPath: parent })).map(entry => entry.path)).toEqual([child, sibling])
    await directory(child).getByTestId('library-directory').click({ button: 'right' })
    await page.getByTestId('menu-folder').click()
    await expect(page.getByTestId('folder-action-path')).toHaveText('创建于：' + child)
    await page.getByTestId('folder-name').fill('A1下的新目录')
    await page.getByTestId('folder-confirm').click()
    await expect(directory(child + '/A1下的新目录')).toHaveClass(/located/)
    await expect(directory(child).getByTestId('library-toggle')).toHaveAttribute('aria-expanded', 'true')
    await directory(parent).getByTestId('library-directory').click({ button: 'right' })
    await page.getByTestId('menu-folder').click()
    await page.getByTestId('folder-name').fill('A2')
    await page.getByTestId('folder-confirm').click()
    await expect(page.getByTestId('app-dialog').getByRole('alert')).toBeVisible()
    await expect(page.getByTestId('folder-action-path')).toHaveText('创建于：' + parent)
    await page.getByTestId('app-dialog').getByRole('button', { name: '取消', exact: true }).click()
    await expect(doc.locator('.cm-content')).toHaveText('保留正在编辑的草稿')
  } finally { await fixture.close() }
})

test('Chrome：各级保持16px缩进，文件目录同级对齐，祖先与当前对象区分显示', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const parent = 'content/工作/A', directoryPaths = [parent]
  for (let depth = 1; depth <= 7; depth++) directoryPaths.push(directoryPaths.at(-1)! + '/第' + depth + '层')
  const note = parent + '/说明.md', deepNote = directoryPaths.at(-1)! + '/深层说明.md'
  app.write(note, '# 同级说明')
  app.write(deepNote, '# 深层说明')
  app.write('content/生活/资料.md', '# 生活资料')
  await app.core.syncIndex()
  const directory = (relative: string) => page.getByTestId('library-sidebar').locator('[data-directory-path=' + JSON.stringify(relative) + ']')
  try {
    await page.goto(fixture.url + '?shell')
    await openFiles(page, [note])
    await page.getByTestId('library-expand-all').click()
    const sidebar = page.getByTestId('library-sidebar')
    const boxes = []
    for (const relative of directoryPaths) {
      const bounds = await directory(relative).boundingBox()
      expect(bounds!.height).toBe(32)
      boxes.push(bounds!)
    }
    for (let index = 1; index < boxes.length; index++) expect(boxes[index]!.x - boxes[index - 1]!.x).toBe(16)
    const folderIcon = await directory(directoryPaths[1]!).locator('.tree-label > svg').boundingBox()
    const fileIcon = await fileRow(page, note).locator('.file-link > svg').boundingBox()
    expect(folderIcon!.x).toBe(fileIcon!.x)
    const folderLabel = await directory(directoryPaths[1]!).locator('.tree-label > span').boundingBox()
    const fileLabel = await fileRow(page, note).locator('.file-link > span').boundingBox()
    expect(folderLabel!.x).toBe(fileLabel!.x)
    expect((await fileRow(page, note).boundingBox())!.height).toBe(32)
    await directory(parent).getByTestId('library-directory').click()
    await expect(directory(parent)).toHaveClass(/selected/)
    await tab(page, note).getByRole('tab').click()
    await expect(directory(parent)).toHaveClass(/ancestor/)
    await expect(directory(parent)).not.toHaveClass(/selected/)
    await expect(fileRow(page, note)).toHaveClass(/selected/)
    await expect(sidebar.locator('.shortcut.selected')).toHaveCount(0)
    await directory(parent).getByTestId('library-directory').hover()
    await page.screenshot({ path: path.join(process.env.JOT_CHROME_TEST_ROOT!, 'tree-hierarchy-light.png') })
    await page.evaluate(async () => { await window.jot.invoke('settings:set', { appearance: { theme: 'dark' } }) })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.screenshot({ path: path.join(process.env.JOT_CHROME_TEST_ROOT!, 'tree-hierarchy-dark.png') })
    await directory(directoryPaths.at(-1)!).getByTestId('folder-more').click()
    await page.getByTestId('folder-focus').click()
    await expect(sidebar.getByTestId('library-focus-path')).toHaveAttribute('title', directoryPaths.at(-1)!)
    await expect(fileRow(page, deepNote)).toBeVisible()
    expect(await sidebar.getByTestId('library-tree').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.setViewportSize({ width: 980, height: 800 })
    await page.screenshot({ path: path.join(process.env.JOT_CHROME_TEST_ROOT!, 'tree-focus-narrow.png') })
  } finally { await fixture.close() }
})

test('Chrome：预览保存等待期间开始编辑保留原标签，批量关闭失败不部分关闭', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const files = ['content/工作/原文.md', 'content/工作/资料.md', 'content/工作/其他.md']
  for (const file of files) app.write(file, '# 虚构正文')
  await app.core.syncIndex()
  try {
    await page.goto(fixture.url + '?shell')
    await openFiles(page, [files[0]!], false)
    await expect(page.locator('[data-testid="doc-view"]:visible').getByTestId('doc-toggle')).toBeVisible()
    await page.evaluate(async files => {
      const modulePath = '/src/stores/tabs.ts', pendingPath = '/src/utils/pendingEdits.ts'
      const { useTabsStore } = await import(/* @vite-ignore */ modulePath)
      const { registerPendingEditor } = await import(/* @vite-ignore */ pendingPath)
      let release!: () => void
      let ready!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      const started = new Promise<void>(resolve => { ready = resolve })
      const remove = registerPendingEditor(() => files[0]!, async () => { ready(); await pending })
      const opening = useTabsStore().open(files[1]!)
      await started
      ;(window as unknown as { pendingNavigation: { release: () => void; remove: () => void; opening: Promise<boolean> } }).pendingNavigation = { release, remove, opening }
    }, files)
    await page.locator('[data-testid="doc-view"]:visible').getByTestId('doc-toggle').click()
    await expect(tab(page, files[0]!)).toHaveAttribute('data-preview', 'false')
    await page.evaluate(async () => {
      const pending = (window as unknown as { pendingNavigation: { release: () => void; remove: () => void; opening: Promise<boolean> } }).pendingNavigation
      pending.release(); await pending.opening; pending.remove()
    })
    await expect(tab(page, files[0]!)).toHaveCount(1)
    await expect(tab(page, files[1]!)).toHaveAttribute('data-preview', 'true')
    await openFiles(page, [files[2]!])
    await page.evaluate(async file => {
      const modulePath = '/src/utils/pendingEdits.ts'
      const { registerPendingEditor } = await import(/* @vite-ignore */ modulePath)
      ;(window as unknown as { removeFailure: () => void }).removeFailure = registerPendingEditor(() => file, async () => { throw new Error('批量关闭模拟失败') })
    }, files[1]!)
    const count = await page.getByTestId('tab').count()
    await tab(page, files[2]!).getByRole('tab').click({ button: 'right' })
    await page.getByTestId('tab-menu-others').click()
    await expect(page.getByTestId('toast').filter({ hasText: '批量关闭模拟失败' })).toBeVisible()
    await expect(page.getByTestId('tab')).toHaveCount(count)
    await page.evaluate(() => (window as unknown as { removeFailure: () => void }).removeFailure())
  } finally { await fixture.close() }
})

test('Chrome：大量同名标签溢出时已打开入口固定可见，并可搜索返回原文档', async ({ page }) => {
  const fixture = await chromeShell(), { app } = fixture
  const files = Array.from({ length: 16 }, (_, index) => 'content/工作/项目' + index + '/需求.md')
  for (const file of files) app.write(file, '# 需求\n本项目的虚构资料')
  await app.core.syncIndex()
  try {
    await page.goto(fixture.url + '?shell')
    await page.setViewportSize({ width: 980, height: 800 })
    await openFiles(page, files)
    const opened = page.getByTestId('tabs-opened')
    const label = '已打开的标签页 · 共 ' + await page.getByTestId('tab').count() + ' 个'
    await expect(opened).toBeVisible()
    await expect(opened).toHaveAccessibleName(label)
    await expect(opened).toHaveAttribute('title', label)
    const buttonBounds = await opened.boundingBox()
    expect(buttonBounds!.width).toBe(28)
    expect(buttonBounds!.height).toBe(28)
    expect(await page.locator('.tab-strip').evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true)
    await expect(tab(page, files.at(-1)!)).toBeVisible()
    await opened.click()
    await expect(opened).toHaveAttribute('aria-expanded', 'true')
    await page.getByTestId('quick-open-input').fill('项目0 需求')
    await expect(page.getByTestId('quick-open-item')).toHaveCount(1)
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-testid="doc-view"]:visible')).toHaveAttribute('data-path', files[0]!)
    await expect(opened).toHaveAttribute('aria-expanded', 'false')
    await expect(tab(page, files[0]!)).toContainText('项目0')
    await expect(page.getByTestId('tabs-opened')).toBeVisible()
    const activeBounds = await tab(page, files[0]!).boundingBox(), stripBounds = await page.locator('.tab-strip').boundingBox()
    expect(activeBounds!.x).toBeGreaterThanOrEqual(stripBounds!.x - 1)
    expect(activeBounds!.x + activeBounds!.width).toBeLessThanOrEqual(stripBounds!.x + stripBounds!.width + 1)
  } finally { await fixture.close() }
})
