/**
 * Crisp 1.5px-stroke monochrome SVG icons matching DeepSeek Harness native iconography.
 * Replaces all emoji/glyph fallbacks across the Unified Agent Workspace UI.
 */

import React from 'react'

function Svg({ size = 16, className = '', strokeWidth = 1.65, children, ...rest }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className || undefined}
      {...rest}
    >
      {children}
    </svg>
  )
}

export function PanelLeftIcon(props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16" />
    </Svg>
  )
}

export function PanelRightIcon(props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M15 4v16" />
    </Svg>
  )
}

export function PlusCircleIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v8M8 12h8" />
    </Svg>
  )
}

export function PlusIcon(props) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  )
}

export function ArrowUpIcon(props) {
  return (
    <Svg strokeWidth={2} {...props}>
      <path d="M12 19V5M6 11l6-6 6 6" />
    </Svg>
  )
}

export function StopSquareIcon({ size = 14, className = '' }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} className={className || undefined}>
      <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
    </svg>
  )
}

export function ChevronDownIcon(props) {
  return (
    <Svg {...props}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  )
}

export function ChevronRightIcon(props) {
  return (
    <Svg {...props}>
      <path d="m9 6 6 6-6 6" />
    </Svg>
  )
}

export function SearchIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Svg>
  )
}

export function SlidersIcon(props) {
  return (
    <Svg {...props}>
      <path d="M4 7h10M18 7h2M14 5v4M4 17h4M12 17h8M8 15v4" />
    </Svg>
  )
}

export function RefreshIcon(props) {
  return (
    <Svg {...props}>
      <path d="M21 12a9 9 0 1 1-3-6.71L21 8" />
      <path d="M21 3v5h-5" />
    </Svg>
  )
}

export function ServerIcon(props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="6" rx="2" />
      <rect x="3" y="14" width="18" height="6" rx="2" />
      <path d="M7 7h.01M7 17h.01" />
    </Svg>
  )
}

export function FolderIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
    </Svg>
  )
}

export function FolderOpenIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1.5H7.2a2 2 0 0 0-1.9 1.4L3.5 18A1.5 1.5 0 0 1 3 16.9V7Z" />
      <path d="M5.3 11.9A2 2 0 0 1 7.2 10.5H20a1.5 1.5 0 0 1 1.45 1.9l-1.4 5.2A2 2 0 0 1 18.1 19H5a1.5 1.5 0 0 1-1.45-1.9l1.75-5.2Z" />
    </Svg>
  )
}

export function TriangleRightIcon({ size = 12, className = '' }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" width={size} height={size} className={className || undefined}>
      <path d="M4.2 2.6a.6.6 0 0 1 .95-.48l4.1 3.4a.6.6 0 0 1 0 .96l-4.1 3.4a.6.6 0 0 1-.95-.48V2.6Z" fill="currentColor" />
    </svg>
  )
}

export function NewChatIcon(props) {
  return (
    <Svg {...props}>
      <path d="M12 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6" />
      <path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L13 14l-4 1 1-4 8.5-8.5Z" />
    </Svg>
  )
}

export function WorkspaceTreeIcon(props) {
  return (
    <Svg {...props}>
      <path d="M5 4v11a2 2 0 0 0 2 2h4" />
      <path d="M5 10h6" />
      <rect x="11" y="7.5" width="8" height="5" rx="1.5" />
      <rect x="11" y="14.5" width="8" height="5" rx="1.5" />
    </Svg>
  )
}

export function FlatListIcon(props) {
  return (
    <Svg {...props}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </Svg>
  )
}

export function GitBranchIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="6" r="2.2" />
      <circle cx="18" cy="8" r="2.2" />
      <circle cx="6" cy="18" r="2.2" />
      <path d="M6 8.2v7.6M18 10.2c0 3.2-3 4.8-12 4.8" />
    </Svg>
  )
}

export function LayersIcon(props) {
  return (
    <Svg {...props}>
      <path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z" />
      <path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5" />
    </Svg>
  )
}

export function MoreHorizontalIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="18" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  )
}

export function MoreVerticalIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="5.5" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="12" cy="18.5" r="1.25" fill="currentColor" stroke="none" />
    </Svg>
  )
}

export function SwapIcon(props) {
  return (
    <Svg {...props}>
      <path d="M7 7h12l-3-3M17 17H5l3 3" />
    </Svg>
  )
}

export function ForkIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="7" cy="6" r="2" />
      <circle cx="17" cy="6" r="2" />
      <circle cx="12" cy="18" r="2" />
      <path d="M7 8v2a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3V8M12 13v3" />
    </Svg>
  )
}

export function PinIcon(props) {
  return (
    <Svg {...props}>
      <path d="M9 4h6l-1 5 3 3v1H7v-1l3-3-1-5Z" />
      <path d="M12 13v7" />
    </Svg>
  )
}

export function EditIcon(props) {
  return (
    <Svg {...props}>
      <path d="M16.5 4.5a2.1 2.1 0 0 1 3 3L8.5 18.5 4 20l1.5-4.5 11-11Z" />
    </Svg>
  )
}

export function ArchiveIcon(props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" />
    </Svg>
  )
}

export function RestoreIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </Svg>
  )
}

export function CloseIcon(props) {
  return (
    <Svg {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Svg>
  )
}

export function CheckIcon(props) {
  return (
    <Svg {...props}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </Svg>
  )
}

export function CopyIcon(props) {
  return (
    <Svg {...props}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Svg>
  )
}

export function PaperclipIcon(props) {
  return (
    <Svg {...props}>
      <path d="m21 11.5-8.6 8.6a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7l-9.2 9.2a1.7 1.7 0 0 1-2.4-2.4l8.5-8.5" />
    </Svg>
  )
}

export function AtSignIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a2.5 2.5 0 0 0 5 0v-1a9 9 0 1 0-4 7.5" />
    </Svg>
  )
}

export function SlashIcon(props) {
  return (
    <Svg {...props}>
      <path d="M16 4 8 20" />
    </Svg>
  )
}

export function TerminalIcon(props) {
  return (
    <Svg {...props}>
      <path d="m5 8 4 4-4 4M11 16h8" />
    </Svg>
  )
}

export function FileDiffIcon(props) {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
      <path d="M14 3v5h5M12 11v4M10 13h4M10 17h4" />
    </Svg>
  )
}

export function WrenchIcon(props) {
  return (
    <Svg {...props}>
      <path d="M14.7 6.3a4 4 0 0 0 5 5l-9.5 9.5a2 2 0 0 1-2.8-2.8l9.5-9.5a4 4 0 0 0-2.2-2.2Z" />
    </Svg>
  )
}

export function SparkleIcon(props) {
  return (
    <Svg {...props}>
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z" />
    </Svg>
  )
}

export function GlobeIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3.5 9h17M3.5 15h17M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
    </Svg>
  )
}

export function ListChecksIcon(props) {
  return (
    <Svg {...props}>
      <path d="M10 6h10M10 12h10M10 18h10M4 6l1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17" />
    </Svg>
  )
}

export function ShieldIcon(props) {
  return (
    <Svg {...props}>
      <path d="M12 3 5 6v6c0 4.5 3 7.6 7 9 4-1.4 7-4.5 7-9V6l-7-3Z" />
      <path d="m9.5 12 1.8 1.8 3.7-3.8" />
    </Svg>
  )
}

export function CpuIcon(props) {
  return (
    <Svg {...props}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </Svg>
  )
}

export function ImageIcon(props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 16-5-5-6 6-2.5-2.5L3 19" />
    </Svg>
  )
}

export function ExternalLinkIcon(props) {
  return (
    <Svg {...props}>
      <path d="M14 4h6v6M10 14 20 4M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
    </Svg>
  )
}

export function FolderPlusIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      <path d="M12 10.5v5M9.5 13h5" />
    </Svg>
  )
}

export function FolderMinusIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      <path d="M9.5 13h5" />
    </Svg>
  )
}

export function TrashIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 6h18" />
      <path d="M8 6V4a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 16 4v2" />
      <path d="M19 6l-1 13a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </Svg>
  )
}

export function GitCommitIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M3 12h6M15 12h6" />
    </Svg>
  )
}

export function GitMergeIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="18" cy="18" r="2.2" />
      <circle cx="6" cy="6" r="2.2" />
      <path d="M6 8.2V20M6 8.2a9 9 0 0 0 9.8 9.8" />
    </Svg>
  )
}

export function EyeIcon(props) {
  return (
    <Svg {...props}>
      <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </Svg>
  )
}

export function EyeOffIcon(props) {
  return (
    <Svg {...props}>
      <path d="M9.9 5.3A10.4 10.4 0 0 1 12 5.1c6.2 0 10 6.9 10 6.9a16.8 16.8 0 0 1-3.1 4.1" />
      <path d="M6.6 6.6C4 8.3 2 12 2 12s3.8 6.9 10 6.9c1.8 0 3.4-.5 4.8-1.2" />
      <path d="M14.1 14.1a3 3 0 0 1-4.2-4.2" />
      <path d="m3 3 18 18" />
    </Svg>
  )
}

export function RotateCcwIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </Svg>
  )
}

export function FileIcon(props) {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
      <path d="M14 3v5h5" />
    </Svg>
  )
}

export function FileCodeIcon(props) {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
      <path d="M14 3v5h5M10 13l-2 2 2 2M14 13l2 2-2 2" />
    </Svg>
  )
}

export function SparklesIcon(props) {
  return (
    <Svg {...props}>
      <path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z" />
      <path d="M19 14l.8 2.2L22 17l-2.2.8L19 20l-.8-2.2L16 17l2.2-.8L19 14Z" />
      <path d="M5 15l.6 1.4L7 17l-1.4.6L5 19l-.6-1.4L3 17l1.4-.6L5 15Z" />
    </Svg>
  )
}

export function ChevronLeftIcon(props) {
  return (
    <Svg {...props}>
      <path d="m15 6-6 6 6 6" />
    </Svg>
  )
}

export function ChevronUpIcon(props) {
  return (
    <Svg {...props}>
      <path d="m18 15-6-6-6 6" />
    </Svg>
  )
}

export function ArrowLeftIcon(props) {
  return (
    <Svg {...props}>
      <path d="M19 12H5M11 18l-6-6 6-6" />
    </Svg>
  )
}

export function TagIcon(props) {
  return (
    <Svg {...props}>
      <path d="M12.6 3.6H6a2 2 0 0 0-2 2v6.6a2 2 0 0 0 .6 1.4l6.8 6.8a2 2 0 0 0 2.8 0l5.2-5.2a2 2 0 0 0 0-2.8L14 4.2a2 2 0 0 0-1.4-.6Z" />
      <circle cx="8.5" cy="8.5" r="1" fill="currentColor" stroke="none" />
    </Svg>
  )
}

export function ClockIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </Svg>
  )
}

export function MessageSquareIcon(props) {
  return (
    <Svg {...props}>
      <path d="M5 5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-4 3v-3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" />
    </Svg>
  )
}

export function ActivityIcon(props) {
  return (
    <Svg {...props}>
      <path d="M22 12h-4l-3 8-6-16-3 8H2" />
    </Svg>
  )
}

export function SettingsGearIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </Svg>
  )
}

export function FilterIcon(props) {
  return (
    <Svg {...props}>
      <path d="M4 5h16l-6 7.5V19l-4-2v-4.5L4 5Z" />
    </Svg>
  )
}

export function AlertCircleIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4M12 16h.01" />
    </Svg>
  )
}

export function WandIcon(props) {
  return (
    <Svg {...props}>
      <path d="m15 4-1 2.5L11.5 7.5 14 8.5 15 11l1-2.5 2.5-1L16 6.5 15 4Z" />
      <path d="m5 19 8.2-8.2" />
      <path d="m10.8 10.8 2.4 2.4" />
      <path d="M5 6h2M6 5v2M18 15h2M19 14v2" />
    </Svg>
  )
}

export function PuzzleIcon(props) {
  return (
    <Svg {...props}>
      <path d="M10 4a2 2 0 1 1 4 0h4a1.5 1.5 0 0 1 1.5 1.5v4a2 2 0 1 1 0 4v4A1.5 1.5 0 0 1 18 19h-4a2 2 0 1 0-4 0H6a1.5 1.5 0 0 1-1.5-1.5v-4a2 2 0 1 0 0-4v-4A1.5 1.5 0 0 1 6 4h4Z" />
    </Svg>
  )
}

export function LinkIcon(props) {
  return (
    <Svg {...props}>
      <path d="M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 0 0-7.07-7.07L10.8 5.1" />
      <path d="M14 11a5 5 0 0 0-7.07 0l-2.12 2.12a5 5 0 0 0 7.07 7.07l1.3-1.3" />
    </Svg>
  )
}

export function ArrowRightIcon(props) {
  return (
    <Svg {...props}>
      <path d="M5 12h14M13 6l6 6-6 6" />
    </Svg>
  )
}

export function CheckCircleIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.3 2.3 2.3 4.7-4.8" />
    </Svg>
  )
}

export function BotIcon(props) {
  return (
    <Svg {...props}>
      <rect x="4" y="7" width="16" height="12" rx="4" />
      <path d="M12 3v4M9 12.5h.01M15 12.5h.01M9.5 15.8c.7.6 1.6.9 2.5.9s1.8-.3 2.5-.9" />
      <path d="M2 12.5h2M20 12.5h2" />
    </Svg>
  )
}

export function HomeIcon(props) {
  return (
    <Svg {...props}>
      <path d="m3 10.5 9-7.5 9 7.5" />
      <path d="M5.5 9.5V20a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9.5" />
      <path d="M9.5 21v-6.5h5V21" />
    </Svg>
  )
}

export function CompassIcon(props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <polygon points="15.8,8.2 13.7,13.7 8.2,15.8 10.3,10.3" />
    </Svg>
  )
}

export function CornerDownRightIcon(props) {
  return (
    <Svg {...props}>
      <path d="M5 5v6a3 3 0 0 0 3 3h11" />
      <path d="m15 10 4 4-4 4" />
    </Svg>
  )
}

export function PlayIcon(props) {
  return (
    <Svg {...props}>
      <polygon points="7,5 19,12 7,19" />
    </Svg>
  )
}

export function PauseIcon(props) {
  return (
    <Svg {...props}>
      <rect x="6" y="5" width="4" height="14" rx="1" />
      <rect x="14" y="5" width="4" height="14" rx="1" />
    </Svg>
  )
}

export function CalendarClockIcon(props) {
  return (
    <Svg {...props}>
      <path d="M8 3v3M16 3v3M4 9h16" />
      <path d="M12 20H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v5" />
      <circle cx="17" cy="17" r="4" />
      <path d="M17 15v2l1.2 1" />
    </Svg>
  )
}

export function BookOpenIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 5.5A2.5 2.5 0 0 1 5.5 3H12v17H5.5A2.5 2.5 0 0 0 3 22V5.5Z" />
      <path d="M21 5.5A2.5 2.5 0 0 0 18.5 3H12v17h6.5A2.5 2.5 0 0 1 21 22V5.5Z" />
    </Svg>
  )
}

export function BellIcon(props) {
  return (
    <Svg {...props}>
      <path d="M6 9a6 6 0 1 1 12 0c0 5 2 6.5 2 6.5H4s2-1.5 2-6.5" />
      <path d="M9.5 19a2.5 2.5 0 0 0 5 0" />
    </Svg>
  )
}

export function QuoteIcon(props) {
  return (
    <Svg {...props}>
      <path d="M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" />
      <path d="M20 11h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" />
    </Svg>
  )
}

export function SideQuestionIcon(props) {
  return (
    <Svg {...props}>
      <path d="M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.9-.9L4 21l1.4-4.2A8.5 8.5 0 1 1 21 12Z" />
      <path d="M9.6 9.4a2.4 2.4 0 1 1 3.7 2c-.7.5-1.3 1-1.3 1.9" />
      <path d="M12 16.5h.01" />
    </Svg>
  )
}

export function ColumnsIcon(props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M12 4v16" />
    </Svg>
  )
}

export function MaximizeIcon(props) {
  return (
    <Svg {...props}>
      <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
    </Svg>
  )
}

export function MinimizeIcon(props) {
  return (
    <Svg {...props}>
      <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
    </Svg>
  )
}

export function WrapTextIcon(props) {
  return (
    <Svg {...props}>
      <path d="M3 6h18M3 12h15a3 3 0 1 1 0 6h-4" />
      <path d="m16 15-3 3 3 3M3 18h6" />
    </Svg>
  )
}

export function KeyboardIcon(props) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="5.5" width="19" height="13" rx="2.5" />
      <path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M7.5 13h.01M11 13h.01M14.5 13h.01M17.5 13h.01M8 16h8" />
    </Svg>
  )
}

export function DownloadIcon(props) {
  return (
    <Svg {...props}>
      <path d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14" />
    </Svg>
  )
}

export function MusicIcon(props) {
  return (
    <Svg {...props}>
      <path d="M9 18V6l10-2v12" />
      <circle cx="6.5" cy="18" r="2.5" />
      <circle cx="16.5" cy="16" r="2.5" />
    </Svg>
  )
}

export function VideoIcon(props) {
  return (
    <Svg {...props}>
      <rect x="3" y="6" width="13" height="12" rx="2.5" />
      <path d="m16 10 5-3v10l-5-3" />
    </Svg>
  )
}

export function RuntimeMark({ providerId = '', size = 16, className = '' }) {
  if (providerId === 'dsh') {
    return (
      <Svg size={size} className={className} strokeWidth={1.7}>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 6.8 14 10l3.2 2-3.2 2-2 3.2-2-3.2-3.2-2 3.2-2 2-3.2Z" />
      </Svg>
    )
  }
  if (providerId === 'codex') {
    return (
      <Svg size={size} className={className} strokeWidth={1.7}>
        <path d="M12 3 19.5 7.3v9.4L12 21l-7.5-4.3V7.3L12 3Z" />
        <path d="m9.5 10 2 2-2 2M13 14h2.5" />
      </Svg>
    )
  }
  if (providerId === 'antigravity') {
    return (
      <Svg size={size} className={className} strokeWidth={1.7}>
        <path d="M12 3.5 18.8 19.5h-2.8l-1.5-3.8H9.5L8 19.5H5.2L12 3.5Z" />
        <path d="M10.4 13h3.2" />
      </Svg>
    )
  }
  if (providerId === 'chatgpt-web') {
    return (
      <Svg size={size} className={className} strokeWidth={1.6}>
        <path d="M12 8.2V4.8a3.2 3.2 0 0 1 5.6-2.1 3.3 3.3 0 0 1 .7 3.2" />
        <path d="m15.3 10.1 2.9-1.7a3.2 3.2 0 0 1 4.6 3.8 3.3 3.3 0 0 1-2.4 2.2" />
        <path d="m15.3 13.9 2.9 1.7a3.2 3.2 0 0 1-1 5.9 3.3 3.3 0 0 1-3.1-.9" />
        <path d="M12 15.8v3.4a3.2 3.2 0 0 1-5.6 2.1 3.3 3.3 0 0 1-.7-3.2" />
        <path d="m8.7 13.9-2.9 1.7a3.2 3.2 0 0 1-4.6-3.8 3.3 3.3 0 0 1 2.4-2.2" />
        <path d="m8.7 10.1-2.9-1.7a3.2 3.2 0 0 1 1-5.9 3.3 3.3 0 0 1 3.1.9" />
        <polygon points="12,8.4 15.1,10.2 15.1,13.8 12,15.6 8.9,13.8 8.9,10.2" />
      </Svg>
    )
  }
  return <CpuIcon size={size} className={className} />
}
