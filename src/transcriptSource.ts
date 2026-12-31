import { existsSync, statSync, readdirSync, openSync, readSync, closeSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { homedir } from 'node:os'
import type { FrontendEvent } from './types'
import { translateTranscript } from './translateTranscript'
import { firstCwd } from './sessions'

// Route A tailer:輪詢一個「正在跑」的 Claude Code session 逐字稿(main + subagents/),
// 把新增的行轉成 FrontendEvent 餵給 emit()。純觀察、唯讀。
//
// 連結機制(見 spike):main 檔的 Agent tool_result 帶 toolUseResult.agentId,
// 對應到 subagents/agent-<agentId>.jsonl;該子檔內的工具就掛在這個 Agent tool_use 節點下。
export class TranscriptSource {
  private readonly subDir: string
  // 每個檔的讀取進度:offset = 下次從第幾個 byte 開始讀;pending = 上次讀到但還沒遇到換行的尾巴;
  // line = 已處理幾行(只用在錯誤訊息)。每次 poll 只讀 offset 之後新增的部分,不再整檔重讀(issue #3)。
  private cursors = new Map<string, { offset: number; pending: Buffer; line: number }>()
  private tracked = new Map<string, string | null>() // file → parentId(main 為 null)
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly mainFile: string,
    private readonly emit: (events: FrontendEvent[]) => void,
    private readonly pollMs = 400,
  ) {
    this.subDir = join(dirname(mainFile), basename(mainFile, '.jsonl'), 'subagents')
    this.tracked.set(mainFile, null)
  }

  /** 先把現有內容補齊(backfill),再開始輪詢新增行。 */
  start(): void {
    console.log(`[tail] 開始追蹤:${this.mainFile}`)
    console.log(`[tail] subagents 目錄:${this.subDir}(${existsSync(this.subDir) ? '存在' : '尚無'})`)
    this.tick()
    this.timer = setInterval(() => this.tick(), this.pollMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private tick(): void {
    // 反覆掃到不再有新行為止:main 先跑會發現 subagent 對應並加入 tracked,
    // 同一個 tick 內就要把新登記的子檔也吃掉(否則 backfill 會漏一層)。
    let progressed = true
    while (progressed) {
      progressed = false
      for (const [file, parentId] of [...this.tracked]) {
        if (this.consumeNewLines(file, parentId)) progressed = true
      }
    }
  }

  private consumeNewLines(file: string, parentId: string | null): boolean {
    if (!existsSync(file)) return false
    const chunk = this.readAppended(file)
    if (!chunk) return false

    let line = this.cursors.get(file)!.line
    for (const raw of chunk.split('\n')) {
      const i = line++
      if (!raw.trim()) continue
      let rec: any
      try {
        rec = JSON.parse(raw)
      } catch (err) {
        console.error(`[tail] JSON 解析失敗(${basename(file)} 第 ${i} 行):`, err)
        continue
      }
      this.emit(translateTranscript(rec, parentId))
      this.linkSubagent(rec) // 發現 Agent→子檔對應時,開始追蹤該子檔
    }
    this.cursors.get(file)!.line = line
    return true
  }

  // 從上次的 offset 讀到檔尾,回傳「新增的完整行」(不含最後的換行);沒有新的完整行就回 null。
  // 最後一段沒有換行的尾巴當作可能還沒寫完,先存在 pending,下次接著讀到的內容一起處理。
  // 用 byte 而不是字元切:換行(0x0A)在 UTF-8 裡不會出現在多位元組字元中間,
  // 所以在換行處切開一定不會把中文切壞;被切在一半的字元會留在 pending 等下一次。
  private readAppended(file: string): string | null {
    let size: number
    try {
      size = statSync(file).size
    } catch (err) {
      console.error(`[tail] 讀取失敗 ${file}:`, err)
      return null
    }
    let cur = this.cursors.get(file)
    if (!cur) {
      cur = { offset: 0, pending: Buffer.alloc(0), line: 0 }
      this.cursors.set(file, cur)
    }
    if (size < cur.offset) {
      // 檔案變短 = 被截斷或換成新檔(逐字稿正常是只增不減)。從頭重讀新內容。
      console.warn(`[tail] ${basename(file)} 變短了(${cur.offset} → ${size} bytes),從頭重讀`)
      cur.offset = 0
      cur.pending = Buffer.alloc(0)
      cur.line = 0
    }
    if (size === cur.offset) return null // 沒有新內容:連開檔都不用

    const fresh = Buffer.alloc(size - cur.offset)
    let fd: number | null = null
    try {
      fd = openSync(file, 'r')
      let got = 0
      while (got < fresh.length) {
        const n = readSync(fd, fresh, got, fresh.length - got, cur.offset + got)
        if (n === 0) break // 讀的同時檔案被截斷
        got += n
      }
      cur.offset += got
      const buf = cur.pending.length ? Buffer.concat([cur.pending, fresh.subarray(0, got)]) : fresh.subarray(0, got)
      const lastNl = buf.lastIndexOf(0x0a)
      if (lastNl === -1) {
        cur.pending = Buffer.from(buf) // 還沒有完整的一行
        return null
      }
      cur.pending = Buffer.from(buf.subarray(lastNl + 1))
      return buf.subarray(0, lastNl).toString('utf8')
    } catch (err) {
      console.error(`[tail] 讀取失敗 ${file}:`, err)
      return null
    } finally {
      if (fd !== null) closeSync(fd)
    }
  }

  /** 測試用:這個檔目前讀到第幾個 byte(還沒讀過回 0)。 */
  readOffset(file: string): number {
    return this.cursors.get(file)?.offset ?? 0
  }

  // 若這筆是 Agent 的 tool_result(帶 agentId),就把對應的 subagent 檔加入追蹤,
  // 掛在該 tool_use 節點下。
  private linkSubagent(rec: any): void {
    const agentId = rec?.toolUseResult?.agentId
    if (!agentId) return
    const content = rec.message?.content
    const tid = Array.isArray(content)
      ? content.find((b: any) => b?.type === 'tool_result')?.tool_use_id
      : undefined
    if (!tid) return
    const file = join(this.subDir, `agent-${agentId}.jsonl`)
    if (this.tracked.has(file)) return
    this.tracked.set(file, tid) // 掛在 Agent tool_use 節點(tid)下;不存在也先登記,之後出現就會被吃
    console.log(`[tail] 連結 subagent:agent-${agentId} → 掛在 ${tid}`)
  }
}

// session 的工作目錄(顯示在 UI 標題列):取逐字稿的 cwd,讀不到就回檔名。
export function readWorkspace(file: string): string {
  return firstCwd(file) || file
}

// 自動挑選最近修改的 session 檔(排除 subagents/ 內的子檔)。
export function pickLatestSession(root = join(homedir(), '.claude', 'projects')): string | null {
  if (!existsSync(root)) {
    console.error(`[tail] 找不到 ${root}`)
    return null
  }
  const found: { file: string; mtime: number }[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) {
        if (name === 'subagents') continue // 子檔不算獨立 session
        walk(p)
      } else if (name.endsWith('.jsonl')) {
        found.push({ file: p, mtime: st.mtimeMs })
      }
    }
  }
  try {
    walk(root)
  } catch (err) {
    console.error('[tail] 掃描 session 失敗:', err)
  }
  if (!found.length) return null
  return found.reduce((a, b) => (b.mtime > a.mtime ? b : a)).file
}
