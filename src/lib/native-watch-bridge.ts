export type NativeWatchSample = { ts: number | string; type: string; value: number; source: string; source_id?: string; external_id?: string; queue_id?: string; owner_user_id?: string };
export type NativeWatchStatus = { status: string; message: string; name?: string };
export type NativeWatchDevice = { address: string; name: string; rssi?: number };
type NativeWatch = {
  requestBluetoothPermissions: () => void; startScan?: () => void; stopScan?: () => void;
  connect: (address: string, name: string, userId: string) => void; setAccountId?: (userId: string) => void;
  disconnect: () => void; pendingCount?: () => number; requestPendingSamples?: () => void;
  acknowledgeSample?: (queueId: string) => void; _receive?: (json: string) => void;
};
declare global { interface Window { PaceWatch?: NativeWatch } }
let initialized = false;
export function isNativeWatchAvailable() { return typeof window !== "undefined" && typeof window.PaceWatch?.connect === "function"; }
export function setNativeWatchAccountId(userId: string | null) {
  if (!isNativeWatchAvailable()) return false;
  window.PaceWatch!.setAccountId?.(userId ?? "");
  return true;
}
export function initNativeWatchBridge(onSample?: (s: NativeWatchSample) => void, onStatus?: (s: NativeWatchStatus) => void,
  onDevice?: (d: NativeWatchDevice) => void, onScanStatus?: (s: NativeWatchStatus) => void, accountId?: string | null) {
  if (typeof window === "undefined" || initialized) return () => {};
  const native = window.PaceWatch;
  if (!native) return () => {};
  initialized = true;
  native._receive = (json: string) => {
    try {
      const e = JSON.parse(json) as { kind: string; sample?: NativeWatchSample; status?: NativeWatchStatus; device?: NativeWatchDevice };
      if (e.kind === "sample" && e.sample) onSample?.(e.sample);
      if (e.kind === "status" && e.status) onStatus?.(e.status);
      if (e.kind === "device" && e.device) onDevice?.(e.device);
      if (e.kind === "scan_status" && e.status) onScanStatus?.(e.status);
    } catch {}
  };
  native.setAccountId?.(accountId ?? "");
  native.requestPendingSamples?.();
  return () => { if (window.PaceWatch) window.PaceWatch._receive = undefined; initialized = false; };
}
export function acknowledgeNativeWatchSample(queueId: string) { if (!queueId || !isNativeWatchAvailable()) return false; window.PaceWatch!.acknowledgeSample?.(queueId); return true; }
export function startNativeWatchScan() { if (!isNativeWatchAvailable() || !window.PaceWatch!.startScan) return false; window.PaceWatch!.startScan(); return true; }
export function stopNativeWatchScan() { if (!isNativeWatchAvailable() || !window.PaceWatch!.stopScan) return false; window.PaceWatch!.stopScan(); return true; }
export function connectNativeWatch(address: string, name: string, userId: string) { if (!isNativeWatchAvailable() || !userId) return false; window.PaceWatch!.connect(address, name, userId); return true; }
export function disconnectNativeWatch() { if (!isNativeWatchAvailable()) return false; window.PaceWatch!.disconnect(); return true; }
export function requestNativeBluetoothPermissions() { if (!isNativeWatchAvailable()) return false; window.PaceWatch!.requestBluetoothPermissions(); return true; }
export function getPendingNativeWatchCount() { return window.PaceWatch?.pendingCount?.() ?? 0; }
