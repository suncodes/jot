import { describe, expect, it } from 'vitest'
import { displayParent, fileContexts, matchesFile } from '../../src/utils/fileNavigation'

describe('文件导航识别', () => {
  it('同名文件使用最短可区分目录，相同父目录继续补上祖先', () => {
    const files = [
      { path: 'content/工作/项目A/设计/说明.md', title: '说明' },
      { path: 'content/工作/项目B/设计/说明.md', title: '说明' },
      { path: 'content/生活/说明.md', title: '说明' },
      { path: 'content/工作/唯一.md', title: '唯一' },
    ]
    const contexts = fileContexts(files)
    expect(contexts.get(files[0]!.path)).toBe('项目A/设计')
    expect(contexts.get(files[1]!.path)).toBe('项目B/设计')
    expect(contexts.get(files[2]!.path)).toBe('生活')
    expect(contexts.has(files[3]!.path)).toBe(false)
  })

  it('同目录同标题的不同扩展名仍可区分，内容根目录有可读名称', () => {
    const files = [
      { path: 'content/说明.md', title: '说明' },
      { path: 'content/说明.markdown', title: '说明' },
    ]
    expect([...fileContexts(files).values()]).toEqual(files.map(file => file.path))
    expect(displayParent('content/规则.md')).toBe('内容根目录')
    expect(displayParent('ideas/2026/12/想法.md')).toBe('ideas/2026/12')
  })

  it('名称和目录分词组合匹配，忽略大小写，所有词都必须命中', () => {
    const file = { path: 'content/项目 A/API/登录.md', title: '登录接口' }
    expect(matchesFile(file, '项目 A 登录')).toBe(true)
    expect(matchesFile(file, 'api 登录')).toBe(true)
    expect(matchesFile(file, '项目 B 登录')).toBe(false)
    expect(matchesFile(file, '')).toBe(true)
  })
})
