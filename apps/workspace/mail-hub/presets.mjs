/**
 * Provider presets, domain auto-detection, and IMAP folder-role normalization.
 *
 * Tailored for Gmail, QQ Mail, and University Email (Coremail, Campus IMAP,
 * Outlook/Microsoft 365 Edu, Tencent/NetEase/Alibaba Enterprise Mail, Google Workspace),
 * plus generic IMAP/SMTP and local OAuth2/EWS proxies (`email-oauth2-proxy`, `DavMail`).
 */

export const PROVIDER_PRESETS = [
  {
    id: 'gmail',
    group: 'primary',
    name: '谷歌邮箱 (Gmail)',
    shortName: 'Gmail',
    color: '#ea4335',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password', 'oauth2-google', 'local-proxy'],
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    proxyDefaults: { imapHost: '127.0.0.1', imapPort: 1993, imapSecure: false, smtpHost: '127.0.0.1', smtpPort: 1587, smtpSecure: false },
    oauth: {
      provider: 'google',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: ['https://mail.google.com/', 'email', 'profile'],
    },
    hints: {
      password: '最快捷方式：在 Google 账号开启两步验证后，于「安全性 → 应用专用密码」生成 16 位密码填入即可（不是 Google 登录密码）。',
      'oauth2-google': '在 Google Cloud Console 创建「Desktop / Web OAuth Client」，将本机回调地址加入 Redirect URI，填好 Client ID / Secret 后点击「浏览器授权」。',
      'local-proxy': '配合 simonrob/email-oauth2-proxy 使用：本地代理接管 OAuth2 刷新，此处填本地监听端口（默认 127.0.0.1:1993 / 1587）。',
    },
  },
  {
    id: 'qq',
    group: 'primary',
    name: 'QQ 邮箱',
    shortName: 'QQ',
    color: '#f59e0b',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password'],
    imap: { host: 'imap.qq.com', port: 993, secure: true },
    smtp: { host: 'smtp.qq.com', port: 465, secure: true },
    hints: {
      password: '打开 QQ 邮箱网页版 → 设置 → 账号 → POP3/IMAP/SMTP/Exchange → 开启「IMAP/SMTP 服务」，使用生成的 16 位授权码登录（非 QQ 密码）。',
    },
  },
  {
    id: 'university-imap',
    group: 'university',
    name: '学校邮箱 · 通用 / Coremail',
    shortName: '学校邮',
    color: '#2563eb',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password', 'local-proxy'],
    imap: { host: 'imap.edu.cn', port: 993, secure: true },
    smtp: { host: 'smtp.edu.cn', port: 465, secure: true },
    proxyDefaults: { imapHost: '127.0.0.1', imapPort: 1143, imapSecure: false, smtpHost: '127.0.0.1', smtpPort: 1025, smtpSecure: false },
    hints: {
      password: '多数国内高校使用 Coremail 或自建邮局（通常为 mail.<学校域名> 或 imap.<学校域名>）。若学校开启了客户端专用密码/安全授权码，请填入专用密码。',
      'local-proxy': '若学校使用纯 Exchange EWS（未开 IMAP）或校园 OAuth 网关，可用 DavMail / email-oauth2-proxy 在本机暴露标准 IMAP/SMTP 端口后接入。',
    },
  },
  {
    id: 'university-o365',
    group: 'university',
    name: '学校邮箱 · Outlook / Microsoft 365',
    shortName: '校邮 O365',
    color: '#0284c7',
    defaultAuthType: 'oauth2-microsoft',
    supportedAuthTypes: ['oauth2-microsoft', 'local-proxy', 'password'],
    imap: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp.office365.com', port: 587, secure: false },
    proxyDefaults: { imapHost: '127.0.0.1', imapPort: 1993, imapSecure: false, smtpHost: '127.0.0.1', smtpPort: 1587, smtpSecure: false },
    oauth: {
      provider: 'microsoft',
      authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: [
        'offline_access',
        'https://outlook.office.com/IMAP.AccessAsUser.All',
        'https://outlook.office.com/SMTP.Send',
      ],
    },
    hints: {
      'oauth2-microsoft': '微软教育版已停用传统密码登录。在 Azure Portal 注册应用（勾选公共客户端 / 本机回调 URI），或选择「本地代理」通过 email-oauth2-proxy 接入。',
      'local-proxy': '推荐配合 simonrob/email-oauth2-proxy（或 DavMail）接管学校 Microsoft 365 OAuth2，本插件直接连接本地代理端口。',
      password: '仅适用于学校管理员仍允许应用密码的旧版配置。',
    },
  },
  {
    id: 'university-exmail-qq',
    group: 'university',
    name: '学校/企业邮箱 · 腾讯企业邮',
    shortName: '腾讯企业邮',
    color: '#0ea5e9',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password'],
    imap: { host: 'imap.exmail.qq.com', port: 993, secure: true },
    smtp: { host: 'smtp.exmail.qq.com', port: 465, secure: true },
    hints: {
      password: '登录腾讯企业邮网页版 → 微信绑定/安全设置 → 获取客户端专用密码填入。',
    },
  },
  {
    id: 'university-qiye-163',
    group: 'university',
    name: '学校/企业邮箱 · 网易企业邮',
    shortName: '网易企业邮',
    color: '#10b981',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password'],
    imap: { host: 'imap.qiye.163.com', port: 993, secure: true },
    smtp: { host: 'smtp.qiye.163.com', port: 465, secure: true },
    hints: {
      password: '网易企业邮开启客户端授权后，使用授权码或邮箱密码登录；本客户端已自动发送 IMAP ID 扩展头。',
    },
  },
  {
    id: 'university-aliyun',
    group: 'university',
    name: '学校/企业邮箱 · 阿里企业邮',
    shortName: '阿里企业邮',
    color: '#f97316',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password'],
    imap: { host: 'imap.qiye.aliyun.com', port: 993, secure: true },
    smtp: { host: 'smtp.qiye.aliyun.com', port: 465, secure: true },
    hints: {
      password: '在阿里邮箱设置中开启三方客户端安全密码后填入。',
    },
  },
  {
    id: 'netease-163',
    group: 'other',
    name: '网易 163 / 126 邮箱',
    shortName: '163',
    color: '#16a34a',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password'],
    imap: { host: 'imap.163.com', port: 993, secure: true },
    smtp: { host: 'smtp.163.com', port: 465, secure: true },
    hints: {
      password: '在 163/126 网页端开启 IMAP/SMTP 服务并使用授权码登录；插件已自动发送 RFC 2971 IMAP ID 避免 Unsafe Login 拒连。',
    },
  },
  {
    id: 'icloud',
    group: 'other',
    name: 'iCloud 邮箱',
    shortName: 'iCloud',
    color: '#6366f1',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password'],
    imap: { host: 'imap.mail.me.com', port: 993, secure: true },
    smtp: { host: 'smtp.mail.me.com', port: 587, secure: false },
    hints: {
      password: '在 appleid.apple.com 生成「App 专用密码」后填入。',
    },
  },
  {
    id: 'custom',
    group: 'other',
    name: '自定义 IMAP / SMTP',
    shortName: '自定义',
    color: '#8b5cf6',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password', 'oauth2-google', 'oauth2-microsoft', 'local-proxy'],
    imap: { host: '', port: 993, secure: true },
    smtp: { host: '', port: 465, secure: true },
    hints: {
      password: '填写任意标准 IMAP/SMTP 邮件服务器信息。',
      'local-proxy': '用于连接本机 email-oauth2-proxy、DavMail 或 Proton Mail Bridge 等本地桥接器。',
    },
  },
]

const PRESET_MAP = new Map(PROVIDER_PRESETS.map((p) => [p.id, p]))

export function getPreset(id) {
  return PRESET_MAP.get(id) || PRESET_MAP.get('custom')
}

export function listPresets() {
  return PROVIDER_PRESETS.map((p) => ({ ...p }))
}

/**
 * Given an email address, suggest the best preset & host defaults.
 */
export function suggestPresetForEmail(email) {
  const addr = String(email || '').trim().toLowerCase()
  const at = addr.lastIndexOf('@')
  if (at < 1 || at === addr.length - 1) return null
  const domain = addr.slice(at + 1)

  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const p = getPreset('gmail')
    return { presetId: p.id, imap: { ...p.imap }, smtp: { ...p.smtp }, authType: p.defaultAuthType, color: p.color }
  }
  if (domain === 'qq.com' || domain === 'foxmail.com' || domain === 'vip.qq.com') {
    const p = getPreset('qq')
    return { presetId: p.id, imap: { ...p.imap }, smtp: { ...p.smtp }, authType: p.defaultAuthType, color: p.color }
  }
  if (domain === '163.com') {
    const p = getPreset('netease-163')
    return { presetId: p.id, imap: { ...p.imap }, smtp: { ...p.smtp }, authType: p.defaultAuthType, color: p.color }
  }
  if (domain === '126.com') {
    const p = getPreset('netease-163')
    return {
      presetId: p.id,
      imap: { host: 'imap.126.com', port: 993, secure: true },
      smtp: { host: 'smtp.126.com', port: 465, secure: true },
      authType: p.defaultAuthType,
      color: p.color,
    }
  }
  if (domain === 'icloud.com' || domain === 'me.com' || domain === 'mac.com') {
    const p = getPreset('icloud')
    return { presetId: p.id, imap: { ...p.imap }, smtp: { ...p.smtp }, authType: p.defaultAuthType, color: p.color }
  }
  if (domain === 'outlook.com' || domain === 'hotmail.com' || domain === 'live.com') {
    const p = getPreset('university-o365')
    return { presetId: p.id, imap: { ...p.imap }, smtp: { ...p.smtp }, authType: p.defaultAuthType, color: p.color }
  }
  if (domain.endsWith('.edu.cn') || domain.endsWith('.ac.cn') || domain.endsWith('.edu')) {
    const p = getPreset('university-imap')
    return {
      presetId: p.id,
      imap: { host: `mail.${domain}`, port: 993, secure: true },
      smtp: { host: `mail.${domain}`, port: 465, secure: true },
      authType: 'password',
      color: p.color,
      alternateHosts: [
        { label: `mail.${domain} (Coremail 常见)`, imap: `mail.${domain}`, smtp: `mail.${domain}` },
        { label: `imap.${domain} / smtp.${domain}`, imap: `imap.${domain}`, smtp: `smtp.${domain}` },
        { label: '腾讯企业邮托管', imap: 'imap.exmail.qq.com', smtp: 'smtp.exmail.qq.com' },
        { label: '网易企业邮托管', imap: 'imap.qiye.163.com', smtp: 'smtp.qiye.163.com' },
        { label: 'Outlook / O365 教育版', imap: 'outlook.office365.com', smtp: 'smtp.office365.com' },
      ],
    }
  }
  return {
    presetId: 'custom',
    imap: { host: `imap.${domain}`, port: 993, secure: true },
    smtp: { host: `smtp.${domain}`, port: 465, secure: true },
    authType: 'password',
    color: '#8b5cf6',
  }
}

/**
 * Normalize IMAP folder path + RFC 6154 SPECIAL-USE attributes into a canonical role.
 * Roles: 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'starred' | 'all' | 'custom'
 */
export function normalizeFolderRole(path, specialUse = '', flags = []) {
  const su = String(specialUse || '').toLowerCase()
  const flagSet = new Set((Array.isArray(flags) ? flags : []).map((f) => String(f || '').toLowerCase()))
  const has = (tag) => su === tag || flagSet.has(tag)

  if (has('\\inbox') || /^inbox$/i.test(String(path || ''))) return 'inbox'
  if (has('\\sent')) return 'sent'
  if (has('\\drafts')) return 'drafts'
  if (has('\\trash')) return 'trash'
  if (has('\\junk')) return 'junk'
  if (has('\\archive')) return 'archive'
  if (has('\\flagged')) return 'starred'
  if (has('\\all')) return 'all'

  const leaf = String(path || '')
    .split(/[/.]/)
    .pop()
    .trim()
    .toLowerCase()

  if (leaf === 'inbox' || leaf === '收件箱') return 'inbox'
  if (/^(sent|sent items|sent messages|sent mail|已发送|发件箱)$/i.test(leaf)) return 'sent'
  if (/^(draft|drafts|草稿|草稿箱)$/i.test(leaf)) return 'drafts'
  if (/^(trash|deleted|deleted items|deleted messages|bin|已删除|废纸篓|垃圾箱)$/i.test(leaf)) return 'trash'
  if (/^(junk|spam|junk e-mail|垃圾邮件|广告邮件)$/i.test(leaf)) return 'junk'
  if (/^(archive|archives|归档|所有邮件|all mail)$/i.test(leaf)) return leaf.includes('all') || leaf.includes('所有') ? 'all' : 'archive'
  if (/^(starred|flagged|星标邮件|已加星标)$/i.test(leaf)) return 'starred'

  return 'custom'
}

export const FOLDER_ROLE_LABELS = {
  inbox: '收件箱',
  starred: '星标邮件',
  sent: '已发送',
  drafts: '草稿箱',
  archive: '已归档',
  junk: '垃圾邮件',
  trash: '废纸篓',
  all: '全部邮件',
}
