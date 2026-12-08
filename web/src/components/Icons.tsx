import React from "react";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowDownLeft,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Circle,
  ClipboardCopy,
  Code2,
  Columns2,
  Command,
  CornerDownRight,
  Cpu,
  Download,
  ExternalLink,
  FileCode2,
  FileDiff,
  Filter,
  Folder,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  GitPullRequest,
  Globe,
  HelpCircle,
  ImagePlus,
  Info,
  Keyboard,
  Laptop,
  Link2,
  ListChecks,
  Loader2,
  Lock,
  Menu,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  Moon,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Server,
  Settings2,
  Share2,
  Shield,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Trash2,
  Undo2,
  WifiOff,
  WrapText,
  X,
  Zap,
} from "lucide-react";

export {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowDownLeft,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Circle,
  ClipboardCopy,
  Code2,
  Columns2,
  Command,
  CornerDownRight,
  Cpu,
  Download,
  ExternalLink,
  FileCode2,
  FileDiff,
  Filter,
  Folder,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  GitPullRequest,
  Globe,
  HelpCircle,
  ImagePlus,
  Info,
  Keyboard,
  Laptop,
  Link2,
  ListChecks,
  Loader2,
  Lock,
  Menu,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  Moon,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Server,
  Settings2,
  Share2,
  Shield,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Trash2,
  Undo2,
  WifiOff,
  WrapText,
  X,
  Zap,
};

export function WispLogo({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect width="64" height="64" rx="15" fill="var(--w-bg-active)" />
      <circle cx="22" cy="32" r="7" fill="var(--w-text)" />
      <circle cx="43" cy="22" r="5" fill="var(--w-blue)" />
      <circle cx="43" cy="42" r="5" fill="var(--w-green)" />
      <path
        d="M28 29l10-5M28 35l10 5"
        stroke="var(--w-muted)"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function StatusGlyph({
  kind,
  size = 13,
}: {
  kind: "needs_you" | "ready" | "working" | "open" | "archived" | "error" | "done";
  size?: number;
}) {
  switch (kind) {
    case "needs_you":
      return <AlertTriangle size={size} style={{ color: "var(--w-amber)", flexShrink: 0 }} />;
    case "error":
      return <AlertTriangle size={size} style={{ color: "var(--w-red)", flexShrink: 0 }} />;
    case "working":
      return <Loader2 size={size} className="w-spin" style={{ color: "var(--w-green)", flexShrink: 0 }} />;
    case "ready":
      return (
        <span
          style={{
            width: Math.max(7, size - 4),
            height: Math.max(7, size - 4),
            borderRadius: "999px",
            background: "var(--w-blue)",
            display: "inline-block",
            flexShrink: 0,
          }}
        />
      );
    case "done":
      return <Check size={size} style={{ color: "var(--w-green)", flexShrink: 0 }} />;
    case "archived":
      return <Archive size={size} style={{ color: "var(--w-muted)", flexShrink: 0 }} />;
    default:
      return <Circle size={Math.max(9, size - 3)} style={{ color: "var(--w-muted)", flexShrink: 0 }} />;
  }
}
