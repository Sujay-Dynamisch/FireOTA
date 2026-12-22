/**
 * FireOTA React Native SDK.
 *
 * Flow: check -> (signature verified, when code signing is on) -> download (native, SHA-256
 * verified) -> install (pending) -> applied on the next start (or immediately for mandatory
 * updates) -> the new bundle confirms itself on launch; a bundle that never confirms is
 * rolled back to the previous one by the native loader.
 *
 * Updates are identified by their ID (like Expo) and target exactly one runtime version.
 */
import { DeviceEventEmitter, NativeModules, Platform } from "react-native";

export type InstallMode = "nextRestart" | "immediate";
export type UpdateStatus =
  | "idle"
  | "checking"
  | "upToDate"
  | "downloading"
  | "downloaded"
  | "installed"
  | "error";

export interface FireOTAConfig {
  /** App ID from the FireOTA dashboard (Applications -> your app). */
  appId: string;
  /** Your FireOTA deployment, e.g. https://ota.example.com */
  serverUrl: string;
  /**
   * Must equal the runtime version of the update. Defaults to the store version of this build
   * (Android versionName / iOS CFBundleShortVersionString) — bump that when native code changes.
   */
  runtimeVersion?: string;
  channel?: string;
  /**
   * PEM public key (contents of fireota-public.pem). When set, every update must carry a valid
   * signature from the matching private key or it is rejected before download.
   */
  codeSigningCertificate?: string;
  /** Custom request headers sent with API requests to serverUrl. Cannot override content-type or x-fireota-sdk. */
  requestHeaders?: Record<string, string>;
  /** Check (and download) automatically when configure() runs. Default true. */
  checkOnAppStart?: boolean;
  /**
   * Download optional updates as soon as they are found. Default true. Set false to let the user
   * choose (the built-in update dialog does this); mandatory updates always download.
   */
  autoDownload?: boolean;
  /** When a normal update is applied. Default "nextRestart". */
  installMode?: InstallMode;
  /** When a mandatory update is applied. Default "immediate". */
  mandatoryInstallMode?: InstallMode;
  onStatusChange?: (status: UpdateStatus, detail?: { releaseId?: string; error?: string }) => void;
  /** Called for each update lifecycle event, even when telemetry cannot reach FireOTA. */
  onEvent?: (event: FireOTAEvent) => void;
}

export interface FireOTAEvent {
  name: string;
  releaseId: string;
  metadata?: Record<string, unknown>;
}

export interface AvailableUpdate {
  /** The update's unique ID. */
  id: string;
  /** Optional human label set by the publisher ("" when none). */
  version: string;
  runtimeVersion: string;
  mandatory: boolean;
  notes: string;
  /** What changed, as written by the publisher (same as notes). */
  message?: string;
  /** Shared by the Android and iOS updates published together. */
  groupId?: string | null;
  createdAt?: string;
  bundle: { url: string; hash: string; size: number };
  signature?: { value: string; keyId: string | null; algorithm: string } | null;
}

export interface CheckResult {
  updateAvailable: boolean;
  reason?: string;
  release?: AvailableUpdate;
}

interface NativeState {
  installationId: string;
  nativeVersion: string;
  appVersion: string;
  currentReleaseId: string | null;
  pendingReleaseId: string | null;
  previousReleaseId: string | null;
  /** Release rolled back by the native loader because it never confirmed a launch. */
  failedReleaseId: string | null;
  /** The running bundle has not confirmed a successful launch yet. */
  isFirstRun: boolean;
}

interface FireOTANative {
  getState(): Promise<NativeState>;
  downloadUpdate(url: string, sha256: string, releaseId: string): Promise<void>;
  installUpdate(releaseId: string): Promise<void>;
  markSuccess(): Promise<void>;
  clearPending(): Promise<void>;
  clearFailed(): Promise<void>;
  restartApp(): Promise<void>;
  verifySignature(message: string, signatureBase64: string, publicKeyBase64: string): Promise<boolean>;
  /** iOS only: bytes received so far for the download in flight. */
  getDownloadProgress?(releaseId: string): Promise<{ received: number; total: number } | null>;
}

const native = NativeModules["FireOTA"] as FireOTANative | undefined;
const PROTOCOL_VERSION = "1";

export interface UpdatesLogEntry {
  timestamp: number;
  message: string;
  level: "info" | "warn" | "error";
  code?: string;
  updateId?: string;
}

const MAX_LOG_ENTRIES = 200;
const logEntries: UpdatesLogEntry[] = [];

export function addLogEntry(entry: Omit<UpdatesLogEntry, "timestamp"> & { timestamp?: number }) {
  const item: UpdatesLogEntry = {
    timestamp: entry.timestamp ?? Date.now(),
    message: entry.message,
    level: entry.level,
    code: entry.code,
    updateId: entry.updateId,
  };
  if (logEntries.length >= MAX_LOG_ENTRIES) {
    logEntries.shift();
  }
  logEntries.push(item);
}

export async function readLogEntriesAsync(maxAgeMs: number = 3600000): Promise<UpdatesLogEntry[]> {
  const cutoff = Date.now() - maxAgeMs;
  return logEntries.filter((entry) => entry.timestamp >= cutoff);
}

export async function clearLogEntriesAsync(): Promise<void> {
  logEntries.length = 0;
}

let config: Required<Omit<FireOTAConfig, "onStatusChange" | "onEvent" | "codeSigningCertificate" | "requestHeaders">> &
  Pick<FireOTAConfig, "onStatusChange" | "onEvent" | "codeSigningCertificate" | "requestHeaders">;
let status: UpdateStatus = "idle";
let running: Promise<CheckResult> | null = null;
let configuring: Promise<void> | null = null;

/** Everything a UI needs to render update state. Read with getSnapshot(), watch with subscribe(). */
export interface FireOTASnapshot {
  configured: boolean;
  status: UpdateStatus;
  /** The update found by the last check, if any. */
  available: AvailableUpdate | null;
  /** Downloaded and waiting for the next restart. */
  pendingReleaseId: string | null;
  /** Running OTA update, or null for the bundle shipped in the store build. */
  currentReleaseId: string | null;
  runtimeVersion: string;
  channel: string;
  appVersion: string;
  lastCheckedAt: number | null;
  error: string | null;
  /** 0–1 while an update downloads, otherwise null. */
  downloadProgress: number | null;
}

let snapshot: FireOTASnapshot = {
  configured: false,
  status: "idle",
  available: null,
  pendingReleaseId: null,
  currentReleaseId: null,
  runtimeVersion: "",
  channel: "production",
  appVersion: "",
  lastCheckedAt: null,
  error: null,
  downloadProgress: null,
};
const listeners = new Set<(snapshot: FireOTASnapshot) => void>();

function update(patch: Partial<FireOTASnapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener(snapshot);
}

/** Subscribes to SDK state changes. Returns an unsubscribe function. */
export function subscribe(listener: (snapshot: FireOTASnapshot) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSnapshot(): FireOTASnapshot {
  return snapshot;
}

function requireNative(): FireOTANative {
  if (!native) {
    throw new Error(
      "FireOTA native module not found. Rebuild the app after installing @fireota/react-native (cd ios && pod install).",
    );
  }
  return native;
}

function requireConfig() {
  if (!config) throw new Error("Call FireOTA.configure() before using the SDK.");
  return config;
}

function setStatus(next: UpdateStatus, detail?: { releaseId?: string; error?: string }) {
  status = next;
  update({
    status: next,
    error: next === "error" ? (detail?.error ?? "Update failed") : null,
    ...(next === "installed" && detail?.releaseId ? { pendingReleaseId: detail.releaseId } : {}),
  });
  const codeMap: Record<UpdateStatus, string> = {
    idle: "UPDATE_IDLE",
    checking: "UPDATE_CHECKING",
    upToDate: "UPDATE_UP_TO_DATE",
    downloading: "UPDATE_DOWNLOADING",
    downloaded: "UPDATE_DOWNLOADED",
    installed: "UPDATE_INSTALLED",
    error: "UPDATE_ERROR",
  };
  addLogEntry({
    level: next === "error" ? "error" : "info",
    message: next === "error" ? (detail?.error ?? "Update failed") : `Update status changed to ${next}`,
    code: codeMap[next] ?? "UPDATE_STATUS",
    updateId: detail?.releaseId,
  });
  config?.onStatusChange?.(next, detail);
}

function randomId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const cfg = requireConfig();
  const customHeaders: Record<string, string> = {};
  if (cfg.requestHeaders) {
    for (const [key, value] of Object.entries(cfg.requestHeaders)) {
      const lower = key.toLowerCase();
      if (lower !== "content-type" && lower !== "x-fireota-sdk") {
        customHeaders[key] = value;
      }
    }
  }

  const response = await fetch(`${cfg.serverUrl.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: {
      ...customHeaders,
      "content-type": "application/json",
      "x-fireota-sdk": `react-native/${PROTOCOL_VERSION}`,
    },
    body: JSON.stringify(body),
  });
  const json = (await response.json()) as { success: boolean; data?: T; error?: { code: string; message: string } };
  if (!json.success) throw new Error(json.error?.message ?? `FireOTA request failed (${response.status})`);
  return json.data as T;
}

/** Telemetry never blocks or fails an update. */
async function report(event: string, releaseId: string, metadata?: Record<string, unknown>) {
  try {
    config?.onEvent?.({ name: event, releaseId, ...(metadata ? { metadata } : {}) });
  } catch (error) {
    addLogEntry({
      level: "warn",
      message: `onEvent callback threw: ${error instanceof Error ? error.message : String(error)}`,
      code: "EVENT_CALLBACK_ERROR",
      updateId: releaseId,
    });
  }
  try {
    const state = await requireNative().getState();
    await post("/api/public/v1/updates/events", {
      app: config.appId,
      releaseId,
      platform: Platform.OS,
      installationId: state.installationId,
      runtimeVersion: config.runtimeVersion,
      nativeVersion: state.nativeVersion,
      appVersion: state.appVersion,
      event,
      eventId: `${event}:${releaseId}:${state.installationId}`,
      ...(metadata ? { metadata } : {}),
    });
  } catch {
    // ignored by design
  }
}

/** Asks FireOTA whether a compatible release exists for this device. */
export async function checkForUpdate(): Promise<CheckResult> {
  const cfg = requireConfig();
  const state = await requireNative().getState();
  setStatus("checking");
  const result = await post<CheckResult>("/api/public/v1/updates/check", {
    app: cfg.appId,
    channel: cfg.channel,
    platform: Platform.OS,
    installationId: state.installationId,
    runtimeVersion: cfg.runtimeVersion,
    nativeVersion: state.nativeVersion,
    appVersion: state.appVersion,
    currentReleaseId: state.pendingReleaseId ?? state.currentReleaseId,
  });
  // Defence in depth: never accept a release built for another runtime.
  if (result.updateAvailable && result.release && result.release.runtimeVersion !== cfg.runtimeVersion) {
    addLogEntry({
      level: "warn",
      message: `Release ${result.release.id} rejected: runtime version ${result.release.runtimeVersion} does not match ${cfg.runtimeVersion}`,
      code: "RUNTIME_INCOMPATIBLE",
      updateId: result.release.id,
    });
    update({ available: null, lastCheckedAt: Date.now() });
    setStatus("upToDate");
    return { updateAvailable: false, reason: "runtime_incompatible" };
  }
  update({ available: result.updateAvailable ? (result.release ?? null) : null, lastCheckedAt: Date.now() });
  if (!result.updateAvailable) setStatus("upToDate");
  return result;
}

// ---------- code signing ----------

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/]/g, "");
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const n = [0, 1, 2, 3].map((k) => (i + k < clean.length ? B64.indexOf(clean[i + k]!) : 0));
    const triple = (n[0]! << 18) | (n[1]! << 12) | (n[2]! << 6) | n[3]!;
    out.push((triple >> 16) & 255);
    if (i + 2 < clean.length) out.push((triple >> 8) & 255);
    if (i + 3 < clean.length) out.push(triple & 255);
  }
  return new Uint8Array(out);
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const triple = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(triple >> 18) & 63]! + B64[(triple >> 12) & 63]!;
    out += i + 1 < bytes.length ? B64[(triple >> 6) & 63]! : "=";
    out += i + 2 < bytes.length ? B64[triple & 63]! : "=";
  }
  return out;
}

/** Reads one DER element header; returns where its content starts and how long it is. */
function derElement(der: Uint8Array, offset: number) {
  let length = der[offset + 1]!;
  let start = offset + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    length = 0;
    for (let i = 0; i < bytes; i += 1) length = (length << 8) | der[start + i]!;
    start += bytes;
  }
  return { tag: der[offset]!, start, end: start + length };
}

/**
 * The certificate is a PEM "PUBLIC KEY" (X.509 SubjectPublicKeyInfo). Android accepts that
 * directly; iOS's SecKeyCreateWithData wants the inner PKCS#1 RSAPublicKey.
 */
function publicKeyForPlatform(pem: string): string {
  const spki = base64ToBytes(pem.replace(/-----[^-]+-----/g, ""));
  if (Platform.OS !== "ios") return bytesToBase64(spki);
  const outer = derElement(spki, 0); // SEQUENCE
  const algorithm = derElement(spki, outer.start); // SEQUENCE { oid, null }
  const bitString = derElement(spki, algorithm.end); // BIT STRING
  if (outer.tag !== 0x30 || algorithm.tag !== 0x30 || bitString.tag !== 0x03) throw new Error("Invalid code signing certificate.");
  return bytesToBase64(spki.slice(bitString.start + 1, bitString.end)); // skip the unused-bits byte
}

/** Same message the CLI signs and the server verifies. */
function signatureMessage(runtimeVersion: string, platform: string, sha256: string) {
  return `fireota-update-v1\n${runtimeVersion}\n${platform}\n${sha256.toLowerCase()}`;
}

async function assertSigned(release: AvailableUpdate) {
  const certificate = config.codeSigningCertificate;
  if (!certificate) return;
  const signature = release.signature?.value;
  const valid = signature
    ? await requireNative().verifySignature(
        signatureMessage(config.runtimeVersion, Platform.OS, release.bundle.hash),
        signature,
        publicKeyForPlatform(certificate),
      )
    : false;
  if (!valid) {
    addLogEntry({
      level: "error",
      message: signature ? "The update signature is not valid for this app." : "The update is not signed; this app only accepts signed updates.",
      code: signature ? "SIGNATURE_INVALID" : "UNSIGNED",
      updateId: release.id,
    });
    void report("install_failed", release.id, { reason: signature ? "signature_invalid" : "unsigned" });
    throw new Error(signature ? "The update signature is not valid for this app." : "The update is not signed; this app only accepts signed updates.");
  }
}

/** Verifies the signature (when code signing is on), then downloads and checks SHA-256. The running bundle is untouched. */
export async function downloadUpdate(release: AvailableUpdate) {
  if (!/^[0-9a-f]{64}$/i.test(release.bundle.hash)) throw new Error("The update has no valid checksum.");
  await assertSigned(release);
  const nativeModule = requireNative();
  const poll = Platform.OS === "ios" ? nativeModule.getDownloadProgress : undefined;
  update({ downloadProgress: Platform.OS === "android" || poll ? 0 : null });
  setStatus("downloading", { releaseId: release.id });
  void report("download_started", release.id);
  const onProgress = (event: { releaseId: string; received: number; total: number }) => {
    const total = event.total > 0 ? event.total : release.bundle.size;
    if (event.releaseId === release.id && total > 0) update({ downloadProgress: Math.min(1, event.received / total) });
  };
  const progress = DeviceEventEmitter.addListener("FireOTADownloadProgress", onProgress);
  // iOS: poll the native download, since the module has no event emitter.
  const timer = poll
    ? setInterval(() => {
        poll(release.id)
          .then((value) => value && onProgress({ releaseId: release.id, ...value }))
          .catch(() => undefined);
      }, 200)
    : null;
  try {
    await nativeModule.downloadUpdate(release.bundle.url, release.bundle.hash.toLowerCase(), release.id);
  } catch (error) {
    setStatus("error", { releaseId: release.id, error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    progress.remove();
    if (timer) clearInterval(timer);
    update({ downloadProgress: null });
  }
  void report("download_completed", release.id);
  setStatus("downloaded", { releaseId: release.id });
}

/** Marks a downloaded update to load on the next start, or restarts now for "immediate". */
export async function installUpdate(release: AvailableUpdate, mode: InstallMode = "nextRestart") {
  await requireNative().installUpdate(release.id);
  setStatus("installed", { releaseId: release.id });
  if (mode === "immediate") await requireNative().restartApp();
}

/** Check + download + install in one call, honouring the configured install modes. */
export function sync(): Promise<CheckResult> {
  if (running) return running;
  running = (async () => {
    try {
      const result = await checkForUpdate();
      if (result.updateAvailable && result.release && (config.autoDownload || result.release.mandatory)) {
        await downloadUpdate(result.release);
        await installUpdate(
          result.release,
          result.release.mandatory ? config.mandatoryInstallMode : config.installMode,
        );
      }
      return result;
    } catch (error) {
      setStatus("error", { error: error instanceof Error ? error.message : String(error) });
      // Never crash the host app: it keeps running the bundle it already has.
      return { updateAvailable: false, reason: "error" };
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Restarts the app so a pending update loads now. */
export function reload() {
  return requireNative().restartApp();
}

/** Drops a downloaded-but-not-yet-applied update. */
export function clearPendingUpdate() {
  return requireNative().clearPending();
}

/** The release the app is running, or null for the bundle shipped in the binary. */
export async function getCurrentRelease() {
  const state = await requireNative().getState();
  return { releaseId: state.currentReleaseId, pendingReleaseId: state.pendingReleaseId, installationId: state.installationId };
}

export function getUpdateStatus(): UpdateStatus {
  return status;
}

/**
 * Configures the SDK. Call once, as early as possible (e.g. index.js or the root component).
 * Reaching this call proves the running bundle starts, so it is confirmed here; a bundle that
 * crashes before this point is rolled back automatically on the next launch.
 */
export function configure(options: FireOTAConfig): Promise<void> {
  // Safe to call more than once (e.g. index.js and <FireOTAProvider>): the first call wins.
  if (configuring) return configuring;
  configuring = doConfigure(options).catch((error: unknown) => {
    configuring = null;
    throw error;
  });
  return configuring;
}

function validateServerUrl(serverUrl: string) {
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new Error(`Invalid serverUrl: "${serverUrl}" is not a valid URL.`);
  }
  if (parsed.protocol === "https:") {
    return;
  }
  const isDev = typeof __DEV__ !== "undefined" ? Boolean(__DEV__) : false;
  const isAllowedLocal =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "10.0.2.2");

  if (!isDev || !isAllowedLocal) {
    throw new Error(
      `Invalid serverUrl: "${serverUrl}". FireOTA requires an HTTPS server URL in production. In development (__DEV__=true), http://localhost, http://127.0.0.1, and http://10.0.2.2 are allowed.`,
    );
  }
}

async function doConfigure(options: FireOTAConfig) {
  if (!options.appId || !options.serverUrl) {
    throw new Error("FireOTA.configure() needs appId and serverUrl (see fireota.config.js).");
  }
  validateServerUrl(options.serverUrl);
  const nativeModule = requireNative();
  const state = await nativeModule.getState();
  // Like Expo's "appVersion" policy: the store version of this build is its runtime version.
  const runtimeVersion = options.runtimeVersion || state.appVersion;
  if (!runtimeVersion) throw new Error("FireOTA could not read the app version; pass runtimeVersion.");
  config = {
    channel: "production",
    checkOnAppStart: true,
    autoDownload: true,
    installMode: "nextRestart",
    mandatoryInstallMode: "immediate",
    ...options,
    runtimeVersion,
  };
  update({
    configured: true,
    runtimeVersion,
    channel: config.channel,
    appVersion: state.appVersion,
    currentReleaseId: state.currentReleaseId,
    pendingReleaseId: state.pendingReleaseId,
  });

  if (state.failedReleaseId) {
    addLogEntry({
      level: "warn",
      message: `Rolled back unconfirmed release ${state.failedReleaseId}`,
      code: "LAUNCH_FAILED_ROLLBACK",
      updateId: state.failedReleaseId,
    });
    void report("rollback", state.failedReleaseId, { reason: "launch_not_confirmed" });
    void report("install_failed", state.failedReleaseId, { reason: "launch_not_confirmed" });
    await nativeModule.clearFailed();
  }
  if (state.isFirstRun && state.currentReleaseId) {
    addLogEntry({
      level: "info",
      message: `Confirmed launch of release ${state.currentReleaseId}`,
      code: "LAUNCH_SUCCESS",
      updateId: state.currentReleaseId,
    });
    await nativeModule.markSuccess();
    void report("install_succeeded", state.currentReleaseId);
  }
  if (config.checkOnAppStart) void sync();
}

export const FireOTA = {
  configure,
  subscribe,
  getSnapshot,
  checkForUpdate,
  downloadUpdate,
  installUpdate,
  sync,
  reload,
  clearPendingUpdate,
  getCurrentRelease,
  getUpdateStatus,
  readLogEntriesAsync,
  clearLogEntriesAsync,
};

export default FireOTA;
