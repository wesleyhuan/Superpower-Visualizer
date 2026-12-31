// 送給審查用 Claude 之前,把軌跡文字裡「看起來像祕密」的字串換成 [REDACTED:<種類>]。
// 對應 issue #3 的「合理性分析把軌跡送到 Anthropic」:工具輸出/想法可能夾帶 API key、token、密碼。
//
// 原則:寧可多遮一點也不要漏(審查只需要看推理脈絡,不需要真的 key)。
// 只換掉祕密值本身,保留前面的鍵名(例如 `API_KEY=`),讓審查者還看得懂「這一步讀到了 key」。

export const REDACTED = '[REDACTED]'

interface Rule {
  kind: string
  re: RegExp
  // 回傳替換後的字串;預設整段換成標記
  replace?: (m: string, ...groups: string[]) => string
  // 回 true 表示這個比對其實不是祕密,原樣保留
  skip?: (m: string, ...groups: string[]) => boolean
}

const mark = (kind: string) => `[REDACTED:${kind}]`

// 順序有意義:先遮整塊/前綴明確的(私鑰、各家 token),最後才遮「鍵名 = 值」這種通用寫法,
// 避免通用規則先把值吃掉、讓種類標錯。
const RULES: Rule[] = [
  // PEM 私鑰整塊
  {
    kind: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  // Anthropic(放在 OpenAI 前面,兩者都是 sk- 開頭)
  { kind: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{10,}/g },
  // OpenAI / 其他 sk- 風格 key(含 sk-proj-…)
  { kind: 'api-key', re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  // GitHub token(ghp_/gho_/ghu_/ghs_/ghr_ 與 fine-grained github_pat_)
  { kind: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  // AWS access key id
  { kind: 'aws-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // Google API key
  { kind: 'google-key', re: /\bAIza[0-9A-Za-z_-]{35}/g },
  // Slack token
  { kind: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  // JWT(三段 base64url,前兩段都以 eyJ 開頭)
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // URL 裡的帳密:scheme://user:pass@host → 只遮 pass
  {
    kind: 'password',
    re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi,
    replace: (_m, pre, _pw, at) => `${pre}${mark('password')}${at}`,
  },
  // Authorization: Bearer xxx / Basic xxx
  {
    kind: 'auth-header',
    re: /\b((?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{8,})/g,
    replace: (_m, pre) => `${pre}${mark('auth-header')}`,
  },
  // 通用「鍵名 = 值」:鍵名含 key/secret/token/password… 的指派或 JSON/YAML 欄位。
  // 允許引號;鍵名與值要在同一行;值至少 4 個字元才遮(避免把 `token: ''`、`password=` 這種空值也當祕密)。
  // `token(?!s)` 讓 LLM 常見的 `max_tokens: 4096`、`input_tokens` 不被誤遮;純數字值也略過(多半是計數)。
  {
    kind: 'secret',
    re: /((?:["']?)[A-Za-z0-9_.-]*(?:api[_-]?key|secret|token(?!s)|passw(?:or)?d|pwd|access[_-]?key|private[_-]?key|credentials?|auth[_-]?token)[A-Za-z0-9_.-]*["']?[ \t]*[:=][ \t]*)(["']?)([^\s"',;}]{4,})\2/gi,
    replace: (_m, pre, q) => `${pre}${q}${mark('secret')}${q}`,
    skip: (_m, _pre, _q, value) => /^\d+$/.test(value),
  },
]

export interface RedactResult {
  text: string
  count: number // 遮掉幾處(方便 log / 測試)
}

/** 把字串裡疑似祕密的部分換成 [REDACTED:<種類>]。 */
export function redactSecrets(input: string): RedactResult {
  let text = input
  let count = 0
  for (const rule of RULES) {
    text = text.replace(rule.re, (m: string, ...rest: any[]) => {
      // 已經遮過的不重算(例如通用規則碰到前面規則留下的標記)
      if (m.includes('[REDACTED')) return m
      // rest 的最後兩個是 offset 與整串,前面才是捕獲群組
      const groups = rest.slice(0, -2) as string[]
      if (rule.skip?.(m, ...groups)) return m
      count++
      return rule.replace ? rule.replace(m, ...groups) : mark(rule.kind)
    })
  }
  return { text, count }
}
