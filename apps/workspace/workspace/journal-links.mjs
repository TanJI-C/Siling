// Obsidian-style references are parsed by the same inline rule in the reader and index.
export function journalWiki(md) {
  md.inline.ruler.before('link', 'journal_wiki', (state, silent) => {
    if (!state.env?.journal) return false
    const match = /^(!?)\[\[([^\]\n]+)\]\]/.exec(state.src.slice(state.pos))
    if (!match) return false
    const [target, alias] = match[2].split('|')
    if (!silent) {
      const token = state.push('journal_wiki', '', 0)
      token.content = alias || target
      token.meta = { target, image: !!match[1] }
    }
    state.pos += match[0].length
    return true
  })
}
