import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

type Agent = 'gemini' | 'codex';

type SessionStatus =
  | 'not_started'
  | 'starting'
  | 'running'
  | 'waiting_user'
  | 'error'
  | 'ended';

type UiState =
  | { type: 'pairing' }
  | { type: 'projects'; projects: Project[] }
  | { type: 'chat'; projectId: string; sessionId: string; agent: Agent };

type PairResponse = { token?: string };
type ProjectsResponse = { projects?: Project[] };
type StartSessionResponse = { sessionId?: string };

type Project = {
  id: string;
  name: string;
  path: string;
};

type LinkedDevice = {
  address: string;
  remembered: boolean;
  lastLinkedAt: number;
};

type ActionCategory =
  | 'shell'
  | 'file_edit'
  | 'patch'
  | 'network'
  | 'destructive'
  | 'task'
  | 'option'
  | 'question';

type ActionStatus = 'pending' | 'approved' | 'rejected' | 'timeout' | 'answered';

type ApprovalOption = {
  label: string;
  value: string;
};

type ApprovalAction = {
  id: string;
  category: ActionCategory;
  title: string;
  message: string;
  status: ActionStatus;
  options: ApprovalOption[];
};

type CommandStatus = 'pending' | 'running' | 'success' | 'failed';

type FileDiff = {
  id: string;
  fileName: string;
  added: number;
  removed: number;
  lines: string[];
  expanded: boolean;
};

type TimelineItem =
  | {
      id: string;
      type: 'user' | 'agent' | 'result' | 'error';
      text: string;
      createdAt: number;
    }
  | {
      id: string;
      type: 'approval';
      action: ApprovalAction;
      createdAt: number;
    }
  | {
      id: string;
      type: 'command';
      command: string;
      status: CommandStatus;
      output: string;
      error?: string;
      duration?: string;
      expanded: boolean;
      createdAt: number;
    }
  | {
      id: string;
      type: 'diff';
      files: FileDiff[];
      expanded: boolean;
      createdAt: number;
    };

const DEFAULT_IP = '192.168.';
const STORAGE_LAST_IP_KEY = '@bridge/last_ip';
const STORAGE_DEVICE_ID_KEY = '@bridge/device_id';
const STORAGE_REMEMBERED_KEY = '@bridge/remembered';
const STORAGE_LINK_HISTORY_KEY = '@bridge/link_history';
const IPV4_REGEX = /^\d{1,3}(\.\d{1,3}){3}$/;
const HOSTNAME_REGEX = /^(localhost|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)$/;
const ANSI_ESCAPE_REGEX =
  /[\u001B\u009B][[\]()#;?]*(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007|(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~])/g;
const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const MAX_RECENT_OUTPUT_CHARS = 24000;
const COLLAPSED_TEXT_LIMIT = 720;
const COLLAPSED_DIFF_LINE_LIMIT = 18;

const SESSION_STATUS_META: Record<SessionStatus, { label: string; color: string; background: string }> = {
  not_started: { label: 'Not started', color: '#4b5563', background: '#f3f4f6' },
  starting: { label: 'Starting', color: '#92400e', background: '#fef3c7' },
  running: { label: 'Running', color: '#065f46', background: '#d1fae5' },
  waiting_user: { label: 'Waiting for you', color: '#1d4ed8', background: '#dbeafe' },
  error: { label: 'Error', color: '#991b1b', background: '#fee2e2' },
  ended: { label: 'Ended', color: '#374151', background: '#e5e7eb' },
};

const AGENT_LABELS: Record<Agent, string> = {
  gemini: 'Gemini',
  codex: 'Codex',
};

const COMMAND_PREFIXES = [
  'bash',
  'cat',
  'cmd',
  'copy-item',
  'curl',
  'del',
  'dir',
  'get-childitem',
  'git',
  'grep',
  'ls',
  'mkdir',
  'move-item',
  'node',
  'npm',
  'npx',
  'pip',
  'pnpm',
  'powershell',
  'pwsh',
  'python',
  'python3',
  'rg',
  'rm',
  'rmdir',
  'sed',
  'sh',
  'yarn',
];

const toWsUrl = (httpUrl: string) =>
  httpUrl.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');

const normalizeServerAddress = (input: string): string => {
  const trimmed = input.trim();
  if (!trimmed) {
    return '';
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    if (IPV4_REGEX.test(trimmed)) {
      return trimmed;
    }

    if (HOSTNAME_REGEX.test(trimmed)) {
      return trimmed.toLowerCase();
    }

    return '';
  }
};

const buildBaseUrl = (address: string): string => {
  if (/^https?:\/\//i.test(address)) {
    return address.replace(/\/+$/, '');
  }

  if (IPV4_REGEX.test(address)) {
    return `http://${address}:8080`;
  }

  return `https://${address}`;
};

class ApiRequestError extends Error {
  status?: number;
  isNetwork: boolean;

  constructor(message: string, status?: number, isNetwork = false) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.isNetwork = isNetwork;
  }
}

const toApiRequestError = (error: unknown): ApiRequestError => {
  if (error instanceof ApiRequestError) {
    return error;
  }

  if (error instanceof Error) {
    const message = error.message || 'Request failed';
    const lowered = message.toLowerCase();
    const isNetwork =
      lowered.includes('network request failed') ||
      lowered.includes('failed to fetch') ||
      lowered.includes('fetch failed') ||
      lowered.includes('connectexception') ||
      lowered.includes('connection refused');
    return new ApiRequestError(message, undefined, isNetwork);
  }

  return new ApiRequestError('Request failed');
};

const shouldReturnToPairing = (error: ApiRequestError): boolean => {
  return error.status === 401 || error.isNetwork;
};

const applyBackspaces = (input: string): string => {
  let result = '';
  for (const char of input) {
    if (char === '\b') {
      result = result.slice(0, -1);
    } else {
      result += char;
    }
  }
  return result;
};

const sanitizeTerminalChunk = (raw: string): string => {
  const withoutAnsi = raw.replace(ANSI_ESCAPE_REGEX, '');
  const withNormalizedNewlines = withoutAnsi.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const withoutControls = withNormalizedNewlines.replace(CONTROL_CHARS_REGEX, '');
  return applyBackspaces(withoutControls);
};

const sanitizeOutgoingMessage = (input: string): string => {
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
};

const generateDeviceId = (): string => {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `android-${Date.now()}-${randomPart}`;
};

const createId = (prefix: string): string => {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
};

const getTail = (text: string, maxChars: number): string => {
  return text.length > maxChars ? text.slice(text.length - maxChars) : text;
};

const compactWhitespace = (text: string): string => {
  return text.replace(/[ \t]+/g, ' ').trim();
};

const parseLinkedDevices = (raw: string | null): LinkedDevice[] => {
  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as Array<Partial<LinkedDevice> & { ip?: string }>;
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .map((item) => ({
        rawAddress:
          typeof item.address === 'string'
            ? item.address
            : typeof item.ip === 'string'
              ? item.ip
              : '',
        remembered: item.remembered === true,
        lastLinkedAt:
          typeof item.lastLinkedAt === 'number' && Number.isFinite(item.lastLinkedAt)
            ? item.lastLinkedAt
            : 0,
      }))
      .map((item) => ({
        address: normalizeServerAddress(item.rawAddress),
        remembered: item.remembered,
        lastLinkedAt: item.lastLinkedAt,
      }))
      .filter((item) => item.address.length > 0)
      .sort((a, b) => b.lastLinkedAt - a.lastLinkedAt);
  } catch {
    return [];
  }
};

const mergeLinkedDevices = (current: LinkedDevice[], next: LinkedDevice): LinkedDevice[] => {
  const deduped = current.filter((item) => item.address !== next.address);
  return [next, ...deduped].slice(0, 20);
};

const extractOptions = (sample: string): ApprovalOption[] => {
  const options: ApprovalOption[] = [];
  const seen = new Set<string>();
  const optionRegex = /^\s*(?:\(?([1-3])\)?[.)]|([a-cA-C])[.)])\s+(.{2,120})$/gm;
  let match = optionRegex.exec(sample);

  while (match) {
    const value = match[1] ?? match[2] ?? '';
    const label = compactWhitespace(match[3] ?? '');
    if (value && label && !seen.has(value.toLowerCase())) {
      seen.add(value.toLowerCase());
      options.push({ value, label });
    }
    match = optionRegex.exec(sample);
  }

  return options.slice(0, 3);
};

const detectActionCategory = (sample: string): ActionCategory => {
  const lower = sample.toLowerCase();
  if (/rm -rf|remove-item|delete|del\s+|overwrite|destructive|drop\s+table/.test(lower)) {
    return 'destructive';
  }
  if (/network|external|internet|web access|curl|http|https/.test(lower)) {
    return 'network';
  }
  if (/apply patch|patch\b/.test(lower)) {
    return 'patch';
  }
  if (/file edit|edit file|modify file|write file|save file|update file|create file/.test(lower)) {
    return 'file_edit';
  }
  if (/shell command|run command|execute command|command/.test(lower)) {
    return 'shell';
  }
  if (/continue|cancel|abort|stop/.test(lower)) {
    return 'task';
  }

  return extractOptions(sample).length > 0 ? 'option' : 'question';
};

const getActionTitle = (category: ActionCategory): string => {
  switch (category) {
    case 'shell':
      return 'Shell command approval';
    case 'file_edit':
      return 'File edit approval';
    case 'patch':
      return 'Patch approval';
    case 'network':
      return 'External access approval';
    case 'destructive':
      return 'Destructive action';
    case 'task':
      return 'Task confirmation';
    case 'option':
      return 'Choose an option';
    case 'question':
      return 'Agent question';
  }
};

const detectApprovalAction = (recentOutput: string): ApprovalAction | null => {
  const lines = recentOutput.split('\n').slice(-14);
  const sample = compactWhitespace(lines.join('\n'));
  const lower = sample.toLowerCase();

  if (!sample) {
    return null;
  }

  const hasApprovalSignal =
    /\b(approve|allow|permission|confirm|proceed|continue|cancel|reject|deny|apply|run|execute)\b/.test(
      lower,
    ) ||
    /\[(?:y\/n|y\/N|Y\/n)\]|\((?:y\/n|yes\/no)\)/.test(sample) ||
    /\?\s*$/.test(sample);

  if (!hasApprovalSignal) {
    return null;
  }

  const options = extractOptions(lines.join('\n'));
  const category = detectActionCategory(sample);

  return {
    id: createId('approval'),
    category,
    title: getActionTitle(category),
    message: sample.length > 900 ? sample.slice(sample.length - 900) : sample,
    status: 'pending',
    options,
  };
};

const extractCommandFromLine = (line: string): string | null => {
  const cleaned = line.trim();
  if (!cleaned || cleaned.length > 320) {
    return null;
  }

  const labelled = cleaned.match(/^(?:command|shell command|cmd|exec|execute|run)\s*:?\s+(.+)$/i);
  if (labelled?.[1]) {
    return labelled[1].trim();
  }

  const prompted = cleaned.match(/^(?:\$|>|PS\s+[^>]+>)\s*(.+)$/i);
  if (prompted?.[1]) {
    return prompted[1].trim();
  }

  const firstWord = cleaned.split(/\s+/)[0]?.toLowerCase();
  if (firstWord && COMMAND_PREFIXES.includes(firstWord)) {
    return cleaned;
  }

  return null;
};

const extractCommand = (chunk: string): string | null => {
  const lines = chunk.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const command = extractCommandFromLine(line);
    if (command) {
      return command;
    }
  }

  return null;
};

const getCommandStatusFromOutput = (text: string): CommandStatus | null => {
  if (/exit code[:=]\s*(?!0\b)-?\d+|failed|stderr|permission denied|not recognized|traceback/i.test(text)) {
    return 'failed';
  }

  if (/exit code[:=]\s*0\b|completed|succeeded|success/i.test(text)) {
    return 'success';
  }

  return null;
};

const extractDuration = (text: string): string | undefined => {
  const labelled = text.match(/duration[:=]\s*([^\n,]+)/i);
  if (labelled?.[1]) {
    return labelled[1].trim();
  }

  const plain = text.match(/\b(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds)\b/i);
  return plain ? `${plain[1]}${plain[2]}` : undefined;
};

const extractErrorSnippet = (chunk: string): string | null => {
  const lines = chunk
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const errorLine = lines.find((line) =>
    /^(error|failed|exception|traceback|permission denied|fatal)\b/i.test(line),
  );

  return errorLine ?? null;
};

const parseDiffFiles = (text: string): FileDiff[] => {
  if (!/(diff --git|\*\*\* (begin patch|update file|add file|delete file)|^@@|^\+\+\+ |^--- )/im.test(text)) {
    return [];
  }

  const files = new Map<string, FileDiff>();
  let currentFileName = 'Proposed changes';
  const ensureFile = (fileName: string): FileDiff => {
    const normalized = fileName.replace(/^[ab]\//, '').trim() || 'Proposed changes';
    const existing = files.get(normalized);
    if (existing) {
      return existing;
    }

    const created: FileDiff = {
      id: createId('file-diff'),
      fileName: normalized,
      added: 0,
      removed: 0,
      lines: [],
      expanded: false,
    };
    files.set(normalized, created);
    return created;
  };

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    const gitMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const patchMatch = line.match(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/i);
    const plusFileMatch = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/);

    if (gitMatch?.[2]) {
      currentFileName = gitMatch[2];
      ensureFile(currentFileName).lines.push(line);
      continue;
    }

    if (patchMatch?.[1]) {
      currentFileName = patchMatch[1];
      ensureFile(currentFileName).lines.push(line);
      continue;
    }

    if (plusFileMatch?.[1] && plusFileMatch[1] !== '/dev/null') {
      currentFileName = plusFileMatch[1];
      ensureFile(currentFileName).lines.push(line);
      continue;
    }

    if (!line) {
      continue;
    }

    if (/^(@@|\+|-|diff --git|\*\*\*)/.test(line)) {
      const file = ensureFile(currentFileName);
      if (line.startsWith('+') && !line.startsWith('+++')) {
        file.added += 1;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        file.removed += 1;
      }
      if (file.lines.length < 220) {
        file.lines.push(line);
      }
    }
  }

  return Array.from(files.values()).filter(
    (file) => file.added > 0 || file.removed > 0 || file.lines.length > 0,
  );
};

const makeDiffKey = (files: FileDiff[]): string => {
  return files
    .map((file) => `${file.fileName}:${file.added}:${file.removed}:${file.lines.length}`)
    .join('|');
};

const getProjectLabel = (projects: Project[], projectId: string): string => {
  return projects.find((project) => project.id === projectId)?.name ?? projectId;
};

const formatTime = (timestamp: number): string => {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

export default function App() {
  const [uiState, setUiState] = useState<UiState>({ type: 'pairing' });
  const [ip, setIp] = useState(DEFAULT_IP);
  const [pin, setPin] = useState('');
  const [selectedAgent, setSelectedAgent] = useState<Agent>('gemini');
  const [chatInput, setChatInput] = useState('');
  const [terminalOutput, setTerminalOutput] = useState('');
  const [timelineItems, setTimelineItems] = useState<TimelineItem[]>([]);
  const [sessionStatus, setSessionStatus] = useState<SessionStatus>('not_started');
  const [errorText, setErrorText] = useState('');
  const [isPairing, setIsPairing] = useState(false);
  const [isInitializing, setIsInitializing] = useState(true);
  const [isRememberingDevice, setIsRememberingDevice] = useState(false);
  const [isRefreshingProjects, setIsRefreshingProjects] = useState(false);
  const [isStartingSession, setIsStartingSession] = useState(false);
  const [startingProjectId, setStartingProjectId] = useState<string | null>(null);
  const [deviceId, setDeviceId] = useState('');
  const [isDeviceRemembered, setIsDeviceRemembered] = useState(false);
  const [linkedDevices, setLinkedDevices] = useState<LinkedDevice[]>([]);
  const [connectingDeviceIp, setConnectingDeviceIp] = useState<string | null>(null);
  const [isRememberPromptVisible, setIsRememberPromptVisible] = useState(false);
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<ApprovalAction | null>(null);
  const [isSocketOpen, setIsSocketOpen] = useState(false);
  const [isAgentStreaming, setIsAgentStreaming] = useState(false);
  const [isAwaitingAgent, setIsAwaitingAgent] = useState(false);
  const [lastPrompt, setLastPrompt] = useState('');
  const [isDebugTerminalExpanded, setIsDebugTerminalExpanded] = useState(false);
  const [knownProjects, setKnownProjects] = useState<Project[]>([]);

  const [baseUrl, setBaseUrl] = useState('');
  const [wsBaseUrl, setWsBaseUrl] = useState('');
  const [token, setToken] = useState('');

  const wsRef = useRef<WebSocket | null>(null);
  const timelineRef = useRef<FlatList<TimelineItem> | null>(null);
  const activeAgentItemIdRef = useRef<string | null>(null);
  const activeCommandItemIdRef = useRef<string | null>(null);
  const lastApprovalKeyRef = useRef('');
  const lastCommandKeyRef = useRef('');
  const lastDiffKeyRef = useRef('');
  const lastErrorSnippetRef = useRef('');
  const recentOutputRef = useRef('');
  const terminalOutputRef = useRef('');
  const pendingActionRef = useRef<ApprovalAction | null>(null);
  const sessionStatusRef = useRef<SessionStatus>('not_started');
  const streamIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setSessionStatusValue = (nextStatus: SessionStatus) => {
    sessionStatusRef.current = nextStatus;
    setSessionStatus(nextStatus);
  };

  const closeWebSocketSilently = () => {
    const activeSocket = wsRef.current;
    if (!activeSocket) {
      return;
    }

    activeSocket.onmessage = null;
    activeSocket.onerror = null;
    activeSocket.onclose = null;
    activeSocket.onopen = null;
    activeSocket.close();
    wsRef.current = null;
    setIsSocketOpen(false);
  };

  const clearStreamingTimer = () => {
    if (streamIdleTimerRef.current) {
      clearTimeout(streamIdleTimerRef.current);
      streamIdleTimerRef.current = null;
    }
  };

  const markAgentStreaming = () => {
    setIsAwaitingAgent(false);
    setIsAgentStreaming(true);
    clearStreamingTimer();
    streamIdleTimerRef.current = setTimeout(() => {
      setIsAgentStreaming(false);
      streamIdleTimerRef.current = null;
    }, 1200);
  };

  const resetSessionArtifacts = () => {
    activeAgentItemIdRef.current = null;
    activeCommandItemIdRef.current = null;
    lastApprovalKeyRef.current = '';
    lastCommandKeyRef.current = '';
    lastDiffKeyRef.current = '';
    lastErrorSnippetRef.current = '';
    recentOutputRef.current = '';
    terminalOutputRef.current = '';
    pendingActionRef.current = null;
    setPendingAction(null);
    setTerminalOutput('');
    setTimelineItems([]);
    setChatInput('');
    setIsAwaitingAgent(false);
    setIsAgentStreaming(false);
    setIsDebugTerminalExpanded(false);
    clearStreamingTimer();
  };

  const setPendingActionValue = (action: ApprovalAction | null) => {
    pendingActionRef.current = action;
    setPendingAction(action);
  };

  const appendTimelineItem = (item: TimelineItem) => {
    setTimelineItems((prev) => [...prev, item]);
  };

  const appendResultItem = (text: string) => {
    appendTimelineItem({
      id: createId('result'),
      type: 'result',
      text,
      createdAt: Date.now(),
    });
  };

  const appendErrorItem = (text: string) => {
    appendTimelineItem({
      id: createId('error'),
      type: 'error',
      text,
      createdAt: Date.now(),
    });
  };

  const appendAgentOutput = (chunk: string) => {
    if (!chunk.trim()) {
      return;
    }

    setTimelineItems((prev) => {
      const activeId = activeAgentItemIdRef.current;
      if (activeId) {
        const hasActiveItem = prev.some((item) => item.id === activeId && item.type === 'agent');
        if (hasActiveItem) {
          return prev.map((item) =>
            item.id === activeId && item.type === 'agent'
              ? { ...item, text: `${item.text}${chunk}` }
              : item,
          );
        }
      }

      const item: TimelineItem = {
        id: createId('agent'),
        type: 'agent',
        text: chunk,
        createdAt: Date.now(),
      };
      activeAgentItemIdRef.current = item.id;
      return [...prev, item];
    });
  };

  const updateApprovalStatus = (actionId: string, status: ActionStatus) => {
    const activeAction = pendingActionRef.current;
    if (activeAction?.id === actionId) {
      setPendingActionValue({ ...activeAction, status });
    }

    setTimelineItems((prev) =>
      prev.map((item) =>
        item.type === 'approval' && item.action.id === actionId
          ? { ...item, action: { ...item.action, status } }
          : item,
      ),
    );
  };

  const addOrUpdateCommandItem = (chunk: string) => {
    const command = extractCommand(chunk);
    const status = getCommandStatusFromOutput(chunk);
    const duration = extractDuration(chunk);

    if (command) {
      const key = compactWhitespace(command).toLowerCase();
      if (key !== lastCommandKeyRef.current) {
        const item: TimelineItem = {
          id: createId('command'),
          type: 'command',
          command,
          status: status ?? 'running',
          output: '',
          duration,
          expanded: false,
          createdAt: Date.now(),
        };
        lastCommandKeyRef.current = key;
        activeCommandItemIdRef.current = item.id;
        setTimelineItems((prev) => [...prev, item]);
      }
    }

    const activeCommandId = activeCommandItemIdRef.current;
    if (!activeCommandId) {
      return;
    }

    setTimelineItems((prev) =>
      prev.map((item) => {
        if (item.id !== activeCommandId || item.type !== 'command') {
          return item;
        }

        const nextStatus = status ?? item.status;
        return {
          ...item,
          status: nextStatus,
          output: getTail(`${item.output}${chunk}`, 8000),
          error: nextStatus === 'failed' ? extractErrorSnippet(chunk) ?? item.error : item.error,
          duration: duration ?? item.duration,
        };
      }),
    );

    if (status === 'success' || status === 'failed') {
      activeCommandItemIdRef.current = null;
    }
  };

  const addOrUpdateDiffItem = (recentOutput: string) => {
    const files = parseDiffFiles(recentOutput);
    if (files.length === 0) {
      return;
    }

    const key = makeDiffKey(files);
    if (key === lastDiffKeyRef.current) {
      return;
    }
    lastDiffKeyRef.current = key;

    setTimelineItems((prev) => {
      const lastDiffIndex = [...prev].reverse().findIndex((item) => item.type === 'diff');
      if (lastDiffIndex >= 0) {
        const index = prev.length - 1 - lastDiffIndex;
        const existing = prev[index];
        if (existing.type === 'diff') {
          const next = [...prev];
          next[index] = {
            ...existing,
            files: files.map((file, fileIndex) => ({
              ...file,
              expanded: existing.files[fileIndex]?.expanded ?? file.expanded,
            })),
          };
          return next;
        }
      }

      return [
        ...prev,
        {
          id: createId('diff'),
          type: 'diff',
          files,
          expanded: false,
          createdAt: Date.now(),
        },
      ];
    });
  };

  const ingestStructuredTerminalOutput = (chunk: string) => {
    recentOutputRef.current = getTail(`${recentOutputRef.current}${chunk}`, MAX_RECENT_OUTPUT_CHARS);
    const recentOutput = recentOutputRef.current;
    const lowerChunk = chunk.toLowerCase();

    addOrUpdateCommandItem(chunk);
    addOrUpdateDiffItem(recentOutput);

    const errorSnippet = extractErrorSnippet(chunk);
    if (errorSnippet && errorSnippet !== lastErrorSnippetRef.current) {
      lastErrorSnippetRef.current = errorSnippet;
      appendErrorItem(errorSnippet);
    }

    const activeAction = pendingActionRef.current;
    if (activeAction?.status === 'pending') {
      if (/timed out|timeout|expired/.test(lowerChunk)) {
        updateApprovalStatus(activeAction.id, 'timeout');
        setSessionStatusValue('error');
        appendErrorItem(`${activeAction.title} timed out.`);
        return;
      }

      if (/rejected|denied|cancelled|canceled|not approved/.test(lowerChunk)) {
        updateApprovalStatus(activeAction.id, 'rejected');
        setSessionStatusValue('running');
        return;
      }
    }

    const approval = detectApprovalAction(recentOutput);
    if (!approval) {
      return;
    }

    const key = `${approval.category}:${compactWhitespace(approval.message).slice(-420)}`;
    if (key === lastApprovalKeyRef.current) {
      return;
    }

    lastApprovalKeyRef.current = key;
    setPendingActionValue(approval);
    setSessionStatusValue('waiting_user');
    activeAgentItemIdRef.current = null;
    appendTimelineItem({
      id: approval.id,
      type: 'approval',
      action: approval,
      createdAt: Date.now(),
    });
  };

  const ensureDeviceIdentity = async (): Promise<string> => {
    const existingDeviceId = await AsyncStorage.getItem(STORAGE_DEVICE_ID_KEY);
    if (existingDeviceId && existingDeviceId.trim().length > 0) {
      const normalizedExisting = existingDeviceId.trim();
      setDeviceId(normalizedExisting);
      return normalizedExisting;
    }

    const createdDeviceId = generateDeviceId();
    await AsyncStorage.setItem(STORAGE_DEVICE_ID_KEY, createdDeviceId);
    setDeviceId(createdDeviceId);
    return createdDeviceId;
  };

  const loadLinkedDevices = async (): Promise<LinkedDevice[]> => {
    const raw = await AsyncStorage.getItem(STORAGE_LINK_HISTORY_KEY);
    return parseLinkedDevices(raw);
  };

  const saveLinkedDevices = async (devices: LinkedDevice[]) => {
    setLinkedDevices(devices);
    await AsyncStorage.setItem(STORAGE_LINK_HISTORY_KEY, JSON.stringify(devices));
  };

  const upsertLinkedDevice = async (nextAddress: string, remembered: boolean): Promise<LinkedDevice[]> => {
    const normalizedAddress = normalizeServerAddress(nextAddress);
    if (!normalizedAddress) {
      return linkedDevices;
    }

    const current = await loadLinkedDevices();
    const updated = mergeLinkedDevices(current, {
      address: normalizedAddress,
      remembered,
      lastLinkedAt: Date.now(),
    });
    await saveLinkedDevices(updated);
    return updated;
  };

  const readErrorMessage = async (response: Response, fallbackMessage: string): Promise<string> => {
    try {
      const payload = (await response.json()) as { error?: string };
      return payload.error || fallbackMessage;
    } catch {
      return fallbackMessage;
    }
  };

  const fetchProjects = async (nextBaseUrl: string, nextToken: string): Promise<Project[]> => {
    const response = await fetch(`${nextBaseUrl}/api/projects`, {
      headers: {
        Authorization: `Bearer ${nextToken}`,
      },
    });
    if (!response.ok) {
      const message = await readErrorMessage(response, 'Failed to get projects');
      throw new ApiRequestError(message, response.status);
    }
    const data = (await response.json()) as ProjectsResponse;
    return data.projects ?? [];
  };

  const completeLogin = async (
    nextBaseUrl: string,
    nextToken: string,
    nextIp: string,
    remembered: boolean,
  ) => {
    const projects = await fetchProjects(nextBaseUrl, nextToken);
    const nextWsBaseUrl = toWsUrl(nextBaseUrl);
    setBaseUrl(nextBaseUrl);
    setWsBaseUrl(nextWsBaseUrl);
    setToken(nextToken);
    setIp(nextIp);
    setPin('');
    setUiState({ type: 'projects', projects });
    setKnownProjects(projects);
    setSessionStatusValue('not_started');
    setIsDeviceRemembered(remembered);
    setErrorText('');
    resetSessionArtifacts();
    await AsyncStorage.setItem(STORAGE_LAST_IP_KEY, nextIp);
    await AsyncStorage.setItem(STORAGE_REMEMBERED_KEY, remembered ? '1' : '0');
    await upsertLinkedDevice(nextIp, remembered);
  };

  const loginWithRememberedDevice = async (targetAddress: string): Promise<boolean> => {
    const normalizedAddress = normalizeServerAddress(targetAddress);
    if (!normalizedAddress) {
      setErrorText('Invalid saved server address');
      return false;
    }

    setErrorText('');
    setIsPairing(true);
    setConnectingDeviceIp(normalizedAddress);

    try {
      const currentDeviceId = deviceId || (await ensureDeviceIdentity());
      const nextBaseUrl = buildBaseUrl(normalizedAddress);
      const pairResponse = await fetch(`${nextBaseUrl}/api/pair/remembered`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: currentDeviceId }),
      });

      if (!pairResponse.ok) {
        await upsertLinkedDevice(normalizedAddress, false);
        await AsyncStorage.setItem(STORAGE_REMEMBERED_KEY, '0');
        await AsyncStorage.setItem(STORAGE_LAST_IP_KEY, normalizedAddress);
        setIsDeviceRemembered(false);
        setIp(normalizedAddress);
        setPin('');
        setErrorText('Saved device login failed. Enter PIN to pair.');
        return false;
      }

      const pairData = (await pairResponse.json()) as PairResponse;
      if (!pairData.token) {
        throw new Error('No token returned');
      }

      await completeLogin(nextBaseUrl, pairData.token, normalizedAddress, true);
      return true;
    } catch (error) {
      const typedError = toApiRequestError(error);
      setIp(normalizedAddress);
      setPin('');
      setErrorText(typedError.message);
      return false;
    } finally {
      setIsPairing(false);
      setConnectingDeviceIp(null);
    }
  };

  useEffect(() => {
    let cancelled = false;

    const initialize = async () => {
      try {
        const [[, savedIp], [, rememberedFlag], [, savedHistoryRaw]] = await AsyncStorage.multiGet([
          STORAGE_LAST_IP_KEY,
          STORAGE_REMEMBERED_KEY,
          STORAGE_LINK_HISTORY_KEY,
        ]);

        const savedHistory = parseLinkedDevices(savedHistoryRaw);
        const remembered = rememberedFlag === '1';
        const normalizedIp = savedIp && savedIp.trim().length > 0 ? normalizeServerAddress(savedIp) : '';
        const hasLegacyIp = normalizedIp.length > 0;
        let history = savedHistory;
        if (hasLegacyIp) {
          history = mergeLinkedDevices(history, {
            address: normalizedIp,
            remembered,
            lastLinkedAt: Date.now(),
          });
          await AsyncStorage.setItem(STORAGE_LINK_HISTORY_KEY, JSON.stringify(history));
        }

        if (!cancelled) {
          setLinkedDevices(history);
        }

        await ensureDeviceIdentity();
        const rememberedDevice = history.find((item) => item.remembered);
        const fallbackIp = rememberedDevice?.address ?? history[0]?.address ?? DEFAULT_IP;
        if (!cancelled) {
          setIp(fallbackIp);
          setIsDeviceRemembered(rememberedDevice !== undefined);
          if (!rememberedDevice && history.length > 0) {
            setErrorText(`Enter PIN to connect to ${fallbackIp}.`);
          }
        }

        if (!cancelled && rememberedDevice) {
          await loginWithRememberedDevice(rememberedDevice.address);
        }
      } catch {
        if (!cancelled) {
          setErrorText('Failed to initialize saved connection');
        }
      } finally {
        if (!cancelled) {
          setIsInitializing(false);
        }
      }
    };

    initialize();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      closeWebSocketSilently();
      clearStreamingTimer();
    };
  }, []);

  const returnToPairing = (message: string) => {
    closeWebSocketSilently();
    resetSessionArtifacts();
    setBaseUrl('');
    setWsBaseUrl('');
    setToken('');
    setPin('');
    setPendingProjectId(null);
    setIsRememberPromptVisible(false);
    setConnectingDeviceIp(null);
    setUiState({ type: 'pairing' });
    setSessionStatusValue('not_started');
    setErrorText(message);
    setIsRefreshingProjects(false);
    setIsPairing(false);
    setIsRememberingDevice(false);
    setIsStartingSession(false);
    setStartingProjectId(null);
  };

  const pair = async () => {
    if (isInitializing) {
      return;
    }

    const trimmedIp = ip.trim();
    const trimmedPin = pin.trim();

    const normalizedAddress = normalizeServerAddress(trimmedIp);
    if (!normalizedAddress) {
      setErrorText('Enter a server address, e.g. 192.168.1.100 or https://your-ngrok-url.ngrok-free.app');
      return;
    }

    if (!/^\d{6}$/.test(trimmedPin)) {
      setErrorText('Enter the 6-digit PIN from bridge-server');
      return;
    }

    const nextBaseUrl = buildBaseUrl(normalizedAddress);
    setErrorText('');
    setIsPairing(true);

    try {
      await ensureDeviceIdentity();
      const pairResponse = await fetch(`${nextBaseUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: trimmedPin }),
      });

      if (!pairResponse.ok) {
        const message = await readErrorMessage(pairResponse, 'Failed to pair');
        throw new ApiRequestError(message, pairResponse.status);
      }

      const pairData = (await pairResponse.json()) as PairResponse;
      if (!pairData.token) {
        throw new Error('No token returned');
      }

      await completeLogin(nextBaseUrl, pairData.token, normalizedAddress, false);
    } catch (error) {
      const typedError = toApiRequestError(error);
      setErrorText(typedError.message);
    } finally {
      setIsPairing(false);
    }
  };

  const usePastLinkedDevice = async (linkedDevice: LinkedDevice) => {
    setIp(linkedDevice.address);
    if (linkedDevice.remembered) {
      await loginWithRememberedDevice(linkedDevice.address);
      return;
    }

    await upsertLinkedDevice(linkedDevice.address, false);
    await AsyncStorage.setItem(STORAGE_LAST_IP_KEY, linkedDevice.address);
    await AsyncStorage.setItem(STORAGE_REMEMBERED_KEY, '0');
    setIsDeviceRemembered(false);
    setPin('');
    setErrorText(`Selected ${linkedDevice.address}. Enter PIN to continue.`);
  };

  const connectWebSocket = (sessionId: string, nextWsBaseUrl: string, nextToken: string) => {
    closeWebSocketSilently();

    const ws = new WebSocket(
      `${nextWsBaseUrl}/ws/sessions/${sessionId}?token=${encodeURIComponent(nextToken)}`,
    );

    ws.onopen = () => {
      if (wsRef.current !== ws) {
        return;
      }
      setIsSocketOpen(true);
      setSessionStatusValue('running');
    };

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') {
        return;
      }

      const cleanedChunk = sanitizeTerminalChunk(event.data);
      if (cleanedChunk.length === 0) {
        return;
      }

      terminalOutputRef.current = getTail(`${terminalOutputRef.current}${cleanedChunk}`, 120000);
      setTerminalOutput(terminalOutputRef.current);
      markAgentStreaming();
      appendAgentOutput(cleanedChunk);
      ingestStructuredTerminalOutput(cleanedChunk);
    };

    ws.onclose = (event) => {
      if (wsRef.current !== ws) {
        return;
      }
      wsRef.current = null;
      setIsSocketOpen(false);
      setIsAwaitingAgent(false);
      clearStreamingTimer();

      if (event.code === 4001) {
        returnToPairing('Disconnected from server or token expired. Please pair again.');
        return;
      }

      if (sessionStatusRef.current !== 'ended' && sessionStatusRef.current !== 'error') {
        setSessionStatusValue('ended');
        appendResultItem('Session ended.');
      }
    };

    ws.onerror = () => {
      if (wsRef.current !== ws) {
        return;
      }
      setIsSocketOpen(false);
      setIsAwaitingAgent(false);
      setSessionStatusValue('error');
      setErrorText('Lost connection to session.');
      appendErrorItem('Lost connection to session. Retry or start a new session.');
    };

    wsRef.current = ws;
  };

  const startSession = async (projectId: string, agent: Agent = selectedAgent) => {
    if (!baseUrl || !wsBaseUrl || !token) {
      setErrorText('Not paired');
      return;
    }

    setErrorText('');
    setIsStartingSession(true);
    setStartingProjectId(projectId);
    setSessionStatusValue('starting');

    try {
      const response = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ projectId, agent }),
      });

      if (!response.ok) {
        const message = await readErrorMessage(response, 'Failed to start session');
        throw new ApiRequestError(message, response.status);
      }

      const data = (await response.json()) as StartSessionResponse;
      if (!data.sessionId) {
        throw new Error('Start session failed: server did not return sessionId.');
      }

      resetSessionArtifacts();
      setUiState({
        type: 'chat',
        projectId,
        sessionId: data.sessionId,
        agent,
      });
      appendResultItem(`${AGENT_LABELS[agent]} session started.`);
      connectWebSocket(data.sessionId, wsBaseUrl, token);
    } catch (error) {
      const typedError = toApiRequestError(error);
      if (shouldReturnToPairing(typedError)) {
        returnToPairing('Disconnected from server or token expired. Please pair again.');
        return;
      }
      setSessionStatusValue('error');
      setErrorText(typedError.message);
    } finally {
      setIsStartingSession(false);
      setStartingProjectId(null);
    }
  };

  const refreshProjects = async () => {
    if (!baseUrl || !token || uiState.type !== 'projects') {
      setErrorText('Not paired');
      return;
    }

    setErrorText('');
    setIsRefreshingProjects(true);

    try {
      const projects = await fetchProjects(baseUrl, token);
      setUiState({ type: 'projects', projects });
      setKnownProjects(projects);
    } catch (error) {
      const typedError = toApiRequestError(error);
      if (shouldReturnToPairing(typedError)) {
        returnToPairing('Disconnected from server or token expired. Please pair again.');
        return;
      }
      setErrorText(typedError.message);
    } finally {
      setIsRefreshingProjects(false);
    }
  };

  const rememberDeviceOnServer = async (): Promise<boolean> => {
    if (!baseUrl || !token || uiState.type !== 'projects') {
      setErrorText('Not paired');
      return false;
    }

    setErrorText('');
    setIsRememberingDevice(true);

    try {
      const currentDeviceId = deviceId || (await ensureDeviceIdentity());
      const response = await fetch(`${baseUrl}/api/device/remember`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ deviceId: currentDeviceId }),
      });

      if (!response.ok) {
        const message = await readErrorMessage(response, 'Failed to remember this device');
        throw new ApiRequestError(message, response.status);
      }

      await AsyncStorage.setItem(STORAGE_REMEMBERED_KEY, '1');
      await AsyncStorage.setItem(STORAGE_LAST_IP_KEY, normalizeServerAddress(ip.trim()));
      setIsDeviceRemembered(true);
      await upsertLinkedDevice(ip.trim(), true);
      return true;
    } catch (error) {
      const typedError = toApiRequestError(error);
      if (shouldReturnToPairing(typedError)) {
        returnToPairing('Disconnected from server or token expired. Please pair again.');
        return false;
      }
      setErrorText(typedError.message);
      return false;
    } finally {
      setIsRememberingDevice(false);
    }
  };

  const startSessionWithRememberPrompt = (projectId: string) => {
    if (isDeviceRemembered) {
      void startSession(projectId);
      return;
    }

    setPendingProjectId(projectId);
    setIsRememberPromptVisible(true);
  };

  const continueToPendingProject = async (rememberDevice: boolean) => {
    if (!pendingProjectId) {
      setIsRememberPromptVisible(false);
      return;
    }

    if (rememberDevice) {
      const remembered = await rememberDeviceOnServer();
      if (!remembered) {
        return;
      }
    }

    const projectId = pendingProjectId;
    setPendingProjectId(null);
    setIsRememberPromptVisible(false);
    void startSession(projectId);
  };

  const stopActiveSession = async (returnToProjects: boolean) => {
    if (uiState.type !== 'chat') {
      return;
    }

    setErrorText('');

    try {
      if (baseUrl && token && sessionStatusRef.current !== 'ended') {
        const response = await fetch(`${baseUrl}/api/sessions/${uiState.sessionId}/stop`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });

        if (!response.ok) {
          const message = await readErrorMessage(response, 'Failed to stop session');
          throw new ApiRequestError(message, response.status);
        }
      }

      closeWebSocketSilently();
      setSessionStatusValue('ended');
      setIsAwaitingAgent(false);
      appendResultItem('Session stopped.');

      if (returnToProjects) {
        const projects = await fetchProjects(baseUrl, token);
        setKnownProjects(projects);
        resetSessionArtifacts();
        setUiState({ type: 'projects', projects });
        setSessionStatusValue('not_started');
      }
    } catch (error) {
      const typedError = toApiRequestError(error);
      if (shouldReturnToPairing(typedError)) {
        returnToPairing('Disconnected from server or token expired. Please pair again.');
        return;
      }
      setSessionStatusValue('error');
      setErrorText(typedError.message);
      appendErrorItem(typedError.message);
    }
  };

  const goBackToLinkingPage = async () => {
    if (uiState.type === 'chat' && baseUrl && token && sessionStatusRef.current !== 'ended') {
      try {
        await fetch(`${baseUrl}/api/sessions/${uiState.sessionId}/stop`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });
      } catch {
        // Ignore stop errors when user explicitly leaves this screen.
      }
    }

    returnToPairing('');
  };

  const restartCurrentSession = async () => {
    if (uiState.type !== 'chat') {
      return;
    }

    const { projectId, agent } = uiState;
    if (sessionStatusRef.current !== 'ended') {
      try {
        await fetch(`${baseUrl}/api/sessions/${uiState.sessionId}/stop`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });
      } catch {
        // A restart can proceed even if the old PTY is already gone.
      }
    }

    closeWebSocketSilently();
    await startSession(projectId, agent);
  };

  const sendRawToPty = (raw: string): boolean => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setSessionStatusValue('error');
      setErrorText('Disconnected from session.');
      appendErrorItem('Disconnected from session. Retry or start a new session.');
      return false;
    }

    wsRef.current.send(raw);
    return true;
  };

  const sendMessageText = (text: string, source: 'send' | 'retry') => {
    const prepared = sanitizeOutgoingMessage(text).trim();
    if (!prepared) {
      return;
    }

    if (!sendRawToPty(`${prepared}\r\n`)) {
      return;
    }

    activeAgentItemIdRef.current = null;
    setLastPrompt(prepared);
    setIsAwaitingAgent(true);
    setSessionStatusValue('running');
    appendTimelineItem({
      id: createId('user'),
      type: 'user',
      text: source === 'retry' ? `Retry: ${prepared}` : prepared,
      createdAt: Date.now(),
    });

    const activeAction = pendingActionRef.current;
    if (activeAction?.status === 'pending' && activeAction.category === 'question') {
      updateApprovalStatus(activeAction.id, 'answered');
      setPendingActionValue(null);
    }
  };

  const sendMessage = () => {
    sendMessageText(chatInput, 'send');
    setChatInput('');
  };

  const retryLastPrompt = () => {
    if (lastPrompt && isSocketOpen) {
      sendMessageText(lastPrompt, 'retry');
      return;
    }

    if (uiState.type === 'chat') {
      void restartCurrentSession();
    }
  };

  const cancelCurrentTask = () => {
    if (!sendRawToPty('\u0003')) {
      return;
    }

    setIsAwaitingAgent(false);
    setSessionStatusValue('running');
    appendResultItem('Cancel requested.');
  };

  const respondToApproval = (action: ApprovalAction, response: string, status: ActionStatus) => {
    if (!sendRawToPty(response)) {
      return;
    }

    updateApprovalStatus(action.id, status);
    setPendingActionValue(null);
    setSessionStatusValue('running');
    activeAgentItemIdRef.current = null;
  };

  const approveAction = (action: ApprovalAction) => {
    respondToApproval(action, 'y\r\n', 'approved');
  };

  const rejectAction = (action: ApprovalAction) => {
    respondToApproval(action, 'n\r\n', 'rejected');
  };

  const continueAction = (action: ApprovalAction) => {
    respondToApproval(action, '\r\n', 'approved');
  };

  const cancelAction = (action: ApprovalAction) => {
    respondToApproval(action, '\u0003', 'rejected');
  };

  const chooseOption = (action: ApprovalAction, option: ApprovalOption) => {
    respondToApproval(action, `${option.value}\r\n`, 'approved');
  };

  const toggleTimelineItemExpanded = (itemId: string) => {
    setTimelineItems((prev) =>
      prev.map((item) => {
        if (item.id !== itemId) {
          return item;
        }
        if (item.type === 'command' || item.type === 'diff') {
          return { ...item, expanded: !item.expanded };
        }
        return item;
      }),
    );
  };

  const toggleDiffFileExpanded = (itemId: string, fileId: string) => {
    setTimelineItems((prev) =>
      prev.map((item) => {
        if (item.id !== itemId || item.type !== 'diff') {
          return item;
        }
        return {
          ...item,
          files: item.files.map((file) =>
            file.id === fileId ? { ...file, expanded: !file.expanded } : file,
          ),
        };
      }),
    );
  };

  const renderTimelineItem = ({ item }: { item: TimelineItem }) => {
    switch (item.type) {
      case 'user':
      case 'agent':
      case 'result':
      case 'error':
        return (
          <MessageTimelineItem
            item={item}
            onRetry={item.type === 'error' ? retryLastPrompt : undefined}
          />
        );
      case 'approval':
        return (
          <ApprovalTimelineItem
            item={item}
            onApprove={approveAction}
            onReject={rejectAction}
            onContinue={continueAction}
            onCancel={cancelAction}
            onChooseOption={chooseOption}
          />
        );
      case 'command':
        return (
          <CommandTimelineItem
            item={item}
            onToggleExpanded={() => toggleTimelineItemExpanded(item.id)}
          />
        );
      case 'diff':
        return (
          <DiffTimelineItem
            item={item}
            onToggleExpanded={() => toggleTimelineItemExpanded(item.id)}
            onToggleFileExpanded={(fileId) => toggleDiffFileExpanded(item.id, fileId)}
          />
        );
    }
  };

  const activeProjectName =
    uiState.type === 'chat' ? getProjectLabel(knownProjects, uiState.projectId) : undefined;
  const canSendMessage =
    uiState.type === 'chat' &&
    isSocketOpen &&
    sessionStatus !== 'ended' &&
    sessionStatus !== 'starting' &&
    chatInput.trim().length > 0;

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="dark" />
      <KeyboardAvoidingView
        style={styles.keyboardAvoidingView}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 20}
      >
        {uiState.type === 'pairing' ? (
          <View style={styles.centeredContainer}>
            <Text style={styles.screenTitle}>Connect</Text>
            {isInitializing ? (
              <View style={styles.initializingContainer}>
                <ActivityIndicator size="large" color="#111827" />
                <Text style={styles.initializingText}>Checking saved device login...</Text>
              </View>
            ) : (
              <>
                <TextInput
                  value={ip}
                  onChangeText={setIp}
                  placeholder="Server address or ngrok URL"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.input}
                />
                <TextInput
                  value={pin}
                  onChangeText={setPin}
                  placeholder="6-digit PIN"
                  keyboardType="number-pad"
                  style={styles.input}
                />
                <Pressable
                  style={[styles.primaryButton, isPairing ? styles.primaryButtonDisabled : null]}
                  onPress={pair}
                  disabled={isPairing}
                >
                  {isPairing ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={styles.primaryButtonText}>Pair</Text>
                  )}
                </Pressable>

                {linkedDevices.length > 0 ? (
                  <View style={styles.pastDevicesSection}>
                    <Text style={styles.sectionLabel}>Past linked devices</Text>
                    {linkedDevices.map((linkedDevice) => (
                      <Pressable
                        key={linkedDevice.address}
                        style={styles.pastDeviceItem}
                        onPress={() => {
                          void usePastLinkedDevice(linkedDevice);
                        }}
                        disabled={isPairing}
                      >
                        <View style={styles.pastDeviceTextWrap}>
                          <Text style={styles.pastDeviceIp}>{linkedDevice.address}</Text>
                          <Text style={styles.pastDeviceMeta}>
                            {linkedDevice.remembered ? 'Remembered' : 'PIN required'}
                          </Text>
                        </View>
                        {connectingDeviceIp === linkedDevice.address ? (
                          <ActivityIndicator color="#111827" />
                        ) : null}
                      </Pressable>
                    ))}
                  </View>
                ) : null}
              </>
            )}
            {errorText ? <Text style={styles.inlineErrorText}>{errorText}</Text> : null}
          </View>
        ) : null}

        {uiState.type === 'projects' ? (
          <View style={styles.pageContainer}>
            <View style={styles.workspaceHeader}>
              <View style={styles.workspaceTitleBlock}>
                <Text style={styles.workspaceTitle}>Agent Workspace</Text>
                <StatusPill status={sessionStatus} />
              </View>
              <View style={styles.headerActionRow}>
                <Pressable
                  style={[styles.secondaryButton, isRefreshingProjects ? styles.buttonDisabled : null]}
                  onPress={refreshProjects}
                  disabled={isRefreshingProjects}
                >
                  {isRefreshingProjects ? (
                    <ActivityIndicator color="#111827" />
                  ) : (
                    <Text style={styles.secondaryButtonText}>Refresh</Text>
                  )}
                </Pressable>
                <Pressable style={styles.secondaryButton} onPress={goBackToLinkingPage}>
                  <Text style={styles.secondaryButtonText}>Link</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.workspaceControls}>
              <Text style={styles.sectionLabel}>Agent</Text>
              <AgentSelector selectedAgent={selectedAgent} onSelectAgent={setSelectedAgent} />
            </View>

            {errorText ? (
              <View style={styles.errorBanner}>
                <Text style={styles.errorBannerText}>{errorText}</Text>
              </View>
            ) : null}

            <FlatList
              data={uiState.projects}
              keyExtractor={(item) => item.id}
              contentContainerStyle={styles.projectsListContent}
              ListEmptyComponent={
                <View style={styles.emptyState}>
                  <Text style={styles.emptyStateTitle}>No projects available</Text>
                  <Text style={styles.emptyStateText}>Refresh after configuring bridge-server projects.</Text>
                </View>
              }
              renderItem={({ item }) => {
                const isStartingThisProject = isStartingSession && startingProjectId === item.id;
                return (
                  <Pressable
                    style={[styles.projectCard, isStartingSession ? styles.cardDisabled : null]}
                    onPress={() => startSessionWithRememberPrompt(item.id)}
                    disabled={isStartingSession}
                  >
                    <View style={styles.projectCardBody}>
                      <Text style={styles.projectTitle}>{item.name}</Text>
                      <Text style={styles.projectPath}>{item.path}</Text>
                    </View>
                    <View style={styles.projectCardAction}>
                      {isStartingThisProject ? (
                        <ActivityIndicator color="#fff" />
                      ) : (
                        <Text style={styles.projectCardActionText}>Start</Text>
                      )}
                    </View>
                  </Pressable>
                );
              }}
            />
          </View>
        ) : null}

        {uiState.type === 'chat' ? (
          <View style={styles.chatContainer}>
            <View style={styles.chatHeader}>
              <View style={styles.chatHeaderTop}>
                <View style={styles.chatTitleBlock}>
                  <Text style={styles.chatTitle}>{AGENT_LABELS[uiState.agent]}</Text>
                  <Text style={styles.chatSubtitle}>{activeProjectName ?? uiState.projectId}</Text>
                </View>
                <StatusPill status={sessionStatus} />
              </View>
              <View style={styles.chatHeaderActions}>
                <Pressable style={styles.secondaryButton} onPress={() => void stopActiveSession(true)}>
                  <Text style={styles.secondaryButtonText}>Sessions</Text>
                </Pressable>
                <Pressable style={styles.secondaryButton} onPress={() => void restartCurrentSession()}>
                  <Text style={styles.secondaryButtonText}>Restart</Text>
                </Pressable>
                <Pressable
                  style={[styles.dangerOutlineButton, sessionStatus === 'ended' ? styles.buttonDisabled : null]}
                  onPress={() => void stopActiveSession(false)}
                  disabled={sessionStatus === 'ended'}
                >
                  <Text style={styles.dangerOutlineButtonText}>Stop</Text>
                </Pressable>
              </View>
            </View>

            <FlatList
              ref={timelineRef}
              data={timelineItems}
              keyExtractor={(item) => item.id}
              renderItem={renderTimelineItem}
              contentContainerStyle={styles.timelineContent}
              onContentSizeChange={() => timelineRef.current?.scrollToEnd({ animated: true })}
              ListEmptyComponent={
                <View style={styles.emptyState}>
                  <Text style={styles.emptyStateTitle}>Ready</Text>
                  <Text style={styles.emptyStateText}>Send a prompt to start this task.</Text>
                </View>
              }
              ListFooterComponent={
                <DebugTerminal
                  output={terminalOutput}
                  expanded={isDebugTerminalExpanded}
                  onToggle={() => setIsDebugTerminalExpanded((prev) => !prev)}
                />
              }
            />

            {(isAwaitingAgent || isAgentStreaming) && sessionStatus !== 'waiting_user' ? (
              <View style={styles.typingRow}>
                <ActivityIndicator size="small" color="#2563eb" />
                <Text style={styles.typingText}>
                  {isAwaitingAgent ? 'Waiting for response...' : 'Streaming response...'}
                </Text>
              </View>
            ) : null}

            {pendingAction?.status === 'pending' ? (
              <View style={styles.stickyActionPanel}>
                <Text style={styles.stickyActionTitle}>{pendingAction.title}</Text>
                <Text style={styles.stickyActionBody} numberOfLines={3}>
                  {pendingAction.message}
                </Text>
                <ApprovalButtons
                  action={pendingAction}
                  onApprove={approveAction}
                  onReject={rejectAction}
                  onContinue={continueAction}
                  onCancel={cancelAction}
                  onChooseOption={chooseOption}
                />
              </View>
            ) : null}

            {errorText ? (
              <View style={styles.chatErrorBar}>
                <Text style={styles.chatErrorText}>{errorText}</Text>
                <Pressable
                  style={[styles.retryInlineButton, !lastPrompt && sessionStatus !== 'error' ? styles.buttonDisabled : null]}
                  onPress={retryLastPrompt}
                  disabled={!lastPrompt && sessionStatus !== 'error'}
                >
                  <Text style={styles.retryInlineButtonText}>Retry</Text>
                </Pressable>
              </View>
            ) : null}

            <View style={styles.composer}>
              <TextInput
                value={chatInput}
                onChangeText={setChatInput}
                placeholder={
                  pendingAction?.category === 'question'
                    ? 'Answer the question...'
                    : 'Prompt or instruction...'
                }
                style={styles.messageInput}
                multiline
                textAlignVertical="top"
                autoCorrect
              />
              <View style={styles.composerActions}>
                <Pressable
                  style={[
                    styles.iconTextButton,
                    sessionStatus === 'ended' || !isSocketOpen ? styles.buttonDisabled : null,
                  ]}
                  onPress={cancelCurrentTask}
                  disabled={sessionStatus === 'ended' || !isSocketOpen}
                >
                  <Text style={styles.iconTextButtonText}>Cancel</Text>
                </Pressable>
                <Pressable
                  style={[styles.sendButton, !canSendMessage ? styles.buttonDisabled : null]}
                  onPress={sendMessage}
                  disabled={!canSendMessage}
                >
                  <Text style={styles.sendButtonText}>Send</Text>
                </Pressable>
              </View>
            </View>
          </View>
        ) : null}

        <Modal
          visible={isRememberPromptVisible}
          transparent
          animationType="fade"
          onRequestClose={() => {
            setPendingProjectId(null);
            setIsRememberPromptVisible(false);
          }}
        >
          <View style={styles.modalBackdrop}>
            <View style={styles.modalCard}>
              <Text style={styles.modalTitle}>Remember this device?</Text>
              <Text style={styles.modalBody}>
                Save this phone so future sessions can start without entering the PIN.
              </Text>
              <View style={styles.modalActions}>
                <Pressable
                  style={styles.modalSecondaryButton}
                  onPress={() => continueToPendingProject(false)}
                  disabled={isRememberingDevice}
                >
                  <Text style={styles.modalSecondaryButtonText}>Continue once</Text>
                </Pressable>
                <Pressable
                  style={[styles.modalPrimaryButton, isRememberingDevice ? styles.buttonDisabled : null]}
                  onPress={() => continueToPendingProject(true)}
                  disabled={isRememberingDevice}
                >
                  {isRememberingDevice ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={styles.modalPrimaryButtonText}>Remember</Text>
                  )}
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function StatusPill({ status }: { status: SessionStatus }) {
  const meta = SESSION_STATUS_META[status];
  return (
    <View style={[styles.statusPill, { backgroundColor: meta.background }]}>
      {status === 'starting' ? <ActivityIndicator size="small" color={meta.color} /> : null}
      <Text style={[styles.statusPillText, { color: meta.color }]}>{meta.label}</Text>
    </View>
  );
}

function AgentSelector({
  selectedAgent,
  onSelectAgent,
}: {
  selectedAgent: Agent;
  onSelectAgent: (agent: Agent) => void;
}) {
  return (
    <View style={styles.agentSegment}>
      {(['gemini', 'codex'] as Agent[]).map((agent) => {
        const isSelected = selectedAgent === agent;
        return (
          <Pressable
            key={agent}
            style={[styles.agentSegmentButton, isSelected ? styles.agentSegmentButtonActive : null]}
            onPress={() => onSelectAgent(agent)}
          >
            <Text
              style={[
                styles.agentSegmentButtonText,
                isSelected ? styles.agentSegmentButtonTextActive : null,
              ]}
            >
              {AGENT_LABELS[agent]}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function MessageTimelineItem({
  item,
  onRetry,
}: {
  item: Extract<TimelineItem, { type: 'user' | 'agent' | 'result' | 'error' }>;
  onRetry?: () => void;
}) {
  const isUser = item.type === 'user';
  const isError = item.type === 'error';
  const isResult = item.type === 'result';
  const label = isUser ? 'You' : isError ? 'Error' : isResult ? 'Result' : 'Agent';

  return (
    <View
      style={[
        styles.timelineMessage,
        isUser ? styles.timelineMessageUser : null,
        isError ? styles.timelineMessageError : null,
        isResult ? styles.timelineMessageResult : null,
      ]}
    >
      <View style={styles.timelineMetaRow}>
        <Text style={styles.timelineLabel}>{label}</Text>
        <Text style={styles.timelineTime}>{formatTime(item.createdAt)}</Text>
      </View>
      <Text selectable style={[styles.timelineText, isUser ? styles.timelineTextUser : null]}>
        {item.text}
      </Text>
      {isError && onRetry ? (
        <Pressable style={styles.retryButton} onPress={onRetry}>
          <Text style={styles.retryButtonText}>Retry</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function ApprovalTimelineItem({
  item,
  onApprove,
  onReject,
  onContinue,
  onCancel,
  onChooseOption,
}: {
  item: Extract<TimelineItem, { type: 'approval' }>;
  onApprove: (action: ApprovalAction) => void;
  onReject: (action: ApprovalAction) => void;
  onContinue: (action: ApprovalAction) => void;
  onCancel: (action: ApprovalAction) => void;
  onChooseOption: (action: ApprovalAction, option: ApprovalOption) => void;
}) {
  const { action } = item;
  return (
    <View style={styles.approvalCard}>
      <View style={styles.timelineMetaRow}>
        <Text style={styles.approvalLabel}>{action.title}</Text>
        <Text style={styles.timelineTime}>{formatTime(item.createdAt)}</Text>
      </View>
      <Text selectable style={styles.approvalMessage}>
        {action.message}
      </Text>
      <Text style={[styles.actionStatus, styles[`actionStatus_${action.status}`]]}>
        {action.status}
      </Text>
      {action.status === 'pending' ? (
        <ApprovalButtons
          action={action}
          onApprove={onApprove}
          onReject={onReject}
          onContinue={onContinue}
          onCancel={onCancel}
          onChooseOption={onChooseOption}
        />
      ) : null}
    </View>
  );
}

function ApprovalButtons({
  action,
  onApprove,
  onReject,
  onContinue,
  onCancel,
  onChooseOption,
}: {
  action: ApprovalAction;
  onApprove: (action: ApprovalAction) => void;
  onReject: (action: ApprovalAction) => void;
  onContinue: (action: ApprovalAction) => void;
  onCancel: (action: ApprovalAction) => void;
  onChooseOption: (action: ApprovalAction, option: ApprovalOption) => void;
}) {
  if (action.options.length > 0) {
    return (
      <View style={styles.actionButtonWrap}>
        {action.options.map((option) => (
          <Pressable
            key={`${option.value}-${option.label}`}
            style={styles.optionButton}
            onPress={() => onChooseOption(action, option)}
          >
            <Text style={styles.optionButtonText}>
              {option.value}. {option.label}
            </Text>
          </Pressable>
        ))}
        <Pressable style={styles.rejectButton} onPress={() => onReject(action)}>
          <Text style={styles.rejectButtonText}>Cancel</Text>
        </Pressable>
      </View>
    );
  }

  if (action.category === 'question') {
    return (
      <View style={styles.actionButtonRow}>
        <Pressable style={styles.secondaryActionButton} onPress={() => onCancel(action)}>
          <Text style={styles.secondaryActionButtonText}>Cancel</Text>
        </Pressable>
      </View>
    );
  }

  if (action.category === 'task') {
    return (
      <View style={styles.actionButtonRow}>
        <Pressable style={styles.approveButton} onPress={() => onContinue(action)}>
          <Text style={styles.approveButtonText}>Continue</Text>
        </Pressable>
        <Pressable style={styles.rejectButton} onPress={() => onCancel(action)}>
          <Text style={styles.rejectButtonText}>Cancel</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.actionButtonRow}>
      <Pressable style={styles.approveButton} onPress={() => onApprove(action)}>
        <Text style={styles.approveButtonText}>
          {action.category === 'destructive' ? 'Confirm' : 'Approve'}
        </Text>
      </Pressable>
      <Pressable style={styles.rejectButton} onPress={() => onReject(action)}>
        <Text style={styles.rejectButtonText}>Reject</Text>
      </Pressable>
    </View>
  );
}

function CommandTimelineItem({
  item,
  onToggleExpanded,
}: {
  item: Extract<TimelineItem, { type: 'command' }>;
  onToggleExpanded: () => void;
}) {
  const shouldCollapse = item.output.length > COLLAPSED_TEXT_LIMIT && !item.expanded;
  const output = shouldCollapse ? `${item.output.slice(0, COLLAPSED_TEXT_LIMIT)}...` : item.output;

  return (
    <View style={styles.commandCard}>
      <View style={styles.timelineMetaRow}>
        <Text style={styles.commandLabel}>Tool call</Text>
        <Text style={styles.timelineTime}>{formatTime(item.createdAt)}</Text>
      </View>
      <Text selectable style={styles.commandText}>
        {item.command}
      </Text>
      <View style={styles.commandStatusRow}>
        <Text style={[styles.commandStatus, styles[`commandStatus_${item.status}`]]}>
          {item.status}
        </Text>
        {item.duration ? <Text style={styles.commandDuration}>{item.duration}</Text> : null}
      </View>
      {output ? (
        <Text selectable style={styles.commandOutput}>
          {output}
        </Text>
      ) : (
        <Text style={styles.commandEmptyOutput}>No output yet</Text>
      )}
      {item.error ? <Text style={styles.commandError}>{item.error}</Text> : null}
      {item.output.length > COLLAPSED_TEXT_LIMIT ? (
        <Pressable style={styles.expandButton} onPress={onToggleExpanded}>
          <Text style={styles.expandButtonText}>{item.expanded ? 'Collapse output' : 'Expand output'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function DiffTimelineItem({
  item,
  onToggleExpanded,
  onToggleFileExpanded,
}: {
  item: Extract<TimelineItem, { type: 'diff' }>;
  onToggleExpanded: () => void;
  onToggleFileExpanded: (fileId: string) => void;
}) {
  const totalAdded = item.files.reduce((sum, file) => sum + file.added, 0);
  const totalRemoved = item.files.reduce((sum, file) => sum + file.removed, 0);

  return (
    <View style={styles.diffCard}>
      <Pressable style={styles.diffHeader} onPress={onToggleExpanded}>
        <View>
          <Text style={styles.diffLabel}>File changes</Text>
          <Text style={styles.diffSummary}>
            {item.files.length} file{item.files.length === 1 ? '' : 's'} | +{totalAdded} / -{totalRemoved}
          </Text>
        </View>
        <Text style={styles.expandButtonText}>{item.expanded ? 'Collapse' : 'Expand'}</Text>
      </Pressable>

      {item.expanded
        ? item.files.map((file) => {
            const lines =
              file.expanded || file.lines.length <= COLLAPSED_DIFF_LINE_LIMIT
                ? file.lines
                : file.lines.slice(0, COLLAPSED_DIFF_LINE_LIMIT);
            return (
              <View key={file.id} style={styles.diffFileBlock}>
                <Pressable
                  style={styles.diffFileHeader}
                  onPress={() => onToggleFileExpanded(file.id)}
                >
                  <Text style={styles.diffFileName}>{file.fileName}</Text>
                  <Text style={styles.diffFileSummary}>
                    +{file.added} / -{file.removed}
                  </Text>
                </Pressable>
                {lines.map((line, index) => (
                  <Text
                    key={`${file.id}-${index}`}
                    selectable
                    style={[
                      styles.diffLine,
                      line.startsWith('+') ? styles.diffLineAdded : null,
                      line.startsWith('-') ? styles.diffLineRemoved : null,
                      line.startsWith('@@') ? styles.diffLineHunk : null,
                    ]}
                  >
                    {line}
                  </Text>
                ))}
                {file.lines.length > COLLAPSED_DIFF_LINE_LIMIT ? (
                  <Pressable
                    style={styles.expandButton}
                    onPress={() => onToggleFileExpanded(file.id)}
                  >
                    <Text style={styles.expandButtonText}>
                      {file.expanded ? 'Collapse file' : 'Expand file'}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })
        : null}
    </View>
  );
}

function DebugTerminal({
  output,
  expanded,
  onToggle,
}: {
  output: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (!output) {
    return null;
  }

  return (
    <View style={styles.debugTerminal}>
      <Pressable style={styles.debugHeader} onPress={onToggle}>
        <Text style={styles.debugTitle}>Debug terminal</Text>
        <Text style={styles.expandButtonText}>{expanded ? 'Hide' : 'Show'}</Text>
      </Pressable>
      {expanded ? (
        <ScrollView style={styles.debugTerminalOutput}>
          <Text selectable style={styles.debugTerminalText}>
            {output}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },
  keyboardAvoidingView: {
    flex: 1,
  },
  centeredContainer: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 16,
    gap: 14,
  },
  pageContainer: {
    flex: 1,
    paddingTop: 12,
  },
  screenTitle: {
    fontSize: 28,
    fontWeight: '700',
    color: '#111827',
    marginBottom: 4,
  },
  input: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
    minHeight: 48,
    fontSize: 16,
    backgroundColor: '#fff',
    color: '#111827',
  },
  primaryButton: {
    backgroundColor: '#111827',
    borderRadius: 8,
    minHeight: 48,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonDisabled: {
    opacity: 0.65,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
  },
  buttonDisabled: {
    opacity: 0.55,
  },
  inlineErrorText: {
    color: '#b91c1c',
    fontSize: 14,
    lineHeight: 20,
  },
  initializingContainer: {
    alignItems: 'center',
    gap: 8,
  },
  initializingText: {
    color: '#4b5563',
    fontSize: 14,
  },
  sectionLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: '#4b5563',
    textTransform: 'uppercase',
  },
  pastDevicesSection: {
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
    paddingTop: 12,
    gap: 8,
  },
  pastDeviceItem: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: '#fff',
  },
  pastDeviceTextWrap: {
    flex: 1,
    gap: 2,
  },
  pastDeviceIp: {
    fontSize: 15,
    color: '#111827',
    fontWeight: '600',
  },
  pastDeviceMeta: {
    fontSize: 13,
    color: '#6b7280',
  },
  workspaceHeader: {
    paddingHorizontal: 16,
    paddingBottom: 10,
    gap: 12,
  },
  workspaceTitleBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  workspaceTitle: {
    flex: 1,
    fontSize: 26,
    fontWeight: '800',
    color: '#111827',
  },
  headerActionRow: {
    flexDirection: 'row',
    gap: 8,
  },
  secondaryButton: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#fff',
    borderRadius: 8,
    minHeight: 44,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButtonText: {
    color: '#111827',
    fontWeight: '700',
    fontSize: 14,
  },
  workspaceControls: {
    paddingHorizontal: 16,
    gap: 8,
    paddingBottom: 12,
  },
  agentSegment: {
    flexDirection: 'row',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    padding: 3,
    backgroundColor: '#e5e7eb',
  },
  agentSegmentButton: {
    flex: 1,
    minHeight: 44,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  agentSegmentButtonActive: {
    backgroundColor: '#111827',
  },
  agentSegmentButtonText: {
    color: '#374151',
    fontWeight: '700',
    fontSize: 15,
  },
  agentSegmentButtonTextActive: {
    color: '#fff',
  },
  statusPill: {
    minHeight: 32,
    borderRadius: 999,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusPillText: {
    fontSize: 12,
    fontWeight: '800',
  },
  errorBanner: {
    marginHorizontal: 16,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#fecaca',
    backgroundColor: '#fef2f2',
    borderRadius: 8,
    padding: 12,
  },
  errorBannerText: {
    color: '#991b1b',
    fontSize: 14,
    lineHeight: 20,
  },
  projectsListContent: {
    paddingHorizontal: 16,
    paddingBottom: 24,
    gap: 10,
  },
  projectCard: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    padding: 12,
    backgroundColor: '#fff',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 82,
  },
  cardDisabled: {
    opacity: 0.65,
  },
  projectCardBody: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  projectTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: '#111827',
  },
  projectPath: {
    color: '#6b7280',
    fontSize: 13,
    lineHeight: 18,
  },
  projectCardAction: {
    backgroundColor: '#2563eb',
    borderRadius: 8,
    minWidth: 72,
    minHeight: 44,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  projectCardActionText: {
    color: '#fff',
    fontWeight: '800',
  },
  chatContainer: {
    flex: 1,
  },
  chatHeader: {
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
    backgroundColor: '#fff',
    gap: 10,
  },
  chatHeaderTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  chatTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  chatTitle: {
    fontSize: 22,
    fontWeight: '800',
    color: '#111827',
  },
  chatSubtitle: {
    fontSize: 13,
    color: '#6b7280',
    marginTop: 2,
  },
  chatHeaderActions: {
    flexDirection: 'row',
    gap: 8,
  },
  dangerOutlineButton: {
    borderWidth: 1,
    borderColor: '#fca5a5',
    backgroundColor: '#fff',
    borderRadius: 8,
    minHeight: 44,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dangerOutlineButtonText: {
    color: '#b91c1c',
    fontWeight: '800',
  },
  timelineContent: {
    padding: 12,
    paddingBottom: 16,
    gap: 10,
  },
  timelineMessage: {
    borderWidth: 1,
    borderColor: '#dbe2ea',
    backgroundColor: '#fff',
    borderRadius: 8,
    padding: 12,
    gap: 8,
    maxWidth: '94%',
    alignSelf: 'flex-start',
  },
  timelineMessageUser: {
    backgroundColor: '#1f2937',
    borderColor: '#1f2937',
    alignSelf: 'flex-end',
  },
  timelineMessageError: {
    borderColor: '#fecaca',
    backgroundColor: '#fef2f2',
  },
  timelineMessageResult: {
    borderColor: '#bfdbfe',
    backgroundColor: '#eff6ff',
  },
  timelineMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  timelineLabel: {
    fontSize: 12,
    fontWeight: '800',
    color: '#475569',
  },
  timelineTime: {
    fontSize: 11,
    color: '#94a3b8',
  },
  timelineText: {
    fontSize: 15,
    lineHeight: 21,
    color: '#111827',
  },
  timelineTextUser: {
    color: '#fff',
  },
  approvalCard: {
    borderWidth: 1,
    borderColor: '#93c5fd',
    backgroundColor: '#eff6ff',
    borderRadius: 8,
    padding: 12,
    gap: 10,
  },
  approvalLabel: {
    color: '#1d4ed8',
    fontSize: 13,
    fontWeight: '800',
  },
  approvalMessage: {
    color: '#1e293b',
    fontSize: 14,
    lineHeight: 20,
  },
  actionStatus: {
    alignSelf: 'flex-start',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
    overflow: 'hidden',
    fontSize: 12,
    fontWeight: '800',
  },
  actionStatus_pending: {
    color: '#1d4ed8',
    backgroundColor: '#dbeafe',
  },
  actionStatus_approved: {
    color: '#047857',
    backgroundColor: '#d1fae5',
  },
  actionStatus_rejected: {
    color: '#b91c1c',
    backgroundColor: '#fee2e2',
  },
  actionStatus_timeout: {
    color: '#92400e',
    backgroundColor: '#fef3c7',
  },
  actionStatus_answered: {
    color: '#5b21b6',
    backgroundColor: '#ede9fe',
  },
  actionButtonRow: {
    flexDirection: 'row',
    gap: 8,
  },
  actionButtonWrap: {
    gap: 8,
  },
  approveButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 8,
    backgroundColor: '#047857',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  approveButtonText: {
    color: '#fff',
    fontWeight: '800',
  },
  rejectButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 8,
    backgroundColor: '#b91c1c',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  rejectButtonText: {
    color: '#fff',
    fontWeight: '800',
  },
  secondaryActionButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  secondaryActionButtonText: {
    color: '#111827',
    fontWeight: '800',
  },
  optionButton: {
    minHeight: 46,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#93c5fd',
    backgroundColor: '#fff',
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  optionButtonText: {
    color: '#1e40af',
    fontWeight: '700',
    lineHeight: 20,
  },
  commandCard: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#f8fafc',
    borderRadius: 8,
    padding: 12,
    gap: 8,
  },
  commandLabel: {
    color: '#475569',
    fontSize: 13,
    fontWeight: '800',
  },
  commandText: {
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
    fontSize: 13,
    lineHeight: 19,
    color: '#0f172a',
    backgroundColor: '#e2e8f0',
    borderRadius: 6,
    padding: 8,
  },
  commandStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  commandStatus: {
    borderRadius: 999,
    overflow: 'hidden',
    paddingHorizontal: 9,
    paddingVertical: 4,
    fontSize: 12,
    fontWeight: '800',
  },
  commandStatus_pending: {
    color: '#92400e',
    backgroundColor: '#fef3c7',
  },
  commandStatus_running: {
    color: '#1d4ed8',
    backgroundColor: '#dbeafe',
  },
  commandStatus_success: {
    color: '#047857',
    backgroundColor: '#d1fae5',
  },
  commandStatus_failed: {
    color: '#b91c1c',
    backgroundColor: '#fee2e2',
  },
  commandDuration: {
    color: '#64748b',
    fontSize: 12,
  },
  commandOutput: {
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
    fontSize: 12,
    lineHeight: 18,
    color: '#334155',
  },
  commandEmptyOutput: {
    color: '#64748b',
    fontSize: 13,
    fontStyle: 'italic',
  },
  commandError: {
    color: '#b91c1c',
    fontSize: 13,
    lineHeight: 19,
  },
  expandButton: {
    minHeight: 38,
    alignSelf: 'flex-start',
    justifyContent: 'center',
  },
  expandButtonText: {
    color: '#2563eb',
    fontWeight: '800',
    fontSize: 13,
  },
  diffCard: {
    borderWidth: 1,
    borderColor: '#c4b5fd',
    backgroundColor: '#faf5ff',
    borderRadius: 8,
    padding: 12,
    gap: 10,
  },
  diffHeader: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  diffLabel: {
    fontSize: 13,
    fontWeight: '800',
    color: '#6d28d9',
  },
  diffSummary: {
    fontSize: 13,
    color: '#4c1d95',
    marginTop: 2,
  },
  diffFileBlock: {
    borderWidth: 1,
    borderColor: '#ddd6fe',
    borderRadius: 8,
    overflow: 'hidden',
    backgroundColor: '#fff',
  },
  diffFileHeader: {
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: '#f5f3ff',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  diffFileName: {
    flex: 1,
    color: '#111827',
    fontSize: 13,
    fontWeight: '800',
  },
  diffFileSummary: {
    color: '#6d28d9',
    fontSize: 12,
    fontWeight: '800',
  },
  diffLine: {
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
    fontSize: 12,
    lineHeight: 18,
    color: '#334155',
    paddingHorizontal: 10,
    paddingVertical: 1,
  },
  diffLineAdded: {
    color: '#065f46',
    backgroundColor: '#ecfdf5',
  },
  diffLineRemoved: {
    color: '#991b1b',
    backgroundColor: '#fef2f2',
  },
  diffLineHunk: {
    color: '#1d4ed8',
    backgroundColor: '#eff6ff',
  },
  debugTerminal: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    backgroundColor: '#fff',
    overflow: 'hidden',
  },
  debugHeader: {
    minHeight: 44,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  debugTitle: {
    color: '#374151',
    fontWeight: '800',
  },
  debugTerminalOutput: {
    maxHeight: 180,
    backgroundColor: '#020617',
    padding: 10,
  },
  debugTerminalText: {
    color: '#d1fae5',
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
    fontSize: 12,
    lineHeight: 17,
  },
  typingRow: {
    minHeight: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    backgroundColor: '#f8fafc',
  },
  typingText: {
    color: '#2563eb',
    fontSize: 13,
    fontWeight: '700',
  },
  stickyActionPanel: {
    borderTopWidth: 1,
    borderTopColor: '#bfdbfe',
    backgroundColor: '#eff6ff',
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 12,
    gap: 8,
  },
  stickyActionTitle: {
    color: '#1e40af',
    fontWeight: '800',
    fontSize: 14,
  },
  stickyActionBody: {
    color: '#334155',
    fontSize: 13,
    lineHeight: 18,
  },
  chatErrorBar: {
    borderTopWidth: 1,
    borderTopColor: '#fecaca',
    backgroundColor: '#fef2f2',
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  chatErrorText: {
    flex: 1,
    color: '#991b1b',
    fontSize: 13,
    lineHeight: 18,
  },
  retryInlineButton: {
    minHeight: 36,
    borderRadius: 8,
    backgroundColor: '#991b1b',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  retryInlineButtonText: {
    color: '#fff',
    fontWeight: '800',
  },
  composer: {
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
    backgroundColor: '#fff',
    paddingHorizontal: 10,
    paddingTop: 8,
    paddingBottom: 10,
    gap: 8,
  },
  messageInput: {
    minHeight: 48,
    maxHeight: 128,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    lineHeight: 20,
    color: '#111827',
    backgroundColor: '#fff',
  },
  composerActions: {
    flexDirection: 'row',
    gap: 8,
  },
  iconTextButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#fbbf24',
    backgroundColor: '#fffbeb',
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconTextButtonText: {
    color: '#92400e',
    fontWeight: '800',
  },
  sendButton: {
    flex: 1.5,
    minHeight: 46,
    borderRadius: 8,
    backgroundColor: '#2563eb',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '800',
  },
  retryButton: {
    alignSelf: 'flex-start',
    minHeight: 38,
    borderRadius: 8,
    backgroundColor: '#991b1b',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  retryButtonText: {
    color: '#fff',
    fontWeight: '800',
  },
  emptyState: {
    minHeight: 180,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 24,
  },
  emptyStateTitle: {
    color: '#111827',
    fontSize: 18,
    fontWeight: '800',
    textAlign: 'center',
  },
  emptyStateText: {
    color: '#6b7280',
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15,23,42,0.5)',
    justifyContent: 'center',
    padding: 16,
  },
  modalCard: {
    backgroundColor: '#fff',
    borderRadius: 8,
    padding: 16,
    gap: 14,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: '800',
    color: '#111827',
  },
  modalBody: {
    color: '#475569',
    fontSize: 15,
    lineHeight: 20,
  },
  modalActions: {
    gap: 10,
  },
  modalSecondaryButton: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    minHeight: 46,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalSecondaryButtonText: {
    color: '#111827',
    fontWeight: '700',
  },
  modalPrimaryButton: {
    backgroundColor: '#111827',
    borderRadius: 8,
    minHeight: 46,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalPrimaryButtonText: {
    color: '#fff',
    fontWeight: '800',
  },
});
