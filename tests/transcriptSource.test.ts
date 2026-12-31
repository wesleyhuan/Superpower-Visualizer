import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TranscriptSource } from '../src/transcriptSource'
import type { FrontendEvent } from '../src/types'

// 每筆記錄一行 JSON,寫成 .jsonl
const jsonl = (recs: any[]) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n'

let dir: string
let mainFile: string
let events: FrontendEvent[]
let src: TranscriptSource

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tail-'))
  mainFile = join(dir, 'sess.jsonl')
  events = []
})
afterEach(() => {
  src?.stop()
  rmSync(dir, { recursive: true, force: true })
})

describe('TranscriptSource backfill', () => {
  it('把 main 檔的對話與工具轉出來', () => {
    writeFileSync(mainFile, jsonl([
      { type: 'user', message: { content: '幫我看一下' } },
      { type: 'assistant', message: { content: [
        { type: 'text', text: '好。' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
      ] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'ok' }] } },
    ]))
    src = new TranscriptSource(mainFile, (e) => events.push(...e))
    src.start()

    expect(events).toContainEqual({ kind: 'message', role: 'user', text: '幫我看一下' })
    // assistant 敘述現在是原始 assistant-text 事件(reason 配對在 assembler 做,不在 TranscriptSource)
    expect(events).toContainEqual({ kind: 'assistant-text', parentId: null, text: '好。' })
    expect(events).toContainEqual({ kind: 'tree:status', id: 't1', status: 'done' })
  })

  it('Agent tool_result(agentId)→ 追蹤 subagent 檔,其工具掛在該 Agent 節點下', () => {
    const agentId = 'abc123'
    writeFileSync(mainFile, jsonl([
      { type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'agentTool', name: 'Agent', input: { description: '研究' } },
      ] } },
      {
        type: 'user',
        toolUseResult: { agentId },
        message: { content: [{ type: 'tool_result', tool_use_id: 'agentTool', is_error: false, content: 'done' }] },
      },
    ]))
    const subDir = join(dir, 'sess', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(join(subDir, `agent-${agentId}.jsonl`), jsonl([
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'subGrep', name: 'Grep', input: { pattern: 'x' } }] } },
    ]))

    src = new TranscriptSource(mainFile, (e) => events.push(...e))
    src.start() // backfill main → 發現連結 → 同一個 tick 內吃 subagent 檔

    // 主 Agent 節點
    expect(events).toContainEqual({
      kind: 'tree:node',
      node: { id: 'agentTool', parentId: null, type: 'subagent', label: 'subagent: 研究', status: 'running' },
    })
    // subagent 內的 Grep 掛在 agentTool 之下
    const sub = events.find((e) => e.kind === 'tree:node' && (e as any).node.id === 'subGrep') as any
    expect(sub.node.parentId).toBe('agentTool')
  })
})

describe('TranscriptSource 輪詢新增行', () => {
  it('start 後追加的行會被吃進來', async () => {
    writeFileSync(mainFile, jsonl([{ type: 'user', message: { content: '第一句' } }]))
    src = new TranscriptSource(mainFile, (e) => events.push(...e), 30)
    src.start()
    expect(events.some((e) => e.kind === 'message' && (e as any).text === '第一句')).toBe(true)

    // 追加一行(逐字稿是 append-only)
    writeFileSync(mainFile, jsonl([
      { type: 'user', message: { content: '第一句' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: '第二句' }] } },
    ]))
    await new Promise((r) => setTimeout(r, 80))
    // 追加的是 assistant 敘述 → 原始 assistant-text 事件
    expect(events.some((e) => e.kind === 'assistant-text' && (e as any).text === '第二句')).toBe(true)
  })
})

describe('TranscriptSource 增量讀取(只讀新增的部分)', () => {
  const texts = () => events.filter((e) => e.kind === 'assistant-text').map((e) => (e as any).text)
  const say = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms))

  it('讀取位置跟著檔案大小走,追加後只吃新的那段', async () => {
    writeFileSync(mainFile, jsonl([say('一')]))
    src = new TranscriptSource(mainFile, (e) => events.push(...e), 30)
    src.start()
    expect(src.readOffset(mainFile)).toBe(statSync(mainFile).size)

    appendFileSync(mainFile, jsonl([say('二')]))
    await wait()
    expect(src.readOffset(mainFile)).toBe(statSync(mainFile).size)
    expect(texts()).toEqual(['一', '二']) // 舊的「一」沒有被重送
  })

  it('檔案沒變時不重送任何事件', async () => {
    writeFileSync(mainFile, jsonl([say('一')]))
    src = new TranscriptSource(mainFile, (e) => events.push(...e), 20)
    src.start()
    const n = events.length
    await wait()
    expect(events.length).toBe(n)
  })

  it('一行寫到一半:等換行出現才處理,而且只處理一次', async () => {
    writeFileSync(mainFile, '')
    src = new TranscriptSource(mainFile, (e) => events.push(...e), 20)
    src.start()
    const line = JSON.stringify(say('半行'))
    appendFileSync(mainFile, line.slice(0, 10))
    await wait()
    expect(texts()).toEqual([])
    appendFileSync(mainFile, line.slice(10) + '\n')
    await wait()
    expect(texts()).toEqual(['半行'])
  })

  it('中文字被切在兩次寫入之間也不會變亂碼', async () => {
    writeFileSync(mainFile, '')
    src = new TranscriptSource(mainFile, (e) => events.push(...e), 20)
    src.start()
    const bytes = Buffer.from(JSON.stringify(say('中文逐字稿')) + '\n', 'utf8')
    const cut = bytes.indexOf(Buffer.from('文', 'utf8')) + 1 // 切在「文」的 3 個 byte 中間
    appendFileSync(mainFile, bytes.subarray(0, cut))
    await wait()
    appendFileSync(mainFile, bytes.subarray(cut))
    await wait()
    expect(texts()).toEqual(['中文逐字稿'])
  })

  it('檔案被截斷(換成新檔)時從頭讀新內容', async () => {
    writeFileSync(mainFile, jsonl([say('舊的很長很長的一句'), say('舊二')]))
    src = new TranscriptSource(mainFile, (e) => events.push(...e), 20)
    src.start()
    writeFileSync(mainFile, jsonl([say('新')]))
    await wait()
    expect(texts()).toEqual(['舊的很長很長的一句', '舊二', '新'])
  })
})
