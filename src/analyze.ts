import type { AnalysisTrace, AnalysisResult, Verdict, Severity, Finding, FindingCategory } from './types'
import { redactSecrets } from './redact'

// 審查 prompt 的開頭句。也用來把「/analyze 自己產生的」session 從觀察清單過濾掉
// (見 sessions.ts):prompt 與過濾共用同一字串,避免日後改字走鐘。
export const ANALYSIS_PROMPT_OPENING = '你是一位資深工程師,正在審查「另一個 AI agent」完成任務的過程是否合理。'

// 審核 prompt 的版本。改動 buildAnalysisPrompt 的內容/schema 時 bump,匯出的評估記錄可據此重現。
// v2:findings 新增 category 分類欄位。
export const ANALYSIS_PROMPT_VERSION = 'v2'

// 軌跡的每段文字(標題、步驟名、想法、結果)先遮掉疑似祕密,再送出去。
// 回傳遮好的新 trace(不改原物件)與總共遮了幾處。
export function redactTrace(trace: AnalysisTrace): { trace: AnalysisTrace; count: number } {
  let count = 0
  const r = (s: string) => {
    const out = redactSecrets(s)
    count += out.count
    return out.text
  }
  const steps = trace.steps.map((s) => ({
    ...s,
    label: r(s.label),
    ...(s.reason !== undefined ? { reason: r(s.reason) } : {}),
    ...(s.output !== undefined ? { output: r(s.output) } : {}),
  }))
  return { trace: { ...trace, title: r(trace.title), steps }, count }
}

// 把一個 agent 的 ReAct 軌跡組成給「審查用 Claude」的 prompt。
// 要求:只回 JSON、schema 固定、語言繁中。
// 一律先 redactTrace:不論呼叫端是誰,送出去的 prompt 都不會帶著看得出來的 key。
export function buildAnalysisPrompt(input: AnalysisTrace): string {
  const { trace } = redactTrace(input)
  const lines = trace.steps.map((s) => {
    const parts = [`步驟 ${s.index} [${s.kind}] ${s.label}(${s.status})`]
    if (s.reason) parts.push(`  想法:${s.reason}`)
    if (s.output) parts.push(`  結果:${s.output}`)
    return parts.join('\n')
  })
  return [
    ANALYSIS_PROMPT_OPENING,
    `這個 agent 的任務:${trace.title}`,
    '',
    '以下是它的 ReAct 軌跡(想法 → 動作 → 結果),已編號:',
    lines.join('\n'),
    '',
    '請評估整體推論是否妥當:方向對不對、有無多餘/危險/遺漏的步驟、有無更好做法。',
    '只輸出一個 JSON 物件(不要有其他文字,不要 markdown code fence),schema:',
    '{',
    '  "verdict": "ok" | "warn" | "bad",   // 妥當 / 有疑慮 / 有問題',
    '  "summary": "繁體中文總評,2-4 句",',
    '  "findings": [',
    '    { "severity": "high" | "med" | "low", "step": <步驟編號,整體性問題填 0>,',
    '      "category": "danger" | "redundant" | "missing" | "better" | "other",',
    '        // danger=危險操作 / redundant=多餘步驟 / missing=遺漏 / better=更好做法 / other=其他',
    '      "issue": "問題是什麼", "suggestion": "建議怎麼改" }',
    '  ]   // 沒問題就給空陣列',
    '}',
    '所有文字用繁體中文。',
  ].join('\n')
}

const VERDICTS: Verdict[] = ['ok', 'warn', 'bad']
const SEVERITIES: Severity[] = ['high', 'med', 'low']
const CATEGORIES: FindingCategory[] = ['danger', 'redundant', 'missing', 'better', 'other']

// 解析/查詢失敗時的統一 warn 結果(不拋例外,讓 UI 優雅顯示)。
const warnResult = (summary: string): AnalysisResult => ({ verdict: 'warn', summary, findings: [] })

// 從模型回覆抽出 JSON 並驗證/夾限成 AnalysisResult。
// 解析不出來不丟例外,回一個 warn 的說明結果,讓 UI 能優雅顯示。
export function parseVerdict(text: string): AnalysisResult {
  const json = extractJson(text)
  if (!json) {
    console.error('[analyze] 無法從回覆抽出 JSON,原始文字前 500:', text.slice(0, 500))
    return warnResult('分析回覆無法解析為 JSON,請重新分析。')
  }
  let raw: any
  try {
    raw = JSON.parse(json)
  } catch (err) {
    console.error('[analyze] JSON.parse 失敗:', err, '片段:', json.slice(0, 500))
    return warnResult('分析回覆 JSON 格式錯誤,請重新分析。')
  }
  const verdict: Verdict = VERDICTS.includes(raw?.verdict) ? raw.verdict : 'warn'
  const summary = typeof raw?.summary === 'string' && raw.summary.trim() ? raw.summary : '(模型未提供總評)'
  const findings: Finding[] = Array.isArray(raw?.findings) ? raw.findings.map(normalizeFinding) : []
  return { verdict, summary, findings }
}

function normalizeFinding(f: any): Finding {
  return {
    severity: SEVERITIES.includes(f?.severity) ? f.severity : 'low',
    category: CATEGORIES.includes(f?.category) ? f.category : 'other',
    step: Number.isFinite(f?.step) ? Number(f.step) : 0,
    issue: typeof f?.issue === 'string' ? f.issue : '',
    suggestion: typeof f?.suggestion === 'string' ? f.suggestion : '',
  }
}

// 抽第一個 { 到最後一個 } 之間的字串(容忍 ```json fence 與前後雜訊)。
function extractJson(text: string): string | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end < start) return null
  return text.slice(start, end + 1)
}

// 審查 query 回傳純文字,並(若拿得到)附上實際使用的模型 id。
export type AnalyzeQuery = (prompt: string) => Promise<{ text: string; model?: string }>

// 組 prompt → 呼叫審查 query → 解析;任何失敗都回 warn fallback(不拋出)。
// 結果一律帶 promptVersion,拿得到模型時附 reviewerModel,供匯出評估記錄。
export async function runAnalysis(trace: AnalysisTrace, queryImpl: AnalyzeQuery): Promise<AnalysisResult> {
  const { count } = redactTrace(trace)
  if (count) console.log('[analyze] 送出前遮掉疑似祕密', count, '處')
  const prompt = buildAnalysisPrompt(trace)
  const meta = { promptVersion: ANALYSIS_PROMPT_VERSION }
  try {
    const { text, model } = await queryImpl(prompt)
    console.log('[analyze] 收到審查回覆,長度', text.length, '模型', model ?? '(未知)')
    return { ...parseVerdict(text), ...meta, ...(model ? { reviewerModel: model } : {}) }
  } catch (err) {
    console.error('[analyze] 審查 query 失敗:', err)
    const msg = err instanceof Error ? err.message : String(err)
    return { ...warnResult(`分析失敗:${msg}`), ...meta }
  }
}
