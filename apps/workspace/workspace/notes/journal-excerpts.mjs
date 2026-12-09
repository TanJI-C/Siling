// Shared by the editor and the prompt provider so every accepted quote fits intact.
export const excerptLimit = 4000
export function validateExcerpts(excerpts) {
  if (!Array.isArray(excerpts)) throw Error('日志引用格式无效')
  if (excerpts.length > 24) throw Error('已达到 24 段引用，请先在日志对话中移除部分引用')
  let total = 0
  for (const item of excerpts) {
    if (!item || typeof item.id !== 'string' || !item.id || item.id.length > 1024 ||
        typeof item.text !== 'string' || !item.text.trim()) throw Error('日志引用缺少来源或文字')
    if (item.text.length > excerptLimit) throw Error('每段引用最多 4000 字，请缩短选区')
    total += item.text.length
  }
  if (total > 16000) throw Error('引用总长最多 16000 字，请先在日志对话中移除部分引用')
}
