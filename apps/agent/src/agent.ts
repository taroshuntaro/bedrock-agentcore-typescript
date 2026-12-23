// =============================================================================
// AgentCore Runtime 上で動作するエージェントのコアロジック。
// Vercel AI SDK の ToolLoopAgent に CodeInterpreterTools を組み合わせ、
// ファイルの入出力を伴う汎用タスクを処理する。
// runAgent が唯一の公開エントリポイント。defaultDeps は本番依存を生成する。
// =============================================================================
import { ToolLoopAgent, type FinishReason, type TextPart, type ImagePart, type FilePart } from 'ai'
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import { CodeInterpreterTools } from 'bedrock-agentcore/code-interpreter/vercel-ai'
import { tavily } from '@tavily/core'
import type { AgentFile, AgentRequest, AgentResponse } from '@app/contract'
import { uploadInputFiles, collectOutputArtifacts, createLoadAttachmentsTool } from './codeInterpreter'
import { createWebSearchTool, type SearchFn } from './webSearch'

// 使用するモデル ID。環境変数で上書き可能。
const MODEL_ID = process.env.AGENT_MODEL_ID ?? 'global.anthropic.claude-sonnet-5-6'

// LLM に渡すシステムインストラクションを組み立てる純関数。
// 現在日時(JST)を毎リクエスト埋め込み、時事質問では web_search による grounding を強制する。
// モデルの学習知識は古いため、現在日時のアンカーが無いと「今日のニュース」に過去の記憶で答えてしまう。
export function buildInstructions(now: Date): string {
  // 現在日時を日本時間で人間可読に整形する（例: 2026年6月17日水曜日 12:00）。
  const nowJst = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(now)
  return [
    `現在の日時は ${nowJst}（日本時間）です。あなたの学習データはこれより古く、最新の出来事・ニュース・時事・株価・製品・人物の近況などは正しく知りません。`,
    'あなたは汎用アシスタントです。',
    // web 検索による grounding を最優先で徹底させる（自前の古い記憶で時事を答えさせない）。
    '「今日」「最近」「最新」「現在」「ここ数日」など時間に依存する質問や、ニュース・時事・株価・為替・製品・人物の近況など最新性が必要な質問では、必ず web_search ツールで検索し、回答は検索結果のみに基づいて作成してください。検索していない時事情報を自分の記憶から答えないでください（古い情報になります）。検索結果と自分の記憶が食い違うときは、必ず検索結果を優先してください。',
    '時事・最新情報を答えるときは、可能な範囲で情報の日付や出典（URL）に触れてください。',
    '画像や PDF は添付されていれば直接見えています。内容を問われたらそのまま読み取って答えてください。',
    'ファイルをコードで加工・解析する必要があるときだけ、まず loadAttachments ツールで input/ に取り込んでから Code Interpreter を使ってください。不要なら使わないでください。',
    '入力ファイルは loadAttachments 実行後に input/ に配置されます。生成物は必ず output/<name> にそのまま保存してください（画像・PDF などバイナリも変換せずそのまま保存。base64 化やコピーの複製は不要です）。',
    // サンドボックスの日本語フォントは半角の英数字・記号を持たないため、文字ごとに補完できる指定に固定する。
    `グラフは matplotlib で描き、描画前（スタイル設定の後）に plt.rcParams['font.family'] = ['DejaVu Sans', 'Droid Sans Japanese', 'Droid Sans Fallback'] をこの順で設定してください。日本語フォントには半角の数字・英字・記号が無く、単独で指定すると文字が欠けます。fontproperties などで日本語フォントを個別に指定しないでください。ラベルは英語に置き換えず、日本語のまま表示してください。`,
    '生成したファイルの内容や base64 文字列を最終応答に貼り付けないでください。応答ではファイルを作成した旨を簡潔に伝えてください。',
  ].join('\n')
}

// vision に渡せる画像 MIME（Claude on Bedrock 対応形式）。
const VISION_IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/

// ファイル分類のオプション。閾値と PDF の vision 可否を外から渡せるようにし、純関数を保つ。
export interface PartitionOptions {
  pdfVisionEnabled: boolean // PDF を vision に渡すか（プロバイダ未対応時は false に倒す）
  maxImageBytes: number     // vision に渡す画像の最大バイト数
  maxPdfBytes: number       // vision に渡す PDF の最大バイト数
}

// 既定の分類オプション。PDF の vision 可否のみ環境変数 PDF_VISION_ENABLED で倒せる。
export const DEFAULT_PARTITION_OPTIONS: PartitionOptions = {
  pdfVisionEnabled: process.env.PDF_VISION_ENABLED !== 'false',
  maxImageBytes: 5 * 1024 * 1024,
  maxPdfBytes: Math.floor(4.5 * 1024 * 1024),
}

// base64 文字列のバイト数を概算する（4文字=3バイト。末尾パディングは無視）。
function base64Bytes(data: string): number {
  return Math.floor((data.length * 3) / 4)
}

// 入力ファイルを vision に渡すもの（visionFiles）と一覧表示だけのもの（listingOnly）に分ける。
export function partitionFiles(
  files: AgentFile[],
  opts: PartitionOptions = DEFAULT_PARTITION_OPTIONS,
): { visionFiles: AgentFile[]; listingOnly: AgentFile[] } {
  const visionFiles: AgentFile[] = []
  const listingOnly: AgentFile[] = []
  for (const f of files) {
    const bytes = base64Bytes(f.data)
    // 対応画像でサイズ内 → vision。PDF は有効かつサイズ内 → vision。それ以外 → 一覧のみ。
    if (VISION_IMAGE_MIME.test(f.mimeType) && bytes <= opts.maxImageBytes) {
      visionFiles.push(f)
    } else if (f.mimeType === 'application/pdf' && opts.pdfVisionEnabled && bytes <= opts.maxPdfBytes) {
      visionFiles.push(f)
    } else {
      listingOnly.push(f)
    }
  }
  return { visionFiles, listingOnly }
}

// ユーザーメッセージの content パート（テキスト / 画像 / ファイル）。
export type UserContentPart = TextPart | ImagePart | FilePart

// テキストと添付ファイルからユーザーメッセージの content パート配列を組み立てる。
// 画像/PDF は vision パートとして渡し、全ファイル名は一覧テキストとして添える。
export function buildMessages(
  text: string,
  files: AgentFile[] = [],
  opts: PartitionOptions = DEFAULT_PARTITION_OPTIONS,
): UserContentPart[] {
  if (files.length === 0) return [{ type: 'text', text }]

  const { visionFiles } = partitionFiles(files, opts)
  const parts: UserContentPart[] = [{ type: 'text', text }]

  // vision に渡せる画像/PDF をパート化する（PDF は file、画像は image）。
  for (const f of visionFiles) {
    if (f.mimeType === 'application/pdf') {
      parts.push({ type: 'file', data: Buffer.from(f.data, 'base64'), mediaType: 'application/pdf' })
    } else {
      parts.push({ type: 'image', image: Buffer.from(f.data, 'base64'), mediaType: f.mimeType })
    }
  }

  // 全ファイルを一覧テキストで提示する。コード処理には loadAttachments での取り込みが必要。
  const listing = files.map((f) => `- input/${f.name} (${f.mimeType})`).join('\n')
  parts.push({
    type: 'text',
    text: `添付ファイル（コードで処理する場合は loadAttachments で input/ に取り込む）:\n${listing}`,
  })
  return parts
}

// モデルの最終出力を利用者に返すテキストに変換する。
// 安全上の理由で停止した応答は空か途中で切れているため、断られたことが分かる文に置き換える。
export function toResponseText(text: string, finishReason: FinishReason): string {
  return finishReason === 'content-filter'
    ? 'モデルの安全機能により、この依頼には回答できませんでした。表現や内容を変えてお試しください。'
    : text
}

// Code Interpreter クライアントと LLM 呼び出しの最小インターフェース。テスト時にモック注入する。
export interface AgentDeps {
  ci: {
    getClient: () => Parameters<typeof uploadInputFiles>[0] // Code Interpreter クライアントを返す
    stopSession: () => Promise<void>                        // セッションを終了してリソースを解放する
    wasUsed: () => boolean                                  // サンドボックスが使われたか（lazy 判定）
  }
  // content（vision パート含む）と files（loadAttachments 束縛用）を受けて応答テキストを返す。
  generate: (content: UserContentPart[], files: AgentFile[]) => Promise<string>
}

// 各ツールの execute をラップし、呼ばれたら used フラグを立てる（サンドボックス使用の追跡）。
function withUsageTracking<T extends Record<string, any>>(tools: T, mark: () => void): T {
  const out: Record<string, any> = {}
  for (const [name, t] of Object.entries(tools)) {
    out[name] = t?.execute
      ? { ...t, execute: async (...args: any[]) => { mark(); return t.execute(...args) } }
      : t
  }
  return out as T
}

// 本番用の依存を生成する（テスト対象外）。
export function defaultDeps(): AgentDeps {
  const region = process.env.AWS_REGION ?? 'ap-northeast-1'
  const ci = new CodeInterpreterTools({ region })
  // Vercel AI SDK の Bedrock プロバイダは独自の認証解決のため、AWS SDK 標準の
  // 認証チェーン（SSO・コンテナ実行ロール等）を credentialProvider として明示的に渡す。
  const bedrock = createAmazonBedrock({ region, credentialProvider: fromNodeProviderChain() })

  // Tavily 検索の実体を注入して Web 検索ツールを生成する。
  const tvly = tavily({ apiKey: process.env.TAVILY_API_KEY })
  const search: SearchFn = async (query) => {
    const r = await tvly.search(query, { includeAnswer: true, maxResults: 5 })
    return { answer: r.answer, results: r.results.map((x) => ({ title: x.title, url: x.url, content: x.content })) }
  }
  const webSearchTool = createWebSearchTool(search)

  // サンドボックスが使われたかを追跡する。getClient（loadAttachments 経由）と CI ツール実行で true になる。
  let used = false
  const getClient = () => { used = true; return ci.getClient() }
  const trackedCiTools = withUsageTracking(ci.tools, () => { used = true })

  return {
    ci: {
      getClient,
      stopSession: () => ci.stopSession(),
      wasUsed: () => used,
    },
    // リクエストごとに loadAttachments を files で束縛して ToolLoopAgent を組む。
    generate: async (content, files) => {
      const agent = new ToolLoopAgent({
        model: bedrock(MODEL_ID),
        // 現在日時(JST)を毎回埋め込み、時事質問で古い記憶に頼らせない。
        instructions: buildInstructions(new Date()),
        tools: {
          ...trackedCiTools,
          web_search: webSearchTool,
          loadAttachments: createLoadAttachmentsTool({ getClient }, files),
        },
      })
      const result = await agent.generate({ messages: [{ role: 'user', content }] })
      return toResponseText(result.text, result.finishReason)
    },
  }
}

// リクエストを受けてエージェントを実行し、テキスト応答と出力アーティファクトを返す。
export async function runAgent(req: AgentRequest, deps: AgentDeps): Promise<AgentResponse> {
  try {
    // 画像/PDF を vision パート化した content を組み立てて LLM を実行する（アップロードは lazy）。
    const content = buildMessages(req.text, req.files)
    const text = await deps.generate(content, req.files ?? [])
    // サンドボックスが使われた場合のみ output/ を回収する（純 vision クエリではセッション不要）。
    const artifacts = deps.ci.wasUsed() ? await collectOutputArtifacts(deps.ci.getClient()) : []
    return artifacts.length > 0 ? { text, artifacts } : { text }
  } finally {
    // セッションが開始済み（used）のときだけ停止してリソースを解放する。
    if (deps.ci.wasUsed()) await deps.ci.stopSession()
  }
}
