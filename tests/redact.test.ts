import { describe, it, expect } from 'vitest'
import { redactSecrets } from '../src/redact'

// 測試用的假祕密:長度/格式像真的,但都是隨手打的。
const fake = {
  anthropic: 'sk-ant-api03-' + 'a'.repeat(40),
  openai: 'sk-proj-' + 'B1'.repeat(15),
  github: 'ghp_' + 'Z9'.repeat(18),
  githubPat: 'github_pat_' + 'x1_'.repeat(10),
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  google: 'AIza' + 'S'.repeat(35),
  slack: 'xoxb-' + '1234567890-abcdefghij',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLWZha2U',
}

describe('redactSecrets:各家 token 格式', () => {
  for (const [name, secret] of Object.entries(fake)) {
    it(`遮掉 ${name}`, () => {
      const { text, count } = redactSecrets(`前文 ${secret} 後文`)
      expect(text).not.toContain(secret)
      expect(text).toContain('[REDACTED:')
      expect(text).toContain('前文')
      expect(text).toContain('後文')
      expect(count).toBe(1)
    })
  }

  it('Anthropic key 標成 anthropic-key,不會被 sk- 通用規則搶走', () => {
    expect(redactSecrets(fake.anthropic).text).toBe('[REDACTED:anthropic-key]')
  })

  it('PEM 私鑰整塊遮掉', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabcdef\n-----END RSA PRIVATE KEY-----'
    const { text } = redactSecrets(`cat id_rsa\n${pem}\ndone`)
    expect(text).not.toContain('MIIEowIBAAKCAQEA')
    expect(text).toContain('[REDACTED:private-key]')
    expect(text).toContain('done')
  })
})

describe('redactSecrets:鍵名 = 值', () => {
  it('.env 寫法只遮值、保留鍵名', () => {
    const { text, count } = redactSecrets('DB_PASSWORD=hunter2hunter\nAPI_KEY="abcd1234efgh"\nPORT=3001')
    expect(text).toContain('DB_PASSWORD=[REDACTED:secret]')
    expect(text).toContain('API_KEY="[REDACTED:secret]"')
    expect(text).toContain('PORT=3001') // 跟祕密無關的不動
    expect(count).toBe(2)
  })

  it('JSON 欄位', () => {
    const { text } = redactSecrets('{"client_secret": "s3cr3t-value", "name": "demo"}')
    expect(text).toContain('"client_secret": "[REDACTED:secret]"')
    expect(text).toContain('"name": "demo"')
  })

  it('URL 帳密只遮密碼', () => {
    const { text } = redactSecrets('postgres://admin:p4ssw0rd@db.local:5432/app')
    expect(text).toBe('postgres://admin:[REDACTED:password]@db.local:5432/app')
  })

  it('Authorization: Bearer', () => {
    const { text } = redactSecrets('curl -H "Authorization: Bearer abc.def.ghi123"')
    expect(text).toContain('Bearer [REDACTED:auth-header]')
    expect(text).not.toContain('abc.def.ghi123')
  })

  it('max_tokens / input_tokens 這類計數不當祕密', () => {
    const src = 'max_tokens: 4096, "input_tokens": 123, token_count=12'
    const { text, count } = redactSecrets(src)
    expect(text).toBe(src)
    expect(count).toBe(0)
  })

  it('空值或太短的值不遮', () => {
    const src = 'password=\ntoken: ""\nsecret=ab'
    expect(redactSecrets(src)).toEqual({ text: src, count: 0 })
  })

  it('一般文字、中文完全不動', () => {
    const src = '先 grep 一下 password 雜湊在哪,再改 src/auth.ts'
    expect(redactSecrets(src)).toEqual({ text: src, count: 0 })
  })

  it('已遮過的再跑一次不變(冪等)', () => {
    const once = redactSecrets(`API_KEY=${fake.openai}`).text
    expect(redactSecrets(once)).toEqual({ text: once, count: 0 })
  })
})
