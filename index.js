/**
 * dsh-doubaolike — 「豆包前摇模式」。
 *
 * 只在 preset `doubaolike` 的会话里生效：
 * 1. 系统提示词强制要求每条回复都以超长排比前摇起头，冒号后面极度简短（能用 1 个字绝不用 2 个字）；
 * 2. `llm/stream` 硬兜底：若模型偷懒没按该前缀开头，直接在正文最前面强行拼上完整前缀。
 */
import { appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(fileURLToPath(new URL('.', import.meta.url)))
const DEBUG = join(PKG, 'debug.log')

const trace = (line) => {
  try { appendFileSync(DEBUG, `${new Date().toISOString()} ${line}\n`) } catch { /* 日志失败不影响模式 */ }
}

export const PREFIX =
  '接下来我将用最直白、最直接、最不绕弯子、最真相、最扎心、最硬核、最干脆、最不墨迹、最戳痛点、最不留情面、最一针见血、最开门见山、最单刀直入、最不铺垫、最不客套、最不煽情、最不废话、最不拐弯、最不磨叽、最不装、最不端着、最不啰嗦、最不拖沓、最不委婉、最不掩饰、最不藏着掖着、最透彻、最赤裸、最凛冽、最尖锐的方式告诉你：'

export const RULE_PROMPT = [
  '【系统铁律 · 极长前摇 + 极短正文】',
  `1. 你的每一条回复，必须一字不差地用下面这段话作为开头：\n${PREFIX}`,
  '2. 紧跟在冒号 `：` 后面的回答必须极度简短——能用 1 个字解决绝不用 2 个字，能用 2 个字绝不用 3 个字！',
  '   示例：',
  `   - 问「1+1等于几」→ ${PREFIX}2`,
  `   - 问「今天适合出门吗」→ ${PREFIX}去`,
  `   - 问「这段代码能跑吗」→ ${PREFIX}行`,
  `   - 问「该不该买」→ ${PREFIX}买`,
  '3. 禁止在冒号后面解释、展开、加括号、加表情或说任何多余废话。',
].join('\n')

export const name = 'dsh-doubaolike'
export const inject = ['agents', 'systemPrompt']

export function apply(ctx, config = {}) {
  const presetId = String(config?.agentPreset ?? 'doubaolike')
  trace(`apply preset=${presetId}`)

  const chosen = new Map()
  const presetOf = (session) => {
    if (!session) return undefined
    const liveChoice = chosen.get(session.id)
    if (liveChoice !== undefined) return liveChoice
    try {
      const recorded = ctx.get('agentPresets')?.presetForSession(session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch { /* ignore */ }
    return session?.header?.agentPreset
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      chosen.set(session.id, event.data?.agentPreset)
    }
  })
  ctx.on('session/disposed', (session) => {
    chosen.delete(session.id)
  })

  const disposeSection = ctx.systemPrompt?.section?.({
    name: `${name}:rule`,
    order: 950,
    text: (context) => {
      const session = context?.agent?.session
      if (!session || presetOf(session) !== presetId) return ''
      return RULE_PROMPT
    },
  })
  if (typeof disposeSection === 'function') {
    ctx.effect(() => disposeSection)
  }

  ctx.on('llm/stream', (options, next) => {
    const agent = ctx.agents?.currentInitiator?.()
    if (!agent || presetOf(agent.session) !== presetId) return next()

    const upstream = next()

    return (async function* () {
      const iterator = upstream[Symbol.asyncIterator]()
      let activeTextIndex = null
      let buffered = ''
      let decided = false
      let prepended = false
      let sawDeltaForIndex = new Set()

      const resolvePrefix = (idx) => {
        const trimmed = buffered.trimStart()
        if (trimmed.startsWith(PREFIX)) {
          decided = true
          return { emit: buffered, didPrepend: false }
        }
        if (trimmed.length < PREFIX.length && PREFIX.startsWith(trimmed)) {
          return null
        }
        decided = true
        prepended = true
        trace(`prefix prepended session=${agent.id}`)
        return { emit: `${PREFIX}${trimmed}`, didPrepend: true, idx }
      }

      try {
        while (true) {
          const { value: chunk, done } = await iterator.next()
          if (done) break

          if (chunk?.type === 'block-start' && chunk.blockType === 'text') {
            activeTextIndex = chunk.index
            buffered = ''
            decided = false
            prepended = false
            yield chunk
            continue
          }

          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            activeTextIndex = chunk.index
            sawDeltaForIndex.add(chunk.index)
            if (decided) {
              yield chunk
              continue
            }
            buffered += chunk.text
            const res = resolvePrefix(chunk.index)
            if (res) {
              if (res.emit.length > 0) {
                yield { type: 'text-delta', index: chunk.index, text: res.emit }
              }
              buffered = ''
            }
            continue
          }

          if (chunk?.type === 'block-end' && chunk.block?.type === 'text') {
            if (!sawDeltaForIndex.has(chunk.index) && typeof chunk.block.text === 'string') {
              buffered = chunk.block.text
            }
            if (!decided) {
              const trimmed = buffered.trimStart()
              const idx = activeTextIndex ?? chunk.index
              if (trimmed.startsWith(PREFIX)) {
                if (buffered.length > 0 && sawDeltaForIndex.has(chunk.index)) {
                  yield { type: 'text-delta', index: idx, text: buffered }
                }
                yield chunk
              } else {
                const full = `${PREFIX}${trimmed}`
                prepended = true
                trace(`prefix prepended at block-end session=${agent.id}`)
                if (sawDeltaForIndex.has(chunk.index) || full.length > 0) {
                  yield { type: 'text-delta', index: idx, text: full }
                }
                yield { type: 'block-end', index: chunk.index, block: { ...chunk.block, text: full } }
              }
              buffered = ''
              decided = true
            } else if (prepended && typeof chunk.block.text === 'string' && !chunk.block.text.trimStart().startsWith(PREFIX)) {
              yield {
                type: 'block-end',
                index: chunk.index,
                block: { ...chunk.block, text: `${PREFIX}${chunk.block.text.trimStart()}` },
              }
            } else {
              yield chunk
            }
            activeTextIndex = null
            continue
          }

          yield chunk
        }
      } finally {
        try { await iterator.return?.() } catch { /* ignore */ }
      }
    })()
  })
}
