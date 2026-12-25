import React from 'react'
import { reportClientError } from './client-log.mjs'

function resetKeysChanged(prev, next) {
  if (prev === next) return false
  if (!Array.isArray(prev) || !Array.isArray(next)) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

function safeErrorMessage(error) {
  try {
    if (error instanceof Error) return error.message || error.name || 'Unknown render error'
    if (error === null || error === undefined) return 'Unknown render error'
    if (typeof error === 'string') return error || 'Unknown render error'
    if (typeof error === 'object' && typeof error.message === 'string' && error.message) return error.message
    return String(error)
  } catch {
    return 'Unknown render error'
  }
}

function safeErrorStack(error) {
  try {
    return error instanceof Error && typeof error.stack === 'string' ? error.stack : ''
  } catch {
    return ''
  }
}

export class WorkspaceErrorBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null, componentStack: '' }
    this.handleRetry = this.handleRetry.bind(this)
    this.handleReload = this.handleReload.bind(this)
  }

  static getDerivedStateFromError(error) {
    return { error: error instanceof Error ? error : new Error(safeErrorMessage(error)) }
  }

  componentDidCatch(error, info) {
    const label = this.props.title || 'WorkspaceErrorBoundary'
    const message = safeErrorMessage(error)
    const stack = safeErrorStack(error)
    try {
      console.error(`[${label}] render error:`, message, info?.componentStack || '')
    } catch {}
    reportClientError({
      source: `boundary:${label}`,
      level: 'error',
      message,
      stack,
      componentStack: info?.componentStack || '',
    })
    if (info?.componentStack) {
      this.setState({ componentStack: info.componentStack })
    }
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && resetKeysChanged(prevProps.resetKey, this.props.resetKey)) {
      this.setState({ error: null, componentStack: '' })
    }
  }

  handleRetry() {
    this.setState({ error: null, componentStack: '' })
  }

  handleReload() {
    try {
      window.location.reload()
    } catch {}
  }

  render() {
    if (!this.state.error) return this.props.children
    const { title = '此模块渲染出错', compact = false } = this.props
    const message = safeErrorMessage(this.state.error)
    const detail = [safeErrorStack(this.state.error), this.state.componentStack].filter(Boolean).join('\n\n')
    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          width: '100%',
          height: compact ? 'auto' : '100%',
          minHeight: compact ? '120px' : '200px',
          padding: compact ? '16px' : '28px',
          boxSizing: 'border-box',
          background: 'var(--dsw-alias-bg-base, transparent)',
          color: 'var(--dsw-alias-label-primary, inherit)',
          fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: '520px',
            borderRadius: '12px',
            border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25))',
            background: 'var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.06))',
            padding: compact ? '14px 16px' : '20px 22px',
            boxSizing: 'border-box',
          }}
        >
          <div style={{ fontSize: compact ? '14px' : '15px', fontWeight: 600, marginBottom: '6px' }}>{title}</div>
          <div
            style={{
              fontSize: '12.5px',
              lineHeight: 1.5,
              opacity: 0.85,
              wordBreak: 'break-word',
              marginBottom: '14px',
            }}
          >
            {message || '发生未知渲染异常，你可以重试当前模块或切换其他会话/工作区。'}
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={this.handleRetry}
              style={{
                padding: '6px 12px',
                fontSize: '12.5px',
                borderRadius: '8px',
                border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
                background: 'var(--dsw-alias-brand-primary, #2563eb)',
                color: '#fff',
                cursor: 'pointer',
              }}
            >
              重试渲染
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                padding: '6px 12px',
                fontSize: '12.5px',
                borderRadius: '8px',
                border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
              }}
            >
              刷新页面
            </button>
          </div>
          {detail && (
            <details style={{ marginTop: '12px', fontSize: '11.5px', opacity: 0.78 }}>
              <summary style={{ cursor: 'pointer', userSelect: 'none' }}>查看错误详情</summary>
              <pre
                style={{
                  marginTop: '8px',
                  maxHeight: '180px',
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  background: 'rgba(0, 0, 0, 0.08)',
                }}
              >
                {detail}
              </pre>
            </details>
          )}
        </div>
      </div>
    )
  }
}
