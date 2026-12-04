// Keep one serialized writer per open document, including while its React editor is unmounted.
const buffers = new Map()
export function journalBuffer(key, doc, call, storage = sessionStorage) {
  const name = key + '.buffer.' + doc.id
  if (!buffers.has(name)) buffers.set(name, new JournalBuffer(name, doc, call, storage))
  return buffers.get(name)
}

export class JournalBuffer {
  constructor(key, doc, call, storage) {
    this.key = key
    this.id = doc.id
    this.call = call
    this.storage = storage
    this.base = this.text = doc.body
    this.revision = doc.revision
    this.listeners = new Set()
    this.version = this.lastWrite = 0
    try {
      const draft = JSON.parse(storage.getItem(key))
      if (typeof draft?.text === 'string' && typeof draft.base === 'string') {
        this.text = draft.text
        this.base = draft.base
        this.revision = draft.revision
        this.proposalId = draft.proposalId
        if (draft.submitted === doc.body) {
          this.base = doc.body
          this.revision = doc.revision
        }
      }
    } catch {
      /* A disabled browser store still permits saving to disk. */
    }
    this.observe(doc, Infinity)
    if (this.dirty && !this.conflict) this.schedule()
  }
  subscribe = (fn) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  snapshot = () => this.version
  get dirty() {
    return this.text !== this.base
  }
  changed() {
    this.version++
    for (const fn of this.listeners) fn()
  }
  remember() {
    try {
      if (this.dirty || this.sending)
        this.storage.setItem(
          this.key,
          JSON.stringify({
            base: this.base,
            text: this.text,
            revision: this.revision,
            proposalId: this.proposalId,
            submitted: this.submitted,
          }),
        )
      else this.storage.removeItem(this.key)
      this.storageFailed = false
    } catch {
      this.storageFailed = true
    }
  }
  observe(doc, started) {
    if (this.composing || this.sending || started < this.lastWrite) return
    if (doc.revision === this.revision && !this.conflict) {
      if (this.error && this.dirty) this.schedule()
      return
    }
    if (!this.dirty || doc.body === this.text) {
      this.base = this.text = doc.body
      this.revision = doc.revision
      this.conflict = this.error = null
      this.remember()
    } else if (doc.revision !== this.revision) {
      if (this.conflict?.revision === doc.revision) return
      this.conflict = doc
      clearTimeout(this.timer)
    } else {
      this.conflict = null
      this.schedule()
    }
    this.changed()
  }
  edit(text, proposalId) {
    if (text === this.text) return
    this.text = text
    if (proposalId) this.proposalId = proposalId
    this.error = null
    this.remember()
    this.changed()
    this.schedule()
  }
  schedule() {
    clearTimeout(this.timer)
    // An open editor may temporarily contain whitespace before a new day's first entry.
    if (this.dirty && !this.conflict && (this.revision !== null || this.text.trim()))
      this.timer = setTimeout(() => this.flush(), 650)
  }
  flush = async () => {
    clearTimeout(this.timer)
    if (
      this.composing ||
      this.sending ||
      this.conflict ||
      !this.dirty ||
      (this.revision === null && !this.text.trim())
    )
      return
    const body = this.text,
      proposalId = this.proposalId
    this.sending = true
    this.submitted = body
    this.remember()
    this.error = null
    this.changed()
    try {
      const saved = await this.call('save', { id: this.id, body, revision: this.revision, proposalId })
      this.base = body
      this.revision = saved.revision
      if (proposalId) this.lastAcceptedProposal = proposalId
      if (this.proposalId === proposalId) this.proposalId = undefined
      this.lastWrite = performance.now()
    } catch (e) {
      this.error = e.message
      // A response may have been lost after the server completed the atomic write.
      try {
        const { doc } = await this.call('view', { id: this.id })
        if (doc.body === body) {
          this.base = body
          this.revision = doc.revision
          this.error = null
          if (proposalId) this.lastAcceptedProposal = proposalId
          if (this.proposalId === proposalId) this.proposalId = undefined
          this.lastWrite = performance.now()
        } else if (doc.revision !== this.revision) this.conflict = doc
      } catch {
        /* Keep the editable local buffer until the connection recovers. */
      }
    } finally {
      this.sending = false
      this.submitted = undefined
      this.remember()
      this.changed()
      if (!this.error && !this.conflict && this.dirty) this.schedule()
    }
  }
  resolve(useDisk) {
    if (!this.conflict) return
    this.base = this.conflict.body
    this.revision = this.conflict.revision
    if (useDisk) {
      this.text = this.base
      this.proposalId = undefined
    }
    this.conflict = this.error = null
    this.lastWrite = performance.now()
    this.remember()
    this.changed()
    if (!useDisk) this.flush()
  }
}
