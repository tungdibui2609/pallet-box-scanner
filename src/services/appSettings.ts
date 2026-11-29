import AsyncStorage from '@react-native-async-storage/async-storage';

export const STORAGE_KEY_DEFAULT_TARGET_BOX_QTY = 'config_default_target_box_qty';
export const STORAGE_KEY_AUTO_COMPLETE_PALLET_ON_FULL = 'config_auto_complete_pallet_on_full';
export const STORAGE_KEY_AUTO_TRANSCRIBE_VOICE = 'config_auto_transcribe_voice_on_stop';
export const STORAGE_KEY_STAMP_PALLET_STICKY = 'config_stamp_pallet_sticky_v1';
export const STORAGE_KEY_STAMP_PURE_VOICE_MODE = 'config_stamp_pure_voice_mode';
export const FALLBACK_TARGET_BOX_QTY = 30;

const pureVoiceModeListeners = new Set<(enabled: boolean) => void>();

export function subscribeStampPureVoiceMode(listener: (enabled: boolean) => void): () => void {
  pureVoiceModeListeners.add(listener);
  return () => {
    pureVoiceModeListeners.delete(listener);
  };
}

export async function getStampPureVoiceMode(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY_STAMP_PURE_VOICE_MODE);
    return raw === 'true';
  } catch {
    return false;
  }
}

export async function setStampPureVoiceMode(enabled: boolean): Promise<boolean> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY_STAMP_PURE_VOICE_MODE, enabled ? 'true' : 'false');
  } catch (err) {
    console.warn('[AppSettings] Không thể lưu stamp_pure_voice_mode:', err);
  }
  pureVoiceModeListeners.forEach(fn => {
    try {
      fn(enabled);
    } catch {}
  });
  return enabled;
}

export interface StampPalletStickyData {
  enabled: boolean;
  lastStt: string;
  targetQty: number;
  tag: string;
  notes: string;
}

export async function getStampPalletStickyData(): Promise<StampPalletStickyData> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY_STAMP_PALLET_STICKY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        enabled: !!parsed.enabled,
        lastStt: typeof parsed.lastStt === 'string' ? parsed.lastStt : '',
        targetQty: Number(parsed.targetQty) > 0 ? Number(parsed.targetQty) : FALLBACK_TARGET_BOX_QTY,
        tag: typeof parsed.tag === 'string' ? parsed.tag : '',
        notes: typeof parsed.notes === 'string' ? parsed.notes : '',
      };
    }
  } catch (err) {
    console.warn('[AppSettings] Không thể đọc stamp_pallet_sticky:', err);
  }
  return {
    enabled: false,
    lastStt: '',
    targetQty: FALLBACK_TARGET_BOX_QTY,
    tag: '',
    notes: '',
  };
}

export async function saveStampPalletStickyData(
  patch: Partial<StampPalletStickyData>
): Promise<StampPalletStickyData> {
  const current = await getStampPalletStickyData();
  const next: StampPalletStickyData = {
    ...current,
    ...patch,
  };
  try {
    await AsyncStorage.setItem(STORAGE_KEY_STAMP_PALLET_STICKY, JSON.stringify(next));
  } catch (err) {
    console.warn('[AppSettings] Không thể lưu stamp_pallet_sticky:', err);
  }
  return next;
}

/**
 * Lấy mục tiêu số thùng mặc định cho 1 Pallet từ AsyncStorage (mặc định là 30 nếu chưa cấu hình).
 */
export async function getDefaultTargetBoxQty(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY_DEFAULT_TARGET_BOX_QTY);
    if (raw) {
      const parsed = parseInt(raw, 10);
      if (!isNaN(parsed) && parsed > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[AppSettings] Không thể đọc default_target_box_qty:', err);
  }
  return FALLBACK_TARGET_BOX_QTY;
}

/**
 * Lưu mục tiêu số thùng mặc định cho 1 Pallet vào AsyncStorage.
 */
export async function setDefaultTargetBoxQty(qty: number): Promise<number> {
  const safeQty = Math.max(1, Math.floor(qty || FALLBACK_TARGET_BOX_QTY));
  try {
    await AsyncStorage.setItem(STORAGE_KEY_DEFAULT_TARGET_BOX_QTY, String(safeQty));
  } catch (err) {
    console.warn('[AppSettings] Không thể lưu default_target_box_qty:', err);
  }
  return safeQty;
}

/**
 * Lấy cài đặt ghi nhớ: Có tự động chốt Pallet khi quét đủ số lượng thùng mục tiêu hay không.
 * Mặc định: true (khi người dùng bật dấu tích sẽ tự động chốt khi đủ số thùng).
 */
export async function getAutoCompletePalletOnFull(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY_AUTO_COMPLETE_PALLET_ON_FULL);
    if (raw !== null) {
      return raw === 'true';
    }
  } catch (err) {
    console.warn('[AppSettings] Không thể đọc auto_complete_pallet_on_full:', err);
  }
  // Mặc định ban đầu bật true để tối ưu trải nghiệm công nhân
  return true;
}

/**
 * Lưu cài đặt ghi nhớ: Tự động chốt Pallet khi quét đủ số lượng thùng.
 */
export async function setAutoCompletePalletOnFull(enabled: boolean): Promise<boolean> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY_AUTO_COMPLETE_PALLET_ON_FULL, enabled ? 'true' : 'false');
  } catch (err) {
    console.warn('[AppSettings] Không thể lưu auto_complete_pallet_on_full:', err);
  }
  return enabled;
}

/**
 * Cài đặt: Có tự động gửi file ghi âm kiểm kê cho Gemini AI dịch ngay khi vừa nói xong không.
 * Mặc định: false (TẮT) — nói xong luôn lưu local để người dùng nghe lại trước, rồi tự bấm "Dịch" hoặc đồng bộ 1 lần.
 */
export async function getAutoTranscribeVoiceOnStop(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY_AUTO_TRANSCRIBE_VOICE);
    if (raw !== null) {
      return raw === 'true';
    }
  } catch (err) {
    console.warn('[AppSettings] Không thể đọc auto_transcribe_voice_on_stop:', err);
  }
  return false;
}

export async function setAutoTranscribeVoiceOnStop(enabled: boolean): Promise<boolean> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY_AUTO_TRANSCRIBE_VOICE, enabled ? 'true' : 'false');
  } catch (err) {
    console.warn('[AppSettings] Không thể lưu auto_transcribe_voice_on_stop:', err);
  }
  return enabled;
}
