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
  // Keep printable text and spaces; drop control chars that can trigger terminal shortcuts.
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
};

const generateDeviceId = (): string => {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `android-${Date.now()}-${randomPart}`;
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

    const devices = parsed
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
      .map((item) => ({
        address: item.address,
        remembered: item.remembered,
        lastLinkedAt: item.lastLinkedAt,
      }))
      .sort((a, b) => b.lastLinkedAt - a.lastLinkedAt);

    return devices;
  } catch {
    return [];
  }
};

const mergeLinkedDevices = (current: LinkedDevice[], next: LinkedDevice): LinkedDevice[] => {
  const deduped = current.filter((item) => item.address !== next.address);
  return [next, ...deduped].slice(0, 20);
};

export default function App() {
  const [uiState, setUiState] = useState<UiState>({ type: 'pairing' });
  const [ip, setIp] = useState(DEFAULT_IP);
  const [pin, setPin] = useState('');
  const [selectedAgent, setSelectedAgent] = useState<Agent>('gemini');
  const [chatInput, setChatInput] = useState('');
  const [terminalOutput, setTerminalOutput] = useState('');
  const [errorText, setErrorText] = useState('');
  const [isPairing, setIsPairing] = useState(false);
  const [isInitializing, setIsInitializing] = useState(true);
  const [isRememberingDevice, setIsRememberingDevice] = useState(false);
  const [isRefreshingProjects, setIsRefreshingProjects] = useState(false);
  const [deviceId, setDeviceId] = useState('');
  const [isDeviceRemembered, setIsDeviceRemembered] = useState(false);
  const [linkedDevices, setLinkedDevices] = useState<LinkedDevice[]>([]);
  const [connectingDeviceIp, setConnectingDeviceIp] = useState<string | null>(null);
  const [isRememberPromptVisible, setIsRememberPromptVisible] = useState(false);
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(null);

  const [baseUrl, setBaseUrl] = useState('');
  const [wsBaseUrl, setWsBaseUrl] = useState('');
  const [token, setToken] = useState('');

  const wsRef = useRef<WebSocket | null>(null);
  const terminalScrollRef = useRef<ScrollView | null>(null);

  const closeWebSocketSilently = () => {
    const activeSocket = wsRef.current;
    if (!activeSocket) {
      return;
    }

    activeSocket.onmessage = null;
    activeSocket.onerror = null;
    activeSocket.onclose = null;
    activeSocket.close();
    wsRef.current = null;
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
    setIsDeviceRemembered(remembered);
    setErrorText('');
    await AsyncStorage.setItem(STORAGE_LAST_IP_KEY, nextIp);
    await AsyncStorage.setItem(STORAGE_REMEMBERED_KEY, remembered ? '1' : '0');
    await upsertLinkedDevice(nextIp, remembered);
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
    };
  }, []);

  const returnToPairing = (message: string) => {
    closeWebSocketSilently();
    setBaseUrl('');
    setWsBaseUrl('');
    setToken('');
    setTerminalOutput('');
    setPin('');
    setPendingProjectId(null);
    setIsRememberPromptVisible(false);
    setConnectingDeviceIp(null);
    setUiState({ type: 'pairing' });
    setErrorText(message);
    setIsRefreshingProjects(false);
    setIsPairing(false);
    setIsRememberingDevice(false);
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

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        const cleanedChunk = sanitizeTerminalChunk(event.data);
        if (cleanedChunk.length > 0) {
          setTerminalOutput((prev) => prev + cleanedChunk);
        }
      }
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) {
        return;
      }
      returnToPairing('Connection closed by server. Please pair again.');
    };

    ws.onerror = () => {
      if (wsRef.current !== ws) {
        return;
      }
      returnToPairing('Lost connection to server. Please pair again.');
    };

    wsRef.current = ws;
  };

  const startSession = async (projectId: string) => {
    if (!baseUrl || !wsBaseUrl || !token) {
      setErrorText('Not paired');
      return;
    }

    setErrorText('');

    try {
      const response = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ projectId, agent: selectedAgent }),
      });

      if (!response.ok) {
        const message = await readErrorMessage(response, 'Failed to start session');
        throw new ApiRequestError(message, response.status);
      }

      const data = (await response.json()) as StartSessionResponse;
      if (!data.sessionId) {
        throw new Error('No session id');
      }

      setTerminalOutput('');
      setUiState({
        type: 'chat',
        projectId,
        sessionId: data.sessionId,
        agent: selectedAgent,
      });
      connectWebSocket(data.sessionId, wsBaseUrl, token);
    } catch (error) {
      const typedError = toApiRequestError(error);
      if (shouldReturnToPairing(typedError)) {
        returnToPairing('Disconnected from server or token expired. Please pair again.');
        return;
      }
      setErrorText(typedError.message);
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
      startSession(projectId);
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
    startSession(projectId);
  };

  const goBackToLinkingPage = async () => {
    if (uiState.type === 'chat' && baseUrl && token) {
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

  const stopSession = async () => {
    if (uiState.type !== 'chat') {
      return;
    }

    setErrorText('');

    try {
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

      closeWebSocketSilently();
      setTerminalOutput('');
      const projects = await fetchProjects(baseUrl, token);
      setUiState({ type: 'projects', projects });
    } catch (error) {
      const typedError = toApiRequestError(error);
      if (shouldReturnToPairing(typedError)) {
        returnToPairing('Disconnected from server or token expired. Please pair again.');
        return;
      }
      setErrorText(typedError.message);
    }
  };

  const sendMessage = () => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      returnToPairing('Disconnected from server. Please pair again.');
      return;
    }

    const prepared = sanitizeOutgoingMessage(chatInput).trim();
    if (!prepared) {
      return;
    }

    // Send content + \r\n as an explicit "submit" signal for the bridge server.
    wsRef.current.send(`${prepared}\r\n`);
    setChatInput('');
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="dark" />
      <KeyboardAvoidingView
        style={styles.keyboardAvoidingView}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {uiState.type === 'pairing' ? (
          <View style={styles.centeredContainer}>
            <Text style={styles.screenTitle}>Connect to Bridge Server</Text>
            {isInitializing ? (
              <View style={styles.initializingContainer}>
                <ActivityIndicator size="large" color="#111" />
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
                  {isPairing ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryButtonText}>Pair</Text>}
                </Pressable>

                {linkedDevices.length > 0 ? (
                  <View style={styles.pastDevicesSection}>
                    <Text style={styles.pastDevicesTitle}>Past linked devices</Text>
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
                          <ActivityIndicator color="#111" />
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
            <View style={styles.projectsHeader}>
              <Text style={styles.screenTitle}>Projects</Text>
              <View style={styles.projectsHeaderActions}>
                <Pressable
                  style={[styles.refreshButton, isRefreshingProjects ? styles.refreshButtonDisabled : null]}
                  onPress={refreshProjects}
                  disabled={isRefreshingProjects}
                >
                  {isRefreshingProjects ? <ActivityIndicator color="#fff" /> : <Text style={styles.refreshButtonText}>Refresh</Text>}
                </Pressable>
                <Pressable
                  style={styles.backButton}
                  onPress={goBackToLinkingPage}
                >
                  <Text style={styles.backButtonText}>Back to linking</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.agentRow}>
              <Text style={styles.agentRowLabel}>Select Agent:</Text>
              <Pressable style={styles.radioOption} onPress={() => setSelectedAgent('gemini')}>
                <View
                  style={[styles.radioOuter, selectedAgent === 'gemini' ? styles.radioOuterActive : null]}
                >
                  {selectedAgent === 'gemini' ? <View style={styles.radioInner} /> : null}
                </View>
                <Text>Gemini</Text>
              </Pressable>
              <Pressable style={styles.radioOption} onPress={() => setSelectedAgent('codex')}>
                <View
                  style={[styles.radioOuter, selectedAgent === 'codex' ? styles.radioOuterActive : null]}
                >
                  {selectedAgent === 'codex' ? <View style={styles.radioInner} /> : null}
                </View>
                <Text>Codex</Text>
              </Pressable>
            </View>

            <FlatList
              data={uiState.projects}
              keyExtractor={(item) => item.id}
              contentContainerStyle={styles.projectsListContent}
              renderItem={({ item }) => (
                <Pressable style={styles.projectCard} onPress={() => startSessionWithRememberPrompt(item.id)}>
                  <Text style={styles.projectTitle}>{item.name}</Text>
                  <Text style={styles.projectPath}>{item.path}</Text>
                </Pressable>
              )}
            />
          </View>
        ) : null}

        {uiState.type === 'chat' ? (
          <View style={styles.chatContainer}>
            <View style={styles.chatHeader}>
              <Text style={styles.chatHeaderText}>
                Session: {uiState.agent} in {uiState.projectId}
              </Text>
              <View style={styles.chatHeaderActions}>
                <Pressable style={styles.stopButton} onPress={stopSession}>
                  <Text style={styles.stopButtonText}>Stop</Text>
                </Pressable>
                <Pressable style={styles.backButton} onPress={goBackToLinkingPage}>
                  <Text style={styles.backButtonText}>Back to linking</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.terminalBox}>
              <ScrollView
                ref={terminalScrollRef}
                onContentSizeChange={() => terminalScrollRef.current?.scrollToEnd({ animated: true })}
              >
                <Text style={styles.terminalText}>{terminalOutput}</Text>
              </ScrollView>
            </View>

            <View style={styles.messageRow}>
              <TextInput
                value={chatInput}
                onChangeText={setChatInput}
                placeholder="Send message..."
                style={styles.messageInput}
                onSubmitEditing={sendMessage}
                returnKeyType="send"
                submitBehavior="submit"
              />
              <Pressable style={styles.sendButton} onPress={sendMessage}>
                <Text style={styles.sendButtonText}>Send</Text>
              </Pressable>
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
                You can save this phone so next time you can connect without entering the PIN.
              </Text>
              <View style={styles.modalActions}>
                <Pressable
                  style={styles.modalSecondaryButton}
                  onPress={() => continueToPendingProject(false)}
                  disabled={isRememberingDevice}
                >
                  <Text style={styles.modalSecondaryButtonText}>Continue without saving</Text>
                </Pressable>
                <Pressable
                  style={[styles.modalPrimaryButton, isRememberingDevice ? styles.primaryButtonDisabled : null]}
                  onPress={() => continueToPendingProject(true)}
                  disabled={isRememberingDevice}
                >
                  {isRememberingDevice ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={styles.modalPrimaryButtonText}>Remember and continue</Text>
                  )}
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>

        {errorText && uiState.type !== 'pairing' ? <Text style={styles.errorText}>{errorText}</Text> : null}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#fff',
  },
  keyboardAvoidingView: {
    flex: 1,
  },
  centeredContainer: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 16,
    gap: 16,
  },
  pageContainer: {
    flex: 1,
    paddingTop: 16,
  },
  projectsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: 16,
  },
  projectsHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  screenTitle: {
    fontSize: 28,
    fontWeight: '600',
    paddingHorizontal: 16,
    marginBottom: 8,
  },
  input: {
    borderWidth: 1,
    borderColor: '#d0d0d0',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
  },
  primaryButton: {
    backgroundColor: '#1f1f1f',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
  },
  primaryButtonDisabled: {
    opacity: 0.7,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  inlineErrorText: {
    color: '#b00020',
    fontSize: 14,
  },
  initializingContainer: {
    alignItems: 'center',
    gap: 8,
  },
  initializingText: {
    color: '#555',
    fontSize: 14,
  },
  pastDevicesSection: {
    borderTopWidth: 1,
    borderTopColor: '#e2e2e2',
    paddingTop: 12,
    gap: 8,
  },
  pastDevicesTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#333',
  },
  pastDeviceItem: {
    borderWidth: 1,
    borderColor: '#d0d0d0',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  pastDeviceTextWrap: {
    flex: 1,
    gap: 2,
  },
  pastDeviceIp: {
    fontSize: 15,
    color: '#111',
    fontWeight: '500',
  },
  pastDeviceMeta: {
    fontSize: 13,
    color: '#666',
  },
  refreshButton: {
    backgroundColor: '#1f1f1f',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minWidth: 82,
    alignItems: 'center',
  },
  refreshButtonDisabled: {
    opacity: 0.7,
  },
  refreshButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  backButton: {
    backgroundColor: '#1f1f1f',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minWidth: 114,
    alignItems: 'center',
  },
  backButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  agentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    paddingHorizontal: 16,
    marginBottom: 8,
    gap: 12,
  },
  agentRowLabel: {
    fontSize: 16,
  },
  radioOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#666',
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOuterActive: {
    borderColor: '#111',
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#111',
  },
  projectsListContent: {
    paddingHorizontal: 16,
    paddingBottom: 16,
    gap: 12,
  },
  projectCard: {
    borderWidth: 1,
    borderColor: '#d0d0d0',
    borderRadius: 10,
    padding: 16,
    backgroundColor: '#fff',
  },
  projectTitle: {
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 4,
  },
  projectPath: {
    color: '#666',
  },
  chatContainer: {
    flex: 1,
    paddingTop: 16,
  },
  chatHeader: {
    paddingHorizontal: 16,
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  chatHeaderText: {
    flex: 1,
    fontSize: 16,
  },
  chatHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stopButton: {
    backgroundColor: '#333',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  stopButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  terminalBox: {
    flex: 1,
    marginHorizontal: 8,
    marginBottom: 8,
    backgroundColor: '#000',
    borderRadius: 8,
    padding: 8,
  },
  terminalText: {
    color: '#00ff00',
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
    fontSize: 12,
  },
  messageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingBottom: 8,
    gap: 8,
  },
  messageInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#d0d0d0',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  sendButton: {
    backgroundColor: '#1f1f1f',
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  sendButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'center',
    padding: 16,
  },
  modalCard: {
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 16,
    gap: 14,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: '600',
  },
  modalBody: {
    color: '#444',
    fontSize: 15,
    lineHeight: 20,
  },
  modalActions: {
    gap: 10,
  },
  modalSecondaryButton: {
    borderWidth: 1,
    borderColor: '#d0d0d0',
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    alignItems: 'center',
  },
  modalSecondaryButtonText: {
    color: '#111',
    fontWeight: '500',
  },
  modalPrimaryButton: {
    backgroundColor: '#1f1f1f',
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    alignItems: 'center',
    minHeight: 40,
    justifyContent: 'center',
  },
  modalPrimaryButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  errorText: {
    color: '#b00020',
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
});
