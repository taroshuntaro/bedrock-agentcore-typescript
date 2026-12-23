// =============================================================================
// エントリポイントが登録するハンドラの単体テスト。
// HTTP サーバーは起動せず、登録された process を直接呼び出す。
// =============================================================================
import { describe, it, expect, vi } from 'vitest'

// モックファクトリから参照する状態（vi.mock の巻き上げに合わせて vi.hoisted で定義する）。
const h = vi.hoisted(() => ({
  process: undefined as undefined | ((req: unknown) => Promise<unknown>), // 登録されたハンドラ
  commands: [] as string[],                                               // サンドボックスで実行されたコマンド
}))

// サーバーを起動せず、登録されたハンドラだけを取り出す。
vi.mock('bedrock-agentcore/runtime', () => ({
  BedrockAgentCoreApp: class {
    constructor(opts: any) { h.process = opts.invocationHandler.process }
    run() {}
  },
}))

// runAgent は本物を使い、AWS に触れる依存だけを差し替える。
vi.mock('./agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agent')>()),
  defaultDeps: () => {
    let used = false
    const client = { executeCommand: async ({ command }: { command: string }) => { h.commands.push(command); return '' } }
    return {
      ci: { getClient: () => { used = true; return client }, stopSession: async () => {}, wasUsed: () => used },
      // 「計算」を含む依頼のときだけサンドボックスを使う LLM の代役。
      generate: async (content: any[]) => {
        if (content[0].text.includes('計算')) used = true
        return 'ok'
      },
    }
  },
}))

await import('./main')

describe('invocationHandler', () => {
  it('前の依頼がサンドボックスを使っても、使わない依頼ではコマンドを実行しない', async () => {
    const req = (text: string) => ({ sessionId: 'x'.repeat(40), userId: 'U1', text })

    await h.process!(req('計算して'))
    expect(h.commands).toHaveLength(1)

    await h.process!(req('こんにちは'))
    expect(h.commands).toHaveLength(1)
  })
})
