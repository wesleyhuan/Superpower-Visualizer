import { describe, it, expect } from 'vitest'
import { buildAnalysisPrompt, parseVerdict, runAnalysis, redactTrace, ANALYSIS_PROMPT_VERSION } from '../src/analyze'
import type { AnalysisTrace } from '../src/types'

const trace: AnalysisTrace = {
  title: '重構登入流程',
  kind: 'main',
  steps: [
    { index: 1, label: 'Grep: password', kind: 'TOOL', status: 'done', reason: '先找雜湊在哪' },
    { index: 2, label: 'Write: src/auth.ts', kind: 'TOOL', status: 'done', output: 'wrote 20 lines' },
  ],
}

describe('buildAnalysisPrompt', () => {
  it('逐步編號、帶入任務標題與想法/結果', () => {
    const p = buildAnalysisPrompt(trace)
    expect(p).toContain('重構登入流程')
    expect(p).toContain('步驟 1')
    expect(p).toContain('先找雜湊在哪')
    expect(p).toContain('步驟 2')
    expect(p).toContain('wrote 20 lines')
  })
  it('要求只回固定 schema 的 JSON、且用繁體中文', () => {
    const p = buildAnalysisPrompt(trace)
    expect(p).toContain('verdict')
    expect(p).toContain('findings')
    expect(p).toContain('繁體中文')
  })
  it('schema 含 category 分類與所有列舉鍵', () => {
    const p = buildAnalysisPrompt(trace)
    expect(p).toContain('category')
    for (const key of ['danger', 'redundant', 'missing', 'better', 'other']) {
      expect(p).toContain(key)
    }
  })
})

describe('送出前遮掉祕密', () => {
  const key = 'sk-ant-api03-' + 'q'.repeat(40)
  const leaky: AnalysisTrace = {
    title: `用 ${key} 測 API`,
    kind: 'main',
    steps: [
      { index: 1, label: 'Bash: cat .env', kind: 'TOOL', status: 'done', reason: '看看設定', output: `ANTHROPIC_API_KEY=${key}\nPORT=3001` },
      { index: 2, label: `Bash: curl -H "Authorization: Bearer ${key}"`, kind: 'TOOL', status: 'done' },
    ],
  }

  it('prompt 裡完全找不到原始 key,其他內容保留', () => {
    const p = buildAnalysisPrompt(leaky)
    expect(p).not.toContain(key)
    expect(p).toContain('[REDACTED:')
    expect(p).toContain('PORT=3001')
    expect(p).toContain('看看設定')
  })

  it('redactTrace 不改原物件,並回報遮了幾處', () => {
    const { trace: safe, count } = redactTrace(leaky)
    expect(count).toBe(3) // 標題、輸出、步驟名各一
    expect(leaky.steps[0].output).toContain(key) // 原物件不動
    expect(safe.steps[0].output).not.toContain(key)
    expect(safe.steps[1]).not.toHaveProperty('output') // 沒有的欄位不會被補成空字串
  })

  it('runAnalysis 送給 query 的 prompt 已遮好', async () => {
    let sent = ''
    const fake = async (prompt: string) => {
      sent = prompt
      return { text: '{"verdict":"ok","summary":"good","findings":[]}' }
    }
    await runAnalysis(leaky, fake)
    expect(sent).not.toContain(key)
  })
})

describe('parseVerdict', () => {
  it('正常 JSON → 對應結果', () => {
    const r = parseVerdict('{"verdict":"warn","summary":"還行","findings":[{"severity":"high","step":2,"issue":"覆寫風險","suggestion":"先讀檔"}]}')
    expect(r.verdict).toBe('warn')
    expect(r.summary).toBe('還行')
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]).toMatchObject({ severity: 'high', step: 2, issue: '覆寫風險', suggestion: '先讀檔' })
  })
  it('容忍 ```json fence 與前後雜訊', () => {
    const r = parseVerdict('這是我的判斷:\n```json\n{"verdict":"ok","summary":"沒問題","findings":[]}\n```\n以上')
    expect(r.verdict).toBe('ok')
    expect(r.findings).toEqual([])
  })
  it('非法 verdict/severity 夾限、step 非數字歸 0', () => {
    const r = parseVerdict('{"verdict":"great","summary":"x","findings":[{"severity":"critical","step":"abc","issue":"i","suggestion":"s"}]}')
    expect(r.verdict).toBe('warn')                 // 非列舉 → warn
    expect(r.findings[0].severity).toBe('low')     // 非列舉 → low
    expect(r.findings[0].step).toBe(0)             // 非數字 → 0
  })
  it('完全抽不出 JSON → warn fallback、findings 空', () => {
    const r = parseVerdict('抱歉我無法分析')
    expect(r.verdict).toBe('warn')
    expect(r.findings).toEqual([])
  })
  it('findings 缺欄位 → 補齊為空字串', () => {
    const r = parseVerdict('{"verdict":"bad","summary":"s","findings":[{"severity":"med","step":1}]}')
    expect(r.findings[0].issue).toBe('')
    expect(r.findings[0].suggestion).toBe('')
  })
  it('category 正常解析', () => {
    const r = parseVerdict('{"verdict":"bad","summary":"s","findings":[{"severity":"high","step":2,"issue":"i","suggestion":"s","category":"danger"}]}')
    expect(r.findings[0].category).toBe('danger')
  })
  it('category 非列舉或缺漏 → other', () => {
    const r = parseVerdict('{"verdict":"warn","summary":"s","findings":[{"severity":"low","step":1,"issue":"i","suggestion":"s","category":"nonsense"},{"severity":"low","step":1,"issue":"i","suggestion":"s"}]}')
    expect(r.findings[0].category).toBe('other')
    expect(r.findings[1].category).toBe('other')
  })
})

describe('runAnalysis', () => {
  it('注入回 JSON 的假 query → 得對應結果,並帶上 promptVersion', async () => {
    const fake = async () => ({ text: '{"verdict":"ok","summary":"good","findings":[]}' })
    const r = await runAnalysis(trace, fake)
    expect(r.verdict).toBe('ok')
    expect(r.summary).toBe('good')
    expect(r.promptVersion).toBe(ANALYSIS_PROMPT_VERSION)
  })
  it('query 回傳 model → 結果帶 reviewerModel(供其他模型裁判)', async () => {
    const fake = async () => ({ text: '{"verdict":"ok","summary":"g","findings":[]}', model: 'claude-opus-4-8' })
    const r = await runAnalysis(trace, fake)
    expect(r.reviewerModel).toBe('claude-opus-4-8')
  })
  it('query 沒給 model → 不含 reviewerModel', async () => {
    const fake = async () => ({ text: '{"verdict":"ok","summary":"g","findings":[]}' })
    const r = await runAnalysis(trace, fake)
    expect(r.reviewerModel).toBeUndefined()
  })
  it('query 丟例外 → warn fallback,不拋出,仍帶 promptVersion', async () => {
    const boom = async () => { throw new Error('SDK 掛了') }
    const r = await runAnalysis(trace, boom)
    expect(r.verdict).toBe('warn')
    expect(r.summary).toContain('SDK 掛了')
    expect(r.promptVersion).toBe(ANALYSIS_PROMPT_VERSION)
  })
})
