import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { resolveCodeRoot, resolvePythonPath } from '../../siling-paths.mjs'

export function notesCli(root, args, storage, payload) {
  const command = [
    '-m',
    'backend.cli',
    ...(storage.database ? ['--db', storage.database] : []),
    'notes',
    ...(storage.notesDir ? ['--notes-dir', storage.notesDir] : []),
    ...args,
  ]
  const pythonPath = resolvePythonPath(root, resolveCodeRoot(import.meta.url))
  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      command,
      {
        cwd: root,
        env: { ...process.env, PYTHONPATH: pythonPath, SILING_HOME: root },
        timeout: 30000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, out) => {
        try {
          if (!out) throw new Error(error?.message || '笔记服务没有返回结果')
          const result = JSON.parse(out)
          if (error || !result.ok)
            throw Object.assign(new Error(result.error?.message || '笔记操作失败'), {
              code: result.error?.code,
            })
          resolve(result.data)
        } catch (e) {
          reject(e)
        }
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(payload === undefined ? undefined : typeof payload === 'string' ? payload : JSON.stringify(payload))
  })
}

export async function readNote(root, id, storage = {}) {
  const { items: [note] } = await notesCli(root, ['read', id], storage)
  return { title: note.title, body: note.body, revision: note.revision, noteId: note.note_id }
}

export async function saveNote(root, draft, storage = {}) {
  const fields = { title: draft.title, body: draft.body }
  const action = draft.base
    ? ['update', draft.base.noteId, '--revision', String(draft.base.revision)]
    : ['create']
  if (!draft.base)
    Object.assign(fields, {
      type: 'synthesis',
      state: 'draft',
      paper_ids: draft.paperIds,
      sources: draft.sources.map((path) => ({ kind: 'file', path: join(root, path), label: path })),
      origin: { channel: 'dsh-siling', capture: 'reviewed_draft' },
      authorship: 'user_reviewed',
    })
  const receipt = await notesCli(
    root,
    [...action, '--file', '-', '--request-id', draft.id, '--reason', 'Reviewed in DSH Library Workspace'],
    storage,
    fields,
  )
  if (!receipt.note?.note_id) throw new Error('Library 未返回保存凭据')
  return {
    noteId: receipt.note.note_id,
    revision: receipt.note.revision,
    viewError: receipt.view_error ?? null,
  }
}
