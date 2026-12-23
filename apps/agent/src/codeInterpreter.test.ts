// =============================================================================
// uploadInputFiles・collectOutputArtifacts およびエラー文字列ハンドリングの単体テスト。
// CodeInterpreter クライアントはモックオブジェクトで代替する。
// =============================================================================
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { uploadInputFiles, collectOutputArtifacts, createLoadAttachmentsTool } from './codeInterpreter'

function makeClient() {
  return {
    writeFiles: vi.fn().mockResolvedValue('ok'),
    executeCommand: vi.fn(),
  }
}

describe('uploadInputFiles', () => {
  let root: string // サンドボックスの作業ディレクトリに見立てた一時ディレクトリ

  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'sandbox-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  // ファイル書き込みとコマンドを一時ディレクトリで実際に実行するクライアントを作る。
  function makeLocalClient() {
    return {
      writeFiles: async ({ files }: { files: { path: string; content: string }[] }) => {
        mkdirSync(path.join(root, 'input'), { recursive: true })
        for (const f of files) writeFileSync(path.join(root, f.path), f.content)
        return 'ok'
      },
      executeCommand: async ({ command }: { command: string }) =>
        execFileSync('sh', ['-c', command], { cwd: root, encoding: 'utf-8' }),
    }
  }

  it('テキストもバイナリも元の名前と内容で input/ に配置する', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    await uploadInputFiles(makeLocalClient() as any, [
      { name: 'a.csv', mimeType: 'text/csv', data: Buffer.from('1,2').toString('base64') },
      { name: 'img.png', mimeType: 'image/png', data: png.toString('base64') },
    ])
    expect(readdirSync(path.join(root, 'input')).sort()).toEqual(['a.csv', 'img.png'])
    expect(readFileSync(path.join(root, 'input/a.csv'), 'utf-8')).toBe('1,2')
    expect(readFileSync(path.join(root, 'input/img.png'))).toEqual(png)
  })

  it('空白・引用符・シェル記号を含むファイル名でもそのまま配置する', async () => {
    const name = "売上 '26 $(touch pwned).xlsx"
    await uploadInputFiles(makeLocalClient() as any, [
      { name, mimeType: 'application/octet-stream', data: 'AAEC' },
    ])
    expect(readdirSync(path.join(root, 'input'))).toEqual([name])
    expect(readdirSync(root)).toEqual(['input'])
  })

  it('does nothing when there are no files', async () => {
    const client = makeClient()
    await uploadInputFiles(client as any, [])
    expect(client.writeFiles).not.toHaveBeenCalled()
  })
})

describe('collectOutputArtifacts', () => {
  it('base64-encodes each output file via executeCommand', async () => {
    const client = makeClient()
    client.executeCommand
      .mockResolvedValueOnce('report.csv\nchart.png\n') // ls
      .mockResolvedValueOnce(Buffer.from('col1,col2').toString('base64') + '\n') // base64 report.csv
      .mockResolvedValueOnce(Buffer.from('PNG').toString('base64') + '\n') // base64 chart.png
    const artifacts = await collectOutputArtifacts(client as any)
    expect(artifacts).toEqual([
      { name: 'report.csv', mimeType: 'text/csv', data: Buffer.from('col1,col2').toString('base64') },
      { name: 'chart.png', mimeType: 'image/png', data: Buffer.from('PNG').toString('base64') },
    ])
    // 各ファイルはサンドボックス内で base64 エンコードして安全に読み出す。
    expect(client.executeCommand).toHaveBeenNthCalledWith(2, { command: 'base64 -w0 "output/report.csv"' })
    expect(client.executeCommand).toHaveBeenNthCalledWith(3, { command: 'base64 -w0 "output/chart.png"' })
  })

  it('maps known extensions including pdf', async () => {
    const client = makeClient()
    client.executeCommand
      .mockResolvedValueOnce('doc.pdf\n')
      .mockResolvedValueOnce('QQ==')
    const artifacts = await collectOutputArtifacts(client as any)
    expect(artifacts).toEqual([{ name: 'doc.pdf', mimeType: 'application/pdf', data: 'QQ==' }])
  })

  it('returns empty when output/ is empty', async () => {
    const client = makeClient()
    client.executeCommand.mockResolvedValue('')
    expect(await collectOutputArtifacts(client as any)).toEqual([])
  })
})

describe('error-string handling', () => {
  it('uploadInputFiles throws when writeFiles returns an Error string', async () => {
    const client = makeClient()
    client.writeFiles.mockResolvedValue('Error: Write failed')
    await expect(
      uploadInputFiles(client as any, [{ name: 'a.csv', mimeType: 'text/csv', data: Buffer.from('1,2').toString('base64') }]),
    ).rejects.toThrow(/writeFiles failed/)
  })

  it('バイナリのデコードに失敗したら例外を投げる', async () => {
    const client = makeClient()
    client.executeCommand.mockResolvedValue('base64: invalid input')
    await expect(
      uploadInputFiles(client as any, [{ name: 'a.png', mimeType: 'image/png', data: '???' }]),
    ).rejects.toThrow(/decode failed/)
  })

  it('collectOutputArtifacts returns empty when listing errors', async () => {
    const client = makeClient()
    client.executeCommand.mockResolvedValue('Error: Command execution failed')
    expect(await collectOutputArtifacts(client as any)).toEqual([])
  })

  it('collectOutputArtifacts skips files whose encoding errors', async () => {
    const client = makeClient()
    client.executeCommand
      .mockResolvedValueOnce('good.csv\nbad.csv\n') // ls
      .mockResolvedValueOnce(Buffer.from('a,b').toString('base64')) // base64 good.csv
      .mockResolvedValueOnce('Error: Read failed') // base64 bad.csv
    const artifacts = await collectOutputArtifacts(client as any)
    expect(artifacts).toEqual([
      { name: 'good.csv', mimeType: 'text/csv', data: Buffer.from('a,b').toString('base64') },
    ])
  })
})

describe('createLoadAttachmentsTool', () => {
  it('getClient のクライアントに全ファイルを書き込む', async () => {
    const client = makeClient()
    client.executeCommand.mockResolvedValue('DECODED\n')
    const files = [
      { name: 'a.csv', mimeType: 'text/csv', data: Buffer.from('1,2').toString('base64') },
      { name: 'img.png', mimeType: 'image/png', data: 'AAEC' },
    ]
    const t = createLoadAttachmentsTool({ getClient: () => client as any }, files)
    const out = await (t as any).execute({}, {} as any)
    expect(client.writeFiles).toHaveBeenCalledTimes(1)
    expect(out).toContain('2 件')
  })

  it('添付が無ければその旨を返し書き込まない', async () => {
    const client = makeClient()
    const t = createLoadAttachmentsTool({ getClient: () => client as any }, [])
    const out = await (t as any).execute({}, {} as any)
    expect(client.writeFiles).not.toHaveBeenCalled()
    expect(out).toContain('添付ファイルはありません')
  })
})
