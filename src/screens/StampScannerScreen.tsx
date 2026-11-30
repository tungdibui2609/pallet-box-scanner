import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ScrollView, StatusBar,
  Alert, Modal, TextInput, ActivityIndicator, Vibration, Animated, Platform, AppState, NativeModules, Image,
  KeyboardAvoidingView, TouchableWithoutFeedback, Keyboard
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import TextRecognition from '@react-native-ml-kit/text-recognition';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../contexts/ThemeContext';
import { CalendarPickerModal } from '../components/operations/CalendarPickerModal';

import { Pallet, BoxLabel, ParsedStampData, StampFormat } from '../types';
import {
  getActivePallet, createNewPallet, completePallet,
  getBoxesByPallet, addStampBoxToPallet, deleteBox,
  getPalletByCode, activateExistingPallet, getStampDictionariesMap,
  getActiveStampFormat, cloneBoxToPallet, addStampBoxesBulkToPallet,
  updatePalletTagAndNotes, resetPalletBoxes, getDb
} from '../services/database';
import { parseStampText, decodeStamp } from '../services/stampParser';
import {
  syncStampDictionariesFromSupabase,
  getSupabaseClient,
  fetchPalletScanHistory,
  PalletScanHistoryItem,
  fetchStampProductAliases,
  StampProductAliasEntry,
} from '../services/supabase';
import {
  submitStampPhotoToQueue,
  fetchRecentStampQueue,
  StampQueueItemMobile,
  uploadMobileStampImageToGoogleDrive,
  enqueueStampPhotoForBackgroundSync,
  processBackgroundStampQueue,
  subscribeStampCorpusUpdated,
} from '../services/stampQueueService';
import {
  getDefaultTargetBoxQty,
  getAutoCompletePalletOnFull,
  setAutoCompletePalletOnFull,
  getStampPalletStickyData,
  saveStampPalletStickyData,
  getStampPureVoiceMode,
  setStampPureVoiceMode,
  subscribeStampPureVoiceMode,
} from '../services/appSettings';
import { getNextSTT } from '../utils/numberUtils';
import { suggestLine1Fixes, suggestLine2Fixes, diagnoseLine2Errors, searchStampCodesByAlias } from '../utils/stampSmartSuggest';

let VolumeManager: any = null;
if (NativeModules && NativeModules.VolumeManager) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    VolumeManager = require('react-native-volume-manager').VolumeManager;
  } catch (err) {
    console.warn('VolumeManager not linked:', err);
  }
}

export default function StampScannerScreen({ onNavigateToPallets }: { onNavigateToPallets: () => void }) {
  const { isDark } = useTheme();
  const styles = useMemo(() => getStampStyles(isDark), [isDark]);
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<any>(null);
  const cameraBoxSizeRef = useRef<{ width: number; height: number }>({ width: 340, height: 220 });

  const [activePallet, setActivePallet] = useState<Pallet | null>(null);
  const [boxes, setBoxes] = useState<BoxLabel[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [torch, setTorch] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(true);
  const [isAppActive, setIsAppActive] = useState(AppState.currentState === 'active');

  useEffect(() => {
    // Tự động kiểm tra và đẩy hàng đợi ảnh ngầm khi vào màn hình
    processBackgroundStampQueue().catch(() => {});

    const sub = AppState.addEventListener('change', (nextState) => {
      const active = nextState === 'active';
      setIsAppActive(active);
      if (active) {
        processBackgroundStampQueue().catch(() => {});
      } else {
        setTorch(false);
      }
    });
    return () => sub.remove();
  }, []);

  const [isKeyboardVisible, setKeyboardVisible] = useState(false);
  useEffect(() => {
    const showSub = Keyboard.addListener(
      Platform.OS === 'android' ? 'keyboardDidShow' : 'keyboardWillShow',
      () => setKeyboardVisible(true)
    );
    const hideSub = Keyboard.addListener(
      Platform.OS === 'android' ? 'keyboardDidHide' : 'keyboardWillHide',
      () => setKeyboardVisible(false)
    );
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const [stampPureVoiceMode, setStampPureVoiceModeState] = useState(false);
  const [pinPureLine1, setPinPureLine1] = useState(true);

  useEffect(() => {
    void getStampPureVoiceMode().then(setStampPureVoiceModeState);
    const unsubMode = subscribeStampPureVoiceMode(val => {
      setStampPureVoiceModeState(val);
    });
    const unsubCorpus = subscribeStampCorpusUpdated(corpus => {
      setHistoricalStampCorpus(corpus);
    });
    return () => {
      unsubMode();
      unsubCorpus();
    };
  }, []);

  const isCameraRunning = cameraEnabled && isAppActive && !!activePallet && !stampPureVoiceMode;
  const lastVolumeRef = useRef<number>(0.5);
  const captureHandlerRef = useRef<() => void>(() => {});

  function toggleCamera() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setCameraEnabled(prev => {
      if (prev) setTorch(false);
      return !prev;
    });
  }

  // Bấm nút Giảm âm lượng để chụp dấu mực
  useEffect(() => {
    if (!VolumeManager) return;
    let volumeListener: any = null;

    async function setupVolumeTrigger() {
      try {
        await VolumeManager.showNativeVolumeUI({ enabled: false });
        await VolumeManager.setVolume(0.5);
        lastVolumeRef.current = 0.5;

        volumeListener = VolumeManager.addVolumeListener(async (result: any) => {
          if (result.volume < lastVolumeRef.current) {
            captureHandlerRef.current?.();
          }
          lastVolumeRef.current = 0.5;
          await VolumeManager.setVolume(0.5, { showUI: false, playSound: false });
        });
      } catch (err) {
        console.warn('VolumeManager listener setup:', err);
      }
    }

    setupVolumeTrigger();

    return () => {
      if (volumeListener && typeof volumeListener.remove === 'function') {
        volumeListener.remove();
      }
      VolumeManager?.showNativeVolumeUI({ enabled: true })?.catch(() => {});
    };
  }, [activePallet]);

  // Pallet Modal
  const [isNewPalletModal, setIsNewPalletModal] = useState(false);
  const [newPalletCode, setNewPalletCode] = useState('');
  const [newPalletTag, setNewPalletTag] = useState('');
  const [newPalletNotes, setNewPalletNotes] = useState('');
  const [defaultTargetQty, setDefaultTargetQty] = useState(30);
  const [newTargetQty, setNewTargetQty] = useState('30');
  const [autoCompleteOnFull, setAutoCompleteOnFull] = useState(true);
  const [rememberPalletInfo, setRememberPalletInfo] = useState(false);
  const [lastSavedStt, setLastSavedStt] = useState('');

  // Chế độ Quét Nhanh Kho Đông (2-3 ảnh liên tiếp -> AI tổng hợp & tự nhảy STT+1)
  const [quickStampMode, setQuickStampMode] = useState(false);
  const [quickShots, setQuickShots] = useState<Array<{ id: string; photoUri: string; cropUri: string | null }>>([]);
  const [quickBoxCount, setQuickBoxCount] = useState('30');
  const [quickBoxWeight, setQuickBoxWeight] = useState('20');
  const [isQuickCapturing, setIsQuickCapturing] = useState(false);
  const [isQuickSubmitting, setIsQuickSubmitting] = useState(false);

  useEffect(() => {
    setQuickBoxCount(String(activePallet?.target_qty || defaultTargetQty || 30));
  }, [activePallet?.id, activePallet?.target_qty, defaultTargetQty]);

  useEffect(() => {
    void (async () => {
      const [def, autoChot, sticky, savedQuick] = await Promise.all([
        getDefaultTargetBoxQty(),
        getAutoCompletePalletOnFull(),
        getStampPalletStickyData(),
        AsyncStorage.getItem('config_quick_stamp_mode'),
      ]);
      setDefaultTargetQty(def);
      setNewTargetQty(String(sticky.enabled ? (sticky.targetQty || def) : def));
      setAutoCompleteOnFull(autoChot);
      setRememberPalletInfo(sticky.enabled);
      setLastSavedStt(sticky.lastStt || '');
      if (savedQuick === 'true') {
        setQuickStampMode(true);
      }
    })();
  }, []);

  const handleToggleQuickStampMode = async () => {
    const next = !quickStampMode;
    setQuickStampMode(next);
    try {
      await AsyncStorage.setItem('config_quick_stamp_mode', next ? 'true' : 'false');
    } catch {}
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    triggerSuccessBanner(
      next
        ? '⚡ Đã BẬT Quét Nhanh: Chụp 1-3 ảnh → 1 nút Xong tự nhảy STT+1'
        : 'Đã TẮT Quét Nhanh: Quay về quy trình quét chuẩn'
    );
  };

  const persistPalletStickyOnUse = async (
    code: string,
    qty: number,
    tag?: string | null,
    notes?: string | null
  ) => {
    const clean = (code || '').trim().toUpperCase();
    if (!clean) return;
    setLastSavedStt(clean);
    await saveStampPalletStickyData({
      enabled: rememberPalletInfo,
      lastStt: clean,
      ...(rememberPalletInfo
        ? {
            targetQty: qty || defaultTargetQty,
            tag: (tag || '').trim(),
            notes: (notes || '').trim(),
          }
        : {}),
    });
  };

  const openNewPalletModal = async (palletToEdit?: Pallet | null) => {
    const targetPallet = palletToEdit !== undefined ? palletToEdit : activePallet;
    const [def, autoChot, sticky] = await Promise.all([
      getDefaultTargetBoxQty(),
      getAutoCompletePalletOnFull(),
      getStampPalletStickyData(),
    ]);
    setDefaultTargetQty(def);
    setAutoCompleteOnFull(autoChot);
    setRememberPalletInfo(sticky.enabled);
    setLastSavedStt(sticky.lastStt || '');

    if (targetPallet) {
      setNewPalletCode(targetPallet.code || '');
      setNewPalletTag(targetPallet.tag || '');
      setNewPalletNotes(targetPallet.notes || '');
      setNewTargetQty(String(targetPallet.target_qty || def));
    } else if (sticky.enabled) {
      const nextStt = sticky.lastStt ? getNextSTT(sticky.lastStt) : '';
      setNewPalletCode(nextStt);
      setNewPalletTag(sticky.tag || '');
      setNewPalletNotes(sticky.notes || '');
      setNewTargetQty(String(sticky.targetQty || def));
    } else {
      setNewPalletCode('');
      setNewPalletTag('');
      setNewPalletNotes('');
      setNewTargetQty(String(def));
    }
    setIsNewPalletModal(true);
  };

  const handleToggleAutoComplete = async () => {
    const next = !autoCompleteOnFull;
    setAutoCompleteOnFull(next);
    await setAutoCompletePalletOnFull(next);
  };

  const handleToggleRememberPalletInfo = async () => {
    const next = !rememberPalletInfo;
    setRememberPalletInfo(next);
    const qty = parseInt(newTargetQty, 10) || defaultTargetQty;
    await saveStampPalletStickyData({
      enabled: next,
      ...(next
        ? {
            targetQty: qty,
            tag: newPalletTag.trim(),
            notes: newPalletNotes.trim(),
          }
        : {}),
    });
  };

  // Stamp Scanned Confirmation Modal
  const [pendingStamp, setPendingStamp] = useState<ParsedStampData | null>(null);
  const [pendingWeight, setPendingWeight] = useState('20');
  const [pendingCount, setPendingCount] = useState('1');
  const [isSaving, setIsSaving] = useState(false);

  // Manual Input Modal (hỗ trợ đọc giọng nói trực tiếp bằng nút Mic + gợi ý 10 dãy số trong ngày + nhiều dòng D1/D2 tự bù trừ SL)
  const [isManualModal, setIsManualModal] = useState(false);
  const [manualLine1, setManualLine1] = useState('');
  const [manualLine2, setManualLine2] = useState('');
  const [extraLine1Rows, setExtraLine1Rows] = useState<Array<{ id: string; value: string; qty: string }>>([]);
  const [extraLine2Rows, setExtraLine2Rows] = useState<Array<{ id: string; value: string; qty: string }>>([]);
  const [focusedRowTarget, setFocusedRowTarget] = useState<{ group: 'line1' | 'line2'; extraId: string | null }>({
    group: 'line1',
    extraId: null,
  });
  const [activeSuggestInputKey, setActiveSuggestInputKey] = useState<string | null>(null);
  const [pureProofPhotoUris, setPureProofPhotoUris] = useState<string[]>([]);
  const [isPureBurstCameraVisible, setIsPureBurstCameraVisible] = useState(false);
  const [burstFlash, setBurstFlash] = useState<'off' | 'on'>('off');
  const [burstCapturing, setBurstCapturing] = useState(false);
  const [burstBlink, setBurstBlink] = useState(false);
  const burstCameraRef = useRef<CameraView | null>(null);
  const [lastManualLine1, setLastManualLine1] = useState('');
  const [manualWeight, setManualWeight] = useState('20');
  const [manualCount, setManualCount] = useState('1');
  const [dailyStampHistory, setDailyStampHistory] = useState<
    Array<{ line1: string; line2: string; productTitle: string; traceSummary: string; updatedAt: string }>
  >([]);
  const [historicalStampCorpus, setHistoricalStampCorpus] = useState<{
    line1List: Array<{ line1: string; productTitle?: string }>;
    line2List: string[];
  }>({ line1List: [], line2List: [] });
  const [activeVoiceField, setActiveVoiceField] = useState<string | null>(null);
  const activeVoiceFieldRef = useRef<string | null>(null);
  const manualLine1InputRef = useRef<any>(null);
  const manualLine2InputRef = useRef<any>(null);
  const extraRowInputRefs = useRef<Record<string, any>>({});

  const DAILY_STAMP_HISTORY_KEY = 'daily_stamp_history_v1';
  const getTodayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  useEffect(() => {
    void (async () => {
      try {
        const raw = await AsyncStorage.getItem(DAILY_STAMP_HISTORY_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.date === getTodayKey() && Array.isArray(parsed.items)) {
            setDailyStampHistory(parsed.items.slice(0, 10));
            if (parsed.items[0]?.line1) {
              setLastManualLine1(parsed.items[0].line1);
            }
          }
        }
      } catch {}

      // 1. Nạp cache lịch sử dấu đóng đã đồng bộ từ Server + SQLite local (boxes & cloud_boxes_cache - dữ liệu LOT đã tải về)
      const l1Map = new Map<string, { line1: string; productTitle?: string }>();
      const l2Set = new Set<string>();
      const normL1Key = (raw: string) => {
        const d = String(raw || '').replace(/[^0-9]/g, '');
        if (!d) return '';
        return d.length > 12 ? `${d.slice(0, 12)}-${d.slice(12)}` : d;
      };
      const addL1 = (raw: string, title?: string) => {
        const k = normL1Key(raw);
        if (!k || k.replace(/[^0-9]/g, '').length < 10) return;
        const existing = l1Map.get(k);
        if (!existing) {
          l1Map.set(k, { line1: k, productTitle: title || undefined });
        } else if (!existing.productTitle && title) {
          l1Map.set(k, { line1: k, productTitle: title });
        }
      };

      // 1a. Ưu tiên cao nhất: các thùng vừa quét trong SQLite local (bảng boxes)
      try {
        const db = await getDb();
        const localBoxes = await db.getAllAsync<{ stamp_line1: string | null; stamp_line2: string | null; product_name: string | null }>(
          `SELECT stamp_line1, stamp_line2, product_name FROM boxes WHERE (stamp_line1 IS NOT NULL AND stamp_line1 != '') OR (stamp_line2 IS NOT NULL AND stamp_line2 != '') ORDER BY created_at DESC LIMIT 300`
        );
        localBoxes.forEach(r => {
          if (r.stamp_line1 && r.stamp_line1 !== 'CHỜ GIẢI MÃ AI') {
            addL1(r.stamp_line1, r.product_name || undefined);
          }
          const l2 = String(r.stamp_line2 || '').replace(/[^0-9]/g, '');
          if (l2.length === 16) l2Set.add(l2);
        });
      } catch {}

      // 1b. Dữ liệu con dấu đã tải về trong AsyncStorage
      try {
        const cachedCloud = await AsyncStorage.getItem('cached_stamp_corpus_v1');
        if (cachedCloud) {
          const parsedCloud = JSON.parse(cachedCloud);
          if (Array.isArray(parsedCloud?.line1List)) {
            parsedCloud.line1List.forEach((x: any) => {
              if (x?.line1) addL1(x.line1, x.productTitle || undefined);
            });
          }
          if (Array.isArray(parsedCloud?.line2List)) {
            parsedCloud.line2List.forEach((x: any) => {
              const l2 = String(x || '').replace(/[^0-9]/g, '');
              if (l2.length === 16) l2Set.add(l2);
            });
          }
        }
      } catch {}

      // 1c. Dữ liệu LOT & tem thùng đã tải về ngoại tuyến (bảng cloud_boxes_cache)
      try {
        const db = await getDb();
        const cloudBoxes = await db.getAllAsync<{ stamp_line1: string | null; stamp_line2: string | null; product_name: string | null }>(
          `SELECT stamp_line1, stamp_line2, product_name FROM cloud_boxes_cache WHERE (stamp_line1 IS NOT NULL AND stamp_line1 != '') OR (stamp_line2 IS NOT NULL AND stamp_line2 != '') ORDER BY created_at DESC LIMIT 600`
        );
        cloudBoxes.forEach(r => {
          if (r.stamp_line1 && r.stamp_line1 !== 'CHỜ GIẢI MÃ AI') {
            addL1(r.stamp_line1, r.product_name || undefined);
          }
          const l2 = String(r.stamp_line2 || '').replace(/[^0-9]/g, '');
          if (l2.length === 16) l2Set.add(l2);
        });
      } catch {}

      setHistoricalStampCorpus({
        line1List: Array.from(l1Map.values()),
        line2List: Array.from(l2Set),
      });

      // Tự động điền sẵn cặp Dòng 1 & Dòng 2 của lần quét gần nhất khi mới mở màn hình (nếu ô đang trống)
      const latestL1 = Array.from(l1Map.values())[0]?.line1 || '';
      const latestL2 = Array.from(l2Set)[0] || '';
      if (latestL1) {
        setManualLine1(prev => (prev ? prev : latestL1));
        setLastManualLine1(prev => (prev ? prev : latestL1));
      }
      if (latestL2) {
        setManualLine2(prev => (prev ? prev : latestL2));
      }

      // 2. Nếu có mạng: gọi 1 RPC siêu nhẹ (~1 KB) lấy toàn bộ lịch sử dấu đóng duy nhất đã gộp trùng trên Server
      try {
        const client = await getSupabaseClient();
        const rpcRes = await client.rpc('get_distinct_stamp_corpus', { p_system_code: 'KHO_DONG_LANH' });
        if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === 'object') {
          const dataObj: any = rpcRes.data;
          let hasNew = false;
          if (Array.isArray(dataObj.line1List)) {
            dataObj.line1List.forEach((x: any) => {
              if (x?.line1) {
                const beforeSize = l1Map.size;
                addL1(String(x.line1), x.productTitle || undefined);
                if (l1Map.size > beforeSize) hasNew = true;
              }
            });
          }
          if (Array.isArray(dataObj.line2List)) {
            dataObj.line2List.forEach((x: any) => {
              const l2 = String(x || '').replace(/[^0-9]/g, '');
              if (l2.length === 16 && !l2Set.has(l2)) {
                l2Set.add(l2);
                hasNew = true;
              }
            });
          }
          if (hasNew || l2Set.size > 0) {
            const merged = {
              line1List: Array.from(l1Map.values()).slice(0, 500),
              line2List: Array.from(l2Set).slice(0, 1000),
            };
            setHistoricalStampCorpus(merged);
            if (merged.line1List[0]?.line1) {
              setManualLine1(prev => (prev ? prev : merged.line1List[0].line1));
              setLastManualLine1(prev => (prev ? prev : merged.line1List[0].line1));
            }
            if (merged.line2List[0]) {
              setManualLine2(prev => (prev ? prev : merged.line2List[0]));
            }
            await AsyncStorage.setItem('cached_stamp_corpus_v1', JSON.stringify(merged));
          }
        }
      } catch {}
    })();
  }, []);

  const recordDailyStampHistory = async (
    line1: string,
    line2: string,
    productTitle?: string | null,
    traceSummary?: string | null
  ) => {
    const l1 = (line1 || '').trim();
    const l2 = (line2 || '').trim();
    if (!l1 && !l2) return;
    const today = getTodayKey();
    setDailyStampHistory(prev => {
      const deduped = prev.filter(item => !(item.line1 === l1 && item.line2 === l2));
      const next = [
        {
          line1: l1,
          line2: l2,
          productTitle: (productTitle || '').trim(),
          traceSummary: (traceSummary || '').trim(),
          updatedAt: new Date().toISOString(),
        },
        ...deduped,
      ].slice(0, 10);
      AsyncStorage.setItem(DAILY_STAMP_HISTORY_KEY, JSON.stringify({ date: today, items: next })).catch(() => {});
      return next;
    });
  };

  const getOptionalSpeechModule = () => {
    try {
      // Kiểm tra bằng requireOptionalNativeModule trước để trong Expo Go trả về null êm ru, không ném RedBox Error
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { requireOptionalNativeModule } = require('expo-modules-core');
      const nativeMod = requireOptionalNativeModule?.('ExpoSpeechRecognition');
      if (!nativeMod) return null;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('expo-speech-recognition')?.ExpoSpeechRecognitionModule || null;
    } catch {
      return null;
    }
  };

  const stopManualSpeech = () => {
    try {
      const mod = getOptionalSpeechModule();
      mod?.stop?.();
    } catch {}
    activeVoiceFieldRef.current = null;
    setActiveVoiceField(null);
  };

  useEffect(() => {
    let subs: Array<{ remove?: () => void }> = [];
    try {
      const mod = getOptionalSpeechModule();
      if (mod?.addListener) {
        subs = [
          mod.addListener('result', (event: any) => {
            const field = activeVoiceFieldRef.current;
            if (!field) return;
            const transcript = String(event?.results?.[0]?.transcript || '');
            if (!transcript) return;
            const isL1 = field === 'line1' || field.startsWith('line1_extra:');
            const cleaned = sanitizeVoiceStampInput(transcript, isL1);
            if (field === 'line1') {
              setManualLine1(cleaned);
            } else if (field === 'line2') {
              setManualLine2(cleaned);
            } else if (field.startsWith('line1_extra:')) {
              const rowId = field.slice('line1_extra:'.length);
              setExtraLine1Rows(prev => prev.map(r => (r.id === rowId ? { ...r, value: cleaned } : r)));
            } else if (field.startsWith('line2_extra:')) {
              const rowId = field.slice('line2_extra:'.length);
              setExtraLine2Rows(prev => prev.map(r => (r.id === rowId ? { ...r, value: cleaned } : r)));
            }
          }),
          mod.addListener('end', () => {
            activeVoiceFieldRef.current = null;
            setActiveVoiceField(null);
          }),
          mod.addListener('error', () => {
            activeVoiceFieldRef.current = null;
            setActiveVoiceField(null);
          }),
        ];
      }
    } catch {}
    return () => {
      subs.forEach(s => {
        try {
          s?.remove?.();
        } catch {}
      });
    };
  }, []);

  const focusVoiceTargetInput = (field: string) => {
    if (field === 'line1') manualLine1InputRef.current?.focus();
    else if (field === 'line2') manualLine2InputRef.current?.focus();
    else extraRowInputRefs.current[field]?.focus();
  };

  const handleToggleManualVoice = async (field: string) => {
    setActiveSuggestInputKey(field);
    if (activeVoiceFieldRef.current === field) {
      stopManualSpeech();
      return;
    }
    if (activeVoiceFieldRef.current) {
      stopManualSpeech();
    }

    const mod = getOptionalSpeechModule();
    if (!mod || typeof mod.start !== 'function') {
      // Đang chạy trong Expo Go (chưa build APK): nhảy con trỏ vào đúng ô để dùng Mic bàn phím Gboard
      focusVoiceTargetInput(field);
      triggerSuccessBanner('🎤 Expo Go: bấm Mic góc phải bàn phím (Bản APK sẽ thu trực tiếp không bật phím)');
      return;
    }

    try {
      const perm = await mod.requestPermissionsAsync();
      if (!perm?.granted) {
        Alert.alert('Thiếu quyền Micro', 'Vui lòng cấp quyền Micro để đọc dãy số trực tiếp.');
        return;
      }
      Keyboard.dismiss();
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      activeVoiceFieldRef.current = field;
      setActiveVoiceField(field);
      mod.start({
        lang: 'vi-VN',
        interimResults: true,
        continuous: false,
      });
    } catch {
      focusVoiceTargetInput(field);
    }
  };

  const handleAddExtraLine1Row = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const newId = `l1_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    setExtraLine1Rows(prev => [...prev, { id: newId, value: '', qty: '' }]);
    setFocusedRowTarget({ group: 'line1', extraId: newId });
    setActiveSuggestInputKey(`line1_extra:${newId}`);
  };

  const handleAddExtraLine2Row = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const newId = `l2_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    setExtraLine2Rows(prev => [...prev, { id: newId, value: '', qty: '' }]);
    setFocusedRowTarget({ group: 'line2', extraId: newId });
    setActiveSuggestInputKey(`line2_extra:${newId}`);
  };

  const handleApplyDailyHistoryChip = (h: { line1: string; line2: string }, onlyL1 = false) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    Keyboard.dismiss();
    if (onlyL1) {
      if (focusedRowTarget.group === 'line1' && focusedRowTarget.extraId) {
        const exists = extraLine1Rows.some(r => r.id === focusedRowTarget.extraId);
        if (exists) {
          setExtraLine1Rows(prev => prev.map(r => (r.id === focusedRowTarget.extraId ? { ...r, value: h.line1 } : r)));
          return;
        }
      }
      const emptyL1 = extraLine1Rows.find(r => !r.value.trim());
      if (emptyL1) {
        setExtraLine1Rows(prev => prev.map(r => (r.id === emptyL1.id ? { ...r, value: h.line1 } : r)));
        return;
      }
      setManualLine1(h.line1);
      return;
    }

    if (focusedRowTarget.group === 'line1' && focusedRowTarget.extraId) {
      const exists = extraLine1Rows.some(r => r.id === focusedRowTarget.extraId);
      if (exists) {
        setExtraLine1Rows(prev => prev.map(r => (r.id === focusedRowTarget.extraId ? { ...r, value: h.line1 } : r)));
        if (!manualLine2.trim() && h.line2) setManualLine2(h.line2);
        return;
      }
    }
    if (focusedRowTarget.group === 'line2' && focusedRowTarget.extraId) {
      const exists = extraLine2Rows.some(r => r.id === focusedRowTarget.extraId);
      if (exists) {
        setExtraLine2Rows(prev => prev.map(r => (r.id === focusedRowTarget.extraId ? { ...r, value: h.line2 } : r)));
        if (!manualLine1.trim() && h.line1) setManualLine1(h.line1);
        return;
      }
    }
    const emptyL1 = extraLine1Rows.find(r => !r.value.trim());
    if (emptyL1) {
      setExtraLine1Rows(prev => prev.map(r => (r.id === emptyL1.id ? { ...r, value: h.line1 } : r)));
      if (!manualLine2.trim() && h.line2) setManualLine2(h.line2);
      return;
    }
    const emptyL2 = extraLine2Rows.find(r => !r.value.trim());
    if (emptyL2) {
      setExtraLine2Rows(prev => prev.map(r => (r.id === emptyL2.id ? { ...r, value: h.line2 } : r)));
      if (!manualLine1.trim() && h.line1) setManualLine1(h.line1);
      return;
    }
    setManualLine1(h.line1);
    setManualLine2(h.line2);
  };

  const handlePrimaryQtyManualEdit = (group: 'line1' | 'line2', rawText: string, totalTarget: number) => {
    const cleanNum = parseInt(rawText.replace(/[^0-9]/g, ''), 10);
    const pQty = isNaN(cleanNum) ? 0 : Math.min(totalTarget, Math.max(0, cleanNum));
    if (group === 'line1') {
      setExtraLine1Rows(prev => {
        if (prev.length === 0) return prev;
        const othersExceptFirst = prev.slice(1).reduce((acc, r) => acc + (parseInt(r.qty, 10) || 0), 0);
        const remForFirstExtra = Math.max(0, totalTarget - pQty - othersExceptFirst);
        return prev.map((r, i) => (i === 0 ? { ...r, qty: String(remForFirstExtra) } : r));
      });
    } else {
      setExtraLine2Rows(prev => {
        if (prev.length === 0) return prev;
        const othersExceptFirst = prev.slice(1).reduce((acc, r) => acc + (parseInt(r.qty, 10) || 0), 0);
        const remForFirstExtra = Math.max(0, totalTarget - pQty - othersExceptFirst);
        return prev.map((r, i) => (i === 0 ? { ...r, qty: String(remForFirstExtra) } : r));
      });
    }
  };

  const buildStampBatchesFromMultiRows = (totalTarget: number): {
    batches: Array<{ line1: string; line2: string; count: number }>;
    error?: string;
  } => {
    const cleanL1 = sanitizeVoiceStampInput(manualLine1, true);
    const cleanL2 = sanitizeVoiceStampInput(manualLine2, false);
    const sumExtraL1 = extraLine1Rows.reduce((acc, r) => acc + (parseInt(r.qty, 10) || 0), 0);
    const sumExtraL2 = extraLine2Rows.reduce((acc, r) => acc + (parseInt(r.qty, 10) || 0), 0);
    const l1PrimaryQty = Math.max(0, totalTarget - sumExtraL1);
    const l2PrimaryQty = Math.max(0, totalTarget - sumExtraL2);

    for (let i = 0; i < extraLine1Rows.length; i++) {
      const r = extraLine1Rows[i];
      const v = sanitizeVoiceStampInput(r.value, true);
      const q = parseInt(r.qty, 10) || 0;
      if (v && q <= 0) {
        return { batches: [], error: `Vui lòng nhập số lượng thùng (SL) cho Dòng 1 #${i + 2}.` };
      }
      if (!v && q > 0) {
        return { batches: [], error: `Vui lòng nhập mã số cho Dòng 1 #${i + 2} (đang điền ${q} thùng).` };
      }
    }

    for (let j = 0; j < extraLine2Rows.length; j++) {
      const r = extraLine2Rows[j];
      const v = sanitizeVoiceStampInput(r.value, false);
      const q = parseInt(r.qty, 10) || 0;
      if (v && q <= 0) {
        return { batches: [], error: `Vui lòng nhập số lượng thùng (SL) cho Dòng 2 #${j + 2}.` };
      }
      if (!v && q > 0) {
        return { batches: [], error: `Vui lòng nhập dãy 16 số cho Dòng 2 #${j + 2} (đang điền ${q} thùng).` };
      }
    }

    const activeExtraL1 = extraLine1Rows
      .map(r => ({ value: sanitizeVoiceStampInput(r.value, true), qty: parseInt(r.qty, 10) || 0 }))
      .filter(r => r.value && r.qty > 0);
    const activeExtraL2 = extraLine2Rows
      .map(r => ({ value: sanitizeVoiceStampInput(r.value, false), qty: parseInt(r.qty, 10) || 0 }))
      .filter(r => r.value && r.qty > 0);

    if (activeExtraL1.length > 0 && l1PrimaryQty <= 0) {
      return {
        batches: [],
        error: `Tổng số lượng các dòng thêm đang vượt quá ${totalTarget} thùng (Dòng 1 #1 còn 0 thùng). Vui lòng kiểm tra lại số lượng.`,
      };
    }
    if (activeExtraL2.length > 0 && l2PrimaryQty <= 0) {
      return {
        batches: [],
        error: `Tổng số lượng các dòng thêm đang vượt quá ${totalTarget} thùng (Dòng 2 #1 còn 0 thùng). Vui lòng kiểm tra lại số lượng.`,
      };
    }

    const allL1 = [{ value: cleanL1, qty: activeExtraL1.length > 0 ? l1PrimaryQty : totalTarget }, ...activeExtraL1];
    const allL2 = [{ value: cleanL2, qty: activeExtraL2.length > 0 ? l2PrimaryQty : totalTarget }, ...activeExtraL2];

    if (!allL1[0].value && !allL2[0].value) {
      return { batches: [], error: 'Vui lòng đọc hoặc chọn ít nhất 1 dòng số đóng dấu.' };
    }

    if (allL1.length === 1 && allL2.length === 1) {
      return {
        batches: [{ line1: allL1[0].value, line2: allL2[0].value, count: totalTarget }],
      };
    }
    if (allL1.length > 1 && allL2.length === 1) {
      return {
        batches: allL1.map(r => ({ line1: r.value, line2: allL2[0].value, count: r.qty })),
      };
    }
    if (allL1.length === 1 && allL2.length > 1) {
      return {
        batches: allL2.map(r => ({ line1: allL1[0].value, line2: r.value, count: r.qty })),
      };
    }

    const maxLen = Math.max(allL1.length, allL2.length);
    const paired: Array<{ line1: string; line2: string; count: number }> = [];
    for (let k = 0; k < maxLen; k++) {
      const r1 = allL1[k] || allL1[0];
      const r2 = allL2[k] || allL2[0];
      const c = (allL2[k]?.qty ?? allL1[k]?.qty) || 1;
      paired.push({ line1: r1.value, line2: r2.value, count: c });
    }
    return { batches: paired };
  };

  const sanitizeVoiceStampInput = (raw: string, allowDash: boolean): string => {
    if (!raw) return '';
    let s = raw.toLowerCase();
    const replacements: Array<[RegExp, string]> = [
      [/\b(gạch\s*ngang|gạch|trừ)\b/g, ''],
      [/\b(không|ko|linh)\b/g, '0'],
      [/\b(một|mốt)\b/g, '1'],
      [/\b(hai)\b/g, '2'],
      [/\b(ba)\b/g, '3'],
      [/\b(bốn|tư)\b/g, '4'],
      [/\b(năm|lăm)\b/g, '5'],
      [/\b(sáu)\b/g, '6'],
      [/\b(bảy|bẩy)\b/g, '7'],
      [/\b(tám)\b/g, '8'],
      [/\b(chín)\b/g, '9'],
    ];
    for (const [re, val] of replacements) {
      s = s.replace(re, val);
    }
    const digits = s.replace(/[^0-9]/g, '');
    if (allowDash && digits.length > 12) {
      return `${digits.slice(0, 12)}-${digits.slice(12)}`;
    }
    return digits;
  };

  // Clone Existing Box Modal
  const [cloneModalVisible, setCloneModalVisible] = useState(false);
  const [cloneSampleBox, setCloneSampleBox] = useState<BoxLabel | null>(null);
  const [cloneCount, setCloneCount] = useState('1');
  const [isCloning, setIsCloning] = useState(false);

  // Success Feedback Banner
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const bannerAnim = useRef(new Animated.Value(0)).current;

  // Offline Stamp Dictionary Map & Active Template
  const [dictMap, setDictMap] = useState<Record<string, Record<string, string>>>({});
  const [activeFormat, setActiveFormat] = useState<StampFormat | null>(null);
  const [syncingRules, setSyncingRules] = useState(false);

  // Gửi ảnh lên Web Mẹ (Google Drive + Gemini AI)
  const [isCapturingForWeb, setIsCapturingForWeb] = useState(false);
  const [isSendToWebModal, setIsSendToWebModal] = useState(false);
  const [sendPhotoUri, setSendPhotoUri] = useState<string | null>(null);
  const [sendPhotoCropUri, setSendPhotoCropUri] = useState<string | null>(null);
  const [sendBoxCount, setSendBoxCount] = useState('30');
  const [sendBoxWeight, setSendBoxWeight] = useState('20');
  const [isSendingToWeb, setIsSendingToWeb] = useState(false);

  // Lịch sử các Pallet đã tạo / gửi lên Server (có lọc thời gian, chọn ngày & nhân viên)
  const [isQueueHistoryModal, setIsQueueHistoryModal] = useState(false);
  const [palletHistory, setPalletHistory] = useState<PalletScanHistoryItem[]>([]);
  const [historyDaysFilter, setHistoryDaysFilter] = useState<1 | 3 | 7 | 0>(1);
  const [historySelectedDates, setHistorySelectedDates] = useState<string[]>([]);
  const [isHistoryCalendarOpen, setIsHistoryCalendarOpen] = useState(false);
  const [historyAvailableDateKeys, setHistoryAvailableDateKeys] = useState<string[]>([]);
  const [historyCreatorFilter, setHistoryCreatorFilter] = useState<string>('ALL');
  const [showHistoryStats, setShowHistoryStats] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [currentUserName, setCurrentUserName] = useState<string | null>(null);
  const [isLoadingQueueHistory, setIsLoadingQueueHistory] = useState(false);

  // Danh mục bắc cầu Tên viết tắt (aliases) -> Mã Dòng 1 (special_12)
  const [stampProductAliases, setStampProductAliases] = useState<StampProductAliasEntry[]>([]);

  useEffect(() => {
    let mounted = true;
    const CACHE_KEY = 'stamp_product_aliases_cache_v1';

    async function loadAliases() {
      try {
        const cached = await AsyncStorage.getItem(CACHE_KEY);
        if (mounted && cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            setStampProductAliases(parsed);
          }
        }
      } catch {}

      try {
        const storedSys = await AsyncStorage.getItem('config_system_code');
        const list = await fetchStampProductAliases(storedSys || 'KHO_DONG_LANH');
        if (mounted && list.length > 0) {
          setStampProductAliases(list);
          AsyncStorage.setItem(CACHE_KEY, JSON.stringify(list)).catch(() => {});
        }
      } catch {}
    }

    loadAliases();
    return () => {
      mounted = false;
    };
  }, []);

  // ── Lắng nghe Realtime Web Mẹ duyệt Pallet con dấu ───────────
  useEffect(() => {
    let channel: any = null;
    let isMounted = true;

    async function setupQueueRealtime() {
      try {
        const client = await getSupabaseClient();
        const storedSys = await AsyncStorage.getItem('config_system_code');
        const systemCode = storedSys || 'KHO_DONG_LANH';

        channel = client
          .channel('stamp_queue_mobile_realtime')
          .on(
            'postgres_changes',
            {
              event: 'UPDATE',
              schema: 'public',
              table: 'stamp_scan_queue',
              filter: `system_code=eq.${systemCode}`,
            },
            (payload: any) => {
              if (!isMounted) return;
              const updated = payload?.new;
              if (updated && updated.status === 'approved') {
                try {
                  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                  Vibration.vibrate([0, 200, 100, 200]);
                } catch {}
                triggerSuccessBanner(`🎉 Server đã duyệt Pallet STT ${updated.pallet_stt} (${updated.box_count} thùng)!`);
                Alert.alert(
                  '🎉 Server Đã Duyệt Pallet!',
                  `Pallet STT ${updated.pallet_stt} (${updated.box_count} thùng) đã được văn phòng duyệt tạo thành công và lưu ảnh trên Server!`,
                  [{ text: 'Đã hiểu', style: 'default' }]
                );
              }
            }
          )
          .subscribe();
      } catch (err) {
        console.warn('[RealtimeQueue] Lỗi đăng ký realtime:', err);
      }
    }

    setupQueueRealtime();
    return () => {
      isMounted = false;
      if (channel) {
        channel.unsubscribe();
      }
    };
  }, []);

  async function handleSyncStampRules() {
    if (syncingRules) return;
    setSyncingRules(true);
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      const res = await syncStampDictionariesFromSupabase();
      if (res.success) {
        await refreshStampRules();
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        Alert.alert('Thành công', res.message || `Đã tải ${res.count} quy tắc dấu đóng mới nhất về máy.`);
      } else {
        Alert.alert('Không thể tải', res.message || 'Vui lòng kiểm tra kết nối mạng.');
      }
    } catch (e: any) {
      Alert.alert('Lỗi', e?.message || 'Không thể tải quy tắc dấu đóng.');
    } finally {
      setSyncingRules(false);
    }
  }

  useEffect(() => {
    loadActivePallet();
    refreshStampRules();
  }, []);

  async function refreshStampRules() {
    try {
      const [map, fmt] = await Promise.all([
        getStampDictionariesMap(),
        getActiveStampFormat()
      ]);
      setDictMap(map);
      setActiveFormat(fmt);
    } catch (e) {
      console.warn('Lỗi nạp từ điển con dấu:', e);
    }
  }

  async function loadActivePallet() {
    try {
      const pallet = await getActivePallet();
      if (pallet) {
        const boxList = await getBoxesByPallet(pallet.id);
        setActivePallet(pallet);
        setBoxes(boxList);
      } else {
        setActivePallet(null);
        setBoxes([]);
      }
    } catch (e: any) {
      console.error('Error loading pallet:', e);
    }
  }

  function triggerSuccessBanner(text: string) {
    setSuccessBanner(text);
    Animated.sequence([
      Animated.timing(bannerAnim, { toValue: 1, duration: 250, useNativeDriver: true }),
      Animated.delay(2200),
      Animated.timing(bannerAnim, { toValue: 0, duration: 250, useNativeDriver: true })
    ]).start(() => setSuccessBanner(null));
  }

  // ── Chụp nhanh 1-3 tấm liên tiếp không popup (Chế độ Quét Nhanh Kho Đông) ──
  async function handleQuickStampCapture() {
    if (!activePallet) {
      Alert.alert(
        'Chưa có Pallet',
        'Vui lòng nhập Số Thứ Tự (STT) Pallet trước khi chụp nhanh!',
        [
          { text: 'Huỷ', style: 'cancel' },
          { text: 'Nhập STT Pallet', onPress: () => openNewPalletModal() }
        ]
      );
      return;
    }
    if (!cameraEnabled) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setCameraEnabled(true);
      return;
    }
    if (quickShots.length >= 3) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      triggerSuccessBanner('Đã đủ 3 ảnh — bấm nút [Xong] bên dưới để gửi AI & sang Pallet mới!');
      return;
    }
    if (!cameraRef.current || isQuickCapturing || isScanning) return;

    try {
      setIsQuickCapturing(true);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.85,
        skipProcessing: false,
      });
      if (!photo?.uri) throw new Error('Không chụp được ảnh');

      let cropUri: string | null = null;
      try {
        const imgW = photo.width || 0;
        const imgH = photo.height || 0;
        const { width: boxW, height: boxH } = cameraBoxSizeRef.current;
        if (imgW > 100 && imgH > 100 && boxW > 0 && boxH > 0) {
          const scale = Math.max(boxW / imgW, boxH / imgH);
          const visW = boxW / scale;
          const visH = boxH / scale;
          const visX = Math.max(0, (imgW - visW) / 2);
          const visY = Math.max(0, (imgH - visH) / 2);
          const cropW = Math.min(imgW, Math.round(visW * 0.98));
          const cropH = Math.min(imgH, Math.round(visH * 0.74));
          const originX = Math.max(0, Math.min(imgW - cropW, Math.round(visX + (visW - cropW) / 2)));
          const originY = Math.max(0, Math.min(imgH - cropH, Math.round(visY + (visH - cropH) / 2)));

          const cropped = await ImageManipulator.manipulateAsync(
            photo.uri,
            [{ crop: { originX, originY, width: cropW, height: cropH } }],
            { compress: 0.8, format: ImageManipulator.SaveFormat.JPEG }
          );
          cropUri = cropped.uri;
        }
      } catch {}

      const shotId = `mqshot_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
      setQuickShots(prev => {
        const next = [...prev, { id: shotId, photoUri: photo.uri, cropUri }];
        triggerSuccessBanner(`📸 Đã chụp ảnh ${next.length}/3 cho Pallet ${activePallet.code}`);
        return next;
      });
    } catch (e: any) {
      Alert.alert('Lỗi chụp nhanh', e?.message || 'Không chụp được ảnh');
    } finally {
      setIsQuickCapturing(false);
    }
  }

  async function handleQuickFinishPallet() {
    if (!activePallet || quickShots.length === 0 || isQuickSubmitting) return;
    try {
      setIsQuickSubmitting(true);
      const completedId = activePallet.id;
      const completedCode = activePallet.code.trim().toUpperCase();
      const palletTag = activePallet.tag || null;
      const palletNotes = activePallet.notes || null;
      const count = Math.max(1, activePallet.target_qty || defaultTargetQty || 30);
      const weight = 20;
      const shots = [...quickShots];

      const primary = shots[0];
      const extras = shots.slice(1).map(s => ({
        photoUri: s.photoUri,
        cropPhotoUri: s.cropUri,
      }));

      // 1. Đưa bộ 1-3 ảnh vào hàng đợi đồng bộ ngầm (offline-first 0ms)
      await enqueueStampPhotoForBackgroundSync({
        photoUri: primary.photoUri,
        cropPhotoUri: primary.cropUri,
        extraPhotoUris: extras.length > 0 ? extras : undefined,
        palletStt: completedCode,
        palletTag,
        palletNotes,
        boxCount: count,
        boxWeight: weight,
      });

      // 2. Chốt Pallet hiện tại & lưu thông tin sticky
      await completePallet(completedId);
      await persistPalletStickyOnUse(completedCode, count, palletTag, palletNotes);
      setQuickShots([]);

      // 3. Tự động nhảy thẳng sang STT + 1 không cần mở modal
      const nextStt = getNextSTT(completedCode);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

      if (nextStt && nextStt !== completedCode) {
        const existingNext = await getPalletByCode(nextStt);
        if (!existingNext) {
          const nextPallet = await createNewPallet(
            nextStt,
            count,
            'KHO_DONG_LANH',
            palletTag,
            palletNotes
          );
          setActivePallet(nextPallet);
          setBoxes([]);
          triggerSuccessBanner(`🚀 Đã gửi ${shots.length} ảnh ${completedCode} (${count} thùng) → Sang ${nextStt}!`);
          return;
        } else if (existingNext.scanned_qty === 0) {
          const activated = (await activateExistingPallet(existingNext.id)) || existingNext;
          setActivePallet(activated);
          setBoxes([]);
          triggerSuccessBanner(`🚀 Đã gửi ${shots.length} ảnh ${completedCode} → Sang ${nextStt}!`);
          return;
        }
      }

      setActivePallet(null);
      setBoxes([]);
      triggerSuccessBanner(`🚀 Đã gửi ${shots.length} ảnh Pallet ${completedCode} (${count} thùng) cho AI!`);
    } catch (e: any) {
      Alert.alert('Lỗi gửi nhanh', e?.message || 'Không thể hoàn tất Pallet');
    } finally {
      setIsQuickSubmitting(false);
    }
  }

  // ── Chụp và nhận diện con dấu mực ──────────────────────────
  async function handleCaptureAndRecognize() {
    if (quickStampMode) {
      await handleQuickStampCapture();
      return;
    }
    if (!activePallet) {
      Alert.alert(
        'Chưa có Pallet',
        'Vui lòng nhập Số Thứ Tự (STT) Pallet trước khi quét dấu thùng!',
        [
          { text: 'Huỷ', style: 'cancel' },
          { text: 'Nhập STT Pallet', onPress: () => openNewPalletModal() }
        ]
      );
      return;
    }
    if (!cameraEnabled) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setCameraEnabled(true);
      return;
    }
    if (!cameraRef.current || isScanning) return;

    try {
      setIsScanning(true);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.9,
        skipProcessing: false,
      });

      if (!photo?.uri) {
        throw new Error('Không chụp được ảnh từ camera');
      }

      // Crop chính xác vùng khung ngắm hiển thị (loại bỏ chữ/số từ các thùng bên trên & dưới)
      let recognizeUri = photo.uri;
      try {
        const imgW = photo.width || 0;
        const imgH = photo.height || 0;
        const { width: boxW, height: boxH } = cameraBoxSizeRef.current;
        if (imgW > 100 && imgH > 100 && boxW > 0 && boxH > 0) {
          const scale = Math.max(boxW / imgW, boxH / imgH);
          const visW = boxW / scale;
          const visH = boxH / scale;
          const visX = Math.max(0, (imgW - visW) / 2);
          const visY = Math.max(0, (imgH - visH) / 2);

          // Khung ngắm chiếm ~92% ngang, 50% dọc của hộp camera -> lấy rộng an toàn 98% ngang, 74% dọc ở giữa
          const cropW = Math.min(imgW, Math.round(visW * 0.98));
          const cropH = Math.min(imgH, Math.round(visH * 0.74));
          const originX = Math.max(0, Math.min(imgW - cropW, Math.round(visX + (visW - cropW) / 2)));
          const originY = Math.max(0, Math.min(imgH - cropH, Math.round(visY + (visH - cropH) / 2)));

          if (cropW > 50 && cropH > 50) {
            const cropped = await ImageManipulator.manipulateAsync(
              photo.uri,
              [{ crop: { originX, originY, width: cropW, height: cropH } }],
              { compress: 0.92, format: ImageManipulator.SaveFormat.JPEG }
            );
            if (cropped?.uri) {
              recognizeUri = cropped.uri;
            }
          }
        }
      } catch (cropErr) {
        console.warn('Crop ảnh khung ngắm fallback về ảnh gốc:', cropErr);
      }

      // OCR qua Google ML Kit (Native) kèm fallback thông minh khi chạy trên Expo Go
      let raw = '';
      let isMlKitLinked = false;

      try {
        if (TextRecognition && typeof TextRecognition.recognize === 'function') {
          const mlResult = await TextRecognition.recognize(recognizeUri);
          raw = mlResult?.text || '';
          isMlKitLinked = true;
        }
      } catch (mlErr: any) {
        console.warn('[ML Kit] Module native chưa được link (đang chạy trong Expo Go):', mlErr?.message);
        isMlKitLinked = false;
      }

      // Nếu đang chạy trong Expo Go (ML Kit native bị chặn): Tự động fallback sang Server OCR hoặc gợi ý gửi Server
      if (!isMlKitLinked) {
        try {
          const base64Crop = await ImageManipulator.manipulateAsync(
            recognizeUri,
            [{ resize: { width: 1200 } }],
            { compress: 0.85, format: ImageManipulator.SaveFormat.JPEG, base64: true }
          );
          if (base64Crop.base64) {
            const serverUrl = 'https://api.chanhthu.click/api/ocr';
            const res = await fetch(serverUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ image: `data:image/jpeg;base64,${base64Crop.base64}`, mode: 'stamp' })
            });
            if (res.ok) {
              const resJson = await res.json();
              if (resJson?.rawText) {
                raw = resJson.rawText;
              } else if (resJson?.data?.stamp_line1 || resJson?.data?.stamp_line2) {
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                Vibration.vibrate(80);
                setPendingStamp({
                  stamp_line1: resJson.data.stamp_line1 || '',
                  stamp_line2: resJson.data.stamp_line2 || '',
                  raw_text: resJson.rawText || '',
                  detected_lines: [],
                  decoded: resJson.data.decoded,
                  photoUri: recognizeUri || photo.uri,
                });
                setPendingWeight('20');
                const fillCount = activePallet
                  ? Math.max(1, activePallet.target_qty - boxes.length)
                  : 30;
                setPendingCount(String(fillCount));
                return;
              }
            }
          }
        } catch (serverOcrErr) {
          console.warn('[Server OCR Fallback] Lỗi gọi server OCR khi test Expo Go:', serverOcrErr);
        }

        if (!raw.trim()) {
          Alert.alert(
            'Lưu ý Expo Go',
            'Thư viện nhận diện ML Kit Native chỉ chạy trên ứng dụng cài từ file APK (không hỗ trợ Expo Go).\n\nBạn có muốn chuyển ảnh này sang mục "Gửi Server" để giải mã không?',
            [
              { text: 'Huỷ', style: 'cancel' },
              {
                text: 'Gửi Server giải mã',
                onPress: () => {
                  setSendPhotoUri(photo.uri);
                  setSendPhotoCropUri(recognizeUri);
                  setSendBoxCount('1');
                  setSendBoxWeight('20');
                  setIsSendToWebModal(true);
                }
              }
            ]
          );
          return;
        }
      }

      if (!raw.trim()) {
        Alert.alert('Không nhận diện được', 'Camera không thấy chữ số nào trong khung ngắm. Vui lòng căn chỉnh lại gần dấu mực hơn.');
        return;
      }

        let currentDict = dictMap;
        let currentFmt = activeFormat;
        try {
          const [m, f] = await Promise.all([getStampDictionariesMap(), getActiveStampFormat()]);
          currentDict = m;
          currentFmt = f;
          setDictMap(m);
          setActiveFormat(f);
        } catch {}

        const parsed = parseStampText(raw, currentDict, currentFmt);
        if (parsed && (parsed.stamp_line1 || parsed.stamp_line2)) {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          Vibration.vibrate(80);
          setPendingStamp({
            ...parsed,
            photoUri: recognizeUri || photo.uri,
          });
          setPendingWeight('20');
          const fillCount = activePallet
            ? Math.max(1, activePallet.target_qty - boxes.length)
            : 30;
          setPendingCount(String(fillCount));
        } else {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          Alert.alert(
            'Chưa nhận diện đủ dãy số',
            `Văn bản đọc được:\n"${raw.slice(0, 100)}"\n\nVui lòng giữ chắc tay và chụp vuông góc với 2 dòng số đóng dấu.`
          );
        }
    } catch (err: any) {
      Alert.alert('Lỗi quét', err.message || 'Không thể chụp ảnh');
    } finally {
      setIsScanning(false);
    }
  }

  // ── Tải ảnh con dấu từ thư viện & Căn chỉnh crop tâm ─────────────
  async function handlePickStampImage() {
    if (!activePallet) {
      Alert.alert(
        'Chưa có Pallet',
        'Vui lòng nhập Số Thứ Tự (STT) Pallet trước khi tải ảnh con dấu!',
        [
          { text: 'Huỷ', style: 'cancel' },
          { text: 'Nhập STT Pallet', onPress: () => openNewPalletModal() }
        ]
      );
      return;
    }

    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Cần quyền truy cập', 'Vui lòng cấp quyền truy cập thư viện ảnh để tải ảnh con dấu.');
        return;
      }

      // Mở trình chọn ảnh kèm crop native cho phép zoom và căn chỉnh tâm
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true, // Bật trình cắt crop của Android/iOS
        aspect: [16, 9], // Tỉ lệ tiêu chuẩn khung ngắm con dấu
        quality: 0.95,
      });

      if (result.canceled || !result.assets || result.assets.length === 0) {
        return;
      }

      const pickedPhoto = result.assets[0];
      if (!pickedPhoto.uri) return;

      setIsScanning(true);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

      let raw = '';
      let isMlKitLinked = false;

      try {
        if (TextRecognition && typeof TextRecognition.recognize === 'function') {
          const mlResult = await TextRecognition.recognize(pickedPhoto.uri);
          raw = mlResult?.text || '';
          isMlKitLinked = true;
        }
      } catch (mlErr: any) {
        console.warn('[ML Kit] Module native chưa link (Expo Go):', mlErr?.message);
        isMlKitLinked = false;
      }

      if (!isMlKitLinked) {
        try {
          const base64Crop = await ImageManipulator.manipulateAsync(
            pickedPhoto.uri,
            [{ resize: { width: 1200 } }],
            { compress: 0.85, format: ImageManipulator.SaveFormat.JPEG, base64: true }
          );
          if (base64Crop.base64) {
            const serverUrl = 'https://api.chanhthu.click/api/ocr';
            const res = await fetch(serverUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ image: `data:image/jpeg;base64,${base64Crop.base64}`, mode: 'stamp' })
            });
            if (res.ok) {
              const resJson = await res.json();
              if (resJson?.rawText) {
                raw = resJson.rawText;
              } else if (resJson?.data?.stamp_line1 || resJson?.data?.stamp_line2) {
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                Vibration.vibrate(80);
                setPendingStamp({
                  stamp_line1: resJson.data.stamp_line1 || '',
                  stamp_line2: resJson.data.stamp_line2 || '',
                  raw_text: resJson.rawText || '',
                  detected_lines: [],
                  decoded: resJson.data.decoded,
                  photoUri: pickedPhoto.uri,
                });
                setPendingWeight('20');
                const fillCount = activePallet
                  ? Math.max(1, activePallet.target_qty - boxes.length)
                  : 30;
                setPendingCount(String(fillCount));
                return;
              }
            }
          }
        } catch (serverOcrErr) {
          console.warn('[Server OCR Fallback] Lỗi khi nhận diện ảnh upload:', serverOcrErr);
        }
      }

      let currentDict = dictMap;
      let currentFmt = activeFormat;
      try {
        const [m, f] = await Promise.all([getStampDictionariesMap(), getActiveStampFormat()]);
        currentDict = m;
        currentFmt = f;
        setDictMap(m);
        setActiveFormat(f);
      } catch {}

      const parsed = raw.trim() ? parseStampText(raw, currentDict, currentFmt) : null;
      if (parsed && (parsed.stamp_line1 || parsed.stamp_line2)) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        Vibration.vibrate(80);
        setPendingStamp({
          ...parsed,
          photoUri: pickedPhoto.uri,
        });
        setPendingWeight('20');
        const fillCount = activePallet
          ? Math.max(1, activePallet.target_qty - boxes.length)
          : 30;
        setPendingCount(String(fillCount));
      } else {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        Alert.alert(
          'Chưa nhận diện rõ dãy số con dấu',
          'Ảnh đã chọn và cắt nhưng phần chữ số bị mờ hoặc không đủ ký tự.\n\nBạn có muốn chuyển ảnh này sang mục "Gửi giải mã" để Server phân tích không?',
          [
            { text: 'Hủy', style: 'cancel' },
            {
              text: 'Gửi Giải Mã',
              onPress: () => {
                setSendPhotoUri(pickedPhoto.uri);
                setSendPhotoCropUri(pickedPhoto.uri);
                setSendBoxCount('1');
                setSendBoxWeight('20');
                setIsSendToWebModal(true);
              }
            }
          ]
        );
      }
    } catch (err: any) {
      Alert.alert('Lỗi tải ảnh', err.message || 'Không thể chọn ảnh từ thư viện');
    } finally {
      setIsScanning(false);
    }
  }

  // ── Xác nhận lưu thùng vào Pallet (Thao tác tức thời 0ms delay) ──
  async function handleConfirmSaveStampBox() {
    if (!pendingStamp || !activePallet) return;

    setIsSaving(true);
    try {
      const stampDataToSave: ParsedStampData = { ...pendingStamp };
      const w = parseFloat(pendingWeight) || 20;
      const count = parseInt(pendingCount, 10) || 1;

      let createdBoxIds: string[] = [];

      // 1. Lưu thùng vào CSDL nội bộ SQLite ngay tức thì (dưới 20ms)
      if (count > 1) {
        const res = await addStampBoxesBulkToPallet(activePallet.id, stampDataToSave, w, count);
        createdBoxIds = res.newBoxes.map(b => b.id);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        triggerSuccessBanner(`✅ Đã nhân bản ${res.addedCount} thùng con dấu vào Pallet ${activePallet.code}!`);
      } else {
        const res = await addStampBoxToPallet(activePallet.id, stampDataToSave, w);
        createdBoxIds = [res.box.id];
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        triggerSuccessBanner(`✅ Đã lưu thùng #${res.box.box_index} (Dòng 1: ${stampDataToSave.stamp_line1})`);
      }

      // 2. Thu dọn form & reset trạng thái ngay lập tức để nhân viên tiếp tục quét thùng tiếp theo
      const capturedPhotoUri = pendingStamp.photoUri;
      const palletCode = activePallet.code;
      const palletId = activePallet.id;
      const targetQty = activePallet.target_qty;
      setPendingStamp(null);
      const remainingCount = activePallet
        ? Math.max(1, activePallet.target_qty - (boxes.length + count))
        : 30;
      setPendingCount(String(remainingCount));
      
      const newTotalBoxes = boxes.length + count;
      const isAutoClosed = await triggerAutoCompleteIfFull(palletId, palletCode, newTotalBoxes, targetQty);
      if (!isAutoClosed) {
        await loadActivePallet();
      }

      // 3. Tải ảnh lên Google Drive CON_DAU chạy HOÀN TOÀN TRONG NỀN (không chặn màn hình)
      if (capturedPhotoUri && createdBoxIds.length > 0) {
        uploadMobileStampImageToGoogleDrive(capturedPhotoUri, palletCode)
          .then(async upRes => {
            const remoteUrl = upRes.viewUrl || upRes.imageUrl || null;
            if (upRes.success && (upRes.fileId || remoteUrl)) {
              const db = await getDb();
              for (const bxId of createdBoxIds) {
                await db.runAsync(
                  `UPDATE boxes SET drive_file_id = ?, drive_view_url = ?, stamp_image_url = ? WHERE id = ?`,
                  [upRes.fileId || null, remoteUrl, remoteUrl, bxId]
                );
              }
              // Cập nhật cả các thùng vừa được nhân bản (clone) từ cùng tấm ảnh local này trên Pallet
              await db.runAsync(
                `UPDATE boxes SET drive_file_id = ?, drive_view_url = ?, stamp_image_url = ? WHERE pallet_id = ? AND stamp_image_url = ?`,
                [upRes.fileId || null, remoteUrl, remoteUrl, palletId, capturedPhotoUri]
              );
            }
          })
          .catch(e => console.warn('[StampScanner] Tải ảnh lên Google Drive ngầm:', e));
      }
    } catch (err: any) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Alert.alert('Lỗi lưu thùng', err.message);
    } finally {
      setIsSaving(false);
    }
  }

  // ── Lưu thùng nhập tay (hỗ trợ 1 hoặc nhiều dòng D1/D2 tự bù trừ số lượng) ──
  async function handleSaveManual() {
    if (!activePallet) return;
    const totalTarget = Math.max(1, parseInt(manualCount, 10) || 1);
    const { batches, error } = buildStampBatchesFromMultiRows(totalTarget);
    if (error || batches.length === 0) {
      Alert.alert('Kiểm tra thông tin', error || 'Vui lòng nhập ít nhất 1 dòng số đóng dấu');
      return;
    }

    try {
      let currentDict = dictMap;
      let currentFmt = activeFormat;
      try {
        const [m, f] = await Promise.all([getStampDictionariesMap(), getActiveStampFormat()]);
        currentDict = m;
        currentFmt = f;
        setDictMap(m);
        setActiveFormat(f);
      } catch {}

      const w = parseFloat(manualWeight) || 20;
      stopManualSpeech();

      let totalAdded = 0;
      for (const b of batches) {
        const dec = decodeStamp(b.line1, b.line2, currentDict, currentFmt);
        const stampData: ParsedStampData = {
          stamp_line1: b.line1,
          stamp_line2: b.line2,
          raw_text: `${b.line1}\n${b.line2}`,
          detected_lines: [b.line1, b.line2].filter(Boolean),
          decoded: dec,
        };
        if (b.line1) {
          setLastManualLine1(b.line1);
        }
        void recordDailyStampHistory(
          b.line1,
          b.line2,
          dec?.product_name_full || dec?.special_12_name || '',
          dec?.packaging_date ? `ĐG ${dec.packaging_date}` : (dec?.factory_name || '')
        );
        if (b.count > 1) {
          const res = await addStampBoxesBulkToPallet(activePallet.id, stampData, w, b.count);
          totalAdded += res.addedCount;
        } else {
          await addStampBoxToPallet(activePallet.id, stampData, w);
          totalAdded += 1;
        }
      }

      setIsManualModal(false);
      setManualLine1('');
      setManualLine2('');
      setExtraLine1Rows([]);
      setExtraLine2Rows([]);
      setFocusedRowTarget({ group: 'line1', extraId: null });
      setManualCount('1');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      triggerSuccessBanner(
        batches.length > 1
          ? `✅ Đã lưu ${batches.length} dòng (${totalAdded} thùng) vào Pallet ${activePallet.code}!`
          : `✅ Đã tạo & nhân bản ${totalAdded} thùng vào Pallet ${activePallet.code}!`
      );

      const palletCode = activePallet.code;
      const palletId = activePallet.id;
      const targetQty = activePallet.target_qty;
      const newTotalBoxes = boxes.length + totalAdded;
      const isAutoClosed = await triggerAutoCompleteIfFull(palletId, palletCode, newTotalBoxes, targetQty);
      if (!isAutoClosed) {
        await loadActivePallet();
      }
    } catch (err: any) {
      Alert.alert('Lỗi', err.message);
    }
  }

  // ── Nhân bản từ thùng đã quét ────────────────────────────
  function handleOpenCloneModal(box: BoxLabel) {
    if (!activePallet) return;
    const remaining = Math.max(1, activePallet.target_qty - boxes.length);
    setCloneSampleBox(box);
    setCloneCount(String(remaining));
    setCloneModalVisible(true);
  }

  async function handleConfirmClone() {
    if (!activePallet || !cloneSampleBox) return;
    const qty = parseInt(cloneCount, 10);
    if (isNaN(qty) || qty <= 0) {
      Alert.alert('Số lượng không hợp lệ', 'Vui lòng nhập số lượng thùng cần nhân bản lớn hơn 0.');
      return;
    }
    try {
      setIsCloning(true);
      const res = await cloneBoxToPallet(activePallet.id, cloneSampleBox, qty);
      setCloneModalVisible(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      triggerSuccessBanner(`✅ Đã nhân bản ${res.addedCount} thùng vào Pallet ${activePallet.code}!`);

      const palletCode = activePallet.code;
      const palletId = activePallet.id;
      const targetQty = activePallet.target_qty;
      const newTotalBoxes = boxes.length + qty;
      const isAutoClosed = await triggerAutoCompleteIfFull(palletId, palletCode, newTotalBoxes, targetQty);
      if (!isAutoClosed) {
        await loadActivePallet();
      }
    } catch (err: any) {
      Alert.alert('Lỗi nhân bản', err.message);
    } finally {
      setIsCloning(false);
    }
  }

  // ── Làm mới / Xoá toàn bộ thùng của Pallet đang chọn ─────
  function handleResetActivePallet() {
    if (!activePallet) return;
    Alert.alert(
      `Xoá thùng Pallet ${activePallet.code}?`,
      `Bạn có chắc chắn muốn xoá toàn bộ ${boxes.length} thùng (${activePallet.total_weight.toFixed(1)} Kg) của Pallet ${activePallet.code} để quét lại từ đầu không?`,
      [
        { text: 'Huỷ', style: 'cancel' },
        {
          text: '🔄 Xoá và Quét lại',
          style: 'destructive',
          onPress: async () => {
            try {
              await resetPalletBoxes(activePallet.id);
              await loadActivePallet();
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              triggerSuccessBanner(`Đã làm mới Pallet ${activePallet.code} về 0 thùng!`);
            } catch (err: any) {
              Alert.alert('Lỗi', err.message);
            }
          }
        }
      ]
    );
  }

  // ── Gửi ảnh con dấu lên Web Mẹ (Google Drive + Gemini AI) ─
  async function handleOpenSendToWeb() {
    if (!activePallet) {
      Alert.alert(
        'Chưa có Pallet',
        'Vui lòng chọn hoặc nhập Số Thứ Tự (STT) Pallet trước khi chụp gửi giải mã!',
        [
          { text: 'Huỷ', style: 'cancel' },
          { text: 'Nhập STT', onPress: () => openNewPalletModal() }
        ]
      );
      return;
    }

    if (!cameraEnabled) {
      setCameraEnabled(true);
    }

    if (!cameraRef.current) {
      Alert.alert('Camera chưa sẵn sàng', 'Vui lòng căn chỉnh lại camera trước khi gửi.');
      return;
    }

    try {
      setIsCapturingForWeb(true);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.9,
        skipProcessing: false,
      });

      if (!photo?.uri) {
        throw new Error('Không chụp được ảnh từ camera');
      }

      // Tự động tạo bản crop theo đúng khung ngắm để AI đọc siêu nhanh (~0.5s) và không dính watermark
      let cropUri: string | null = null;
      try {
        const imgW = photo.width || 0;
        const imgH = photo.height || 0;
        const { width: boxW, height: boxH } = cameraBoxSizeRef.current;
        if (imgW > 100 && imgH > 100 && boxW > 0 && boxH > 0) {
          const scale = Math.max(boxW / imgW, boxH / imgH);
          const visW = boxW / scale;
          const visH = boxH / scale;
          const visX = Math.max(0, (imgW - visW) / 2);
          const visY = Math.max(0, (imgH - visH) / 2);

          const cropW = Math.min(imgW, Math.round(visW * 0.98));
          const cropH = Math.min(imgH, Math.round(visH * 0.74));
          const originX = Math.max(0, Math.min(imgW - cropW, Math.round(visX + (visW - cropW) / 2)));
          const originY = Math.max(0, Math.min(imgH - cropH, Math.round(visY + (visH - cropH) / 2)));

          if (cropW > 50 && cropH > 50) {
            const cropped = await ImageManipulator.manipulateAsync(
              photo.uri,
              [{ crop: { originX, originY, width: cropW, height: cropH } }],
              { compress: 0.88, format: ImageManipulator.SaveFormat.JPEG }
            );
            if (cropped?.uri) {
              cropUri = cropped.uri;
            }
          }
        }
      } catch (cropErr) {
        console.warn('Lỗi tạo crop ảnh con dấu:', cropErr);
      }

      setSendPhotoUri(photo.uri);
      setSendPhotoCropUri(cropUri);
      setSendBoxCount('1');
      setSendBoxWeight('20');
      setIsSendToWebModal(true);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err: any) {
      Alert.alert('Lỗi chụp ảnh', err?.message || 'Không thể chụp ảnh để gửi');
    } finally {
      setIsCapturingForWeb(false);
    }
  }

  async function flushPalletAiQueueBatches(
    palletId: string,
    palletCode: string,
    palletTag?: string | null,
    palletNotes?: string | null
  ): Promise<{ aiBoxCount: number; normalBoxCount: number }> {
    try {
      const db = await getDb();
      const allBoxes = await db.getAllAsync<BoxLabel>(
        `SELECT * FROM boxes WHERE pallet_id = ? ORDER BY CAST(box_index AS INTEGER) ASC`,
        [palletId]
      );
      const aiBoxes = allBoxes.filter(b => b.stamp_line1 === 'CHỜ GIẢI MÃ AI');
      const normalBoxes = allBoxes.filter(b => b.stamp_line1 !== 'CHỜ GIẢI MÃ AI');

      if (aiBoxes.length > 0) {
        const grouped = new Map<string, BoxLabel[]>();
        aiBoxes.forEach(b => {
          const bId = b.stamp_line2 || 'default';
          if (!grouped.has(bId)) grouped.set(bId, []);
          grouped.get(bId)!.push(b);
        });

        for (const [, batchList] of grouped.entries()) {
          let photoUri = batchList[0]?.stamp_image_url || '';
          let cropUri: string | null = null;
          try {
            if (batchList[0]?.raw_text) {
              const parsed = JSON.parse(batchList[0].raw_text);
              if (parsed.photo_uri) photoUri = parsed.photo_uri;
              if (parsed.crop_uri) cropUri = parsed.crop_uri;
            }
          } catch {}

          if (photoUri) {
            await enqueueStampPhotoForBackgroundSync({
              photoUri,
              cropPhotoUri: cropUri,
              palletStt: palletCode,
              palletTag: palletTag || null,
              palletNotes: palletNotes || null,
              boxCount: batchList.length,
              boxWeight: batchList[0]?.weight || 20,
            });
          }
        }

        // Xóa các thùng tạm AI khỏi SQLite sau khi đã chuyển sang hàng đợi giải mã AI
        await db.runAsync(
          `DELETE FROM boxes WHERE pallet_id = ? AND stamp_line1 = 'CHỜ GIẢI MÃ AI'`,
          [palletId]
        );

        if (normalBoxes.length === 0) {
          // Toàn bộ Pallet là ảnh chờ giải mã AI -> xóa bản ghi pallet tạm khỏi SQLite Chờ đẩy
          await db.runAsync(`DELETE FROM pallets WHERE id = ?`, [palletId]);
        } else {
          const now = new Date().toISOString();
          await db.runAsync(
            `UPDATE pallets SET 
               scanned_qty = (SELECT COUNT(*) FROM boxes WHERE pallet_id = ?),
               total_weight = (SELECT COALESCE(SUM(weight), 0) FROM boxes WHERE pallet_id = ?),
               updated_at = ?
             WHERE id = ?`,
            [palletId, palletId, now, palletId]
          );
        }
      }

      return { aiBoxCount: aiBoxes.length, normalBoxCount: normalBoxes.length };
    } catch (e) {
      console.warn('[StampScanner] Lỗi chuyển đợt ảnh AI sang hàng đợi:', e);
      return { aiBoxCount: 0, normalBoxCount: 1 };
    }
  }

  async function handleConfirmSendToWeb() {
    if (!sendPhotoUri || !activePallet) return;

    const count = parseInt(sendBoxCount, 10);
    if (!count || count <= 0) {
      Alert.alert('Lỗi', 'Số lượng thùng phải lớn hơn 0');
      return;
    }

    const weight = parseFloat(sendBoxWeight);
    if (isNaN(weight) || weight <= 0) {
      Alert.alert('Lỗi', 'Khối lượng thùng không hợp lệ');
      return;
    }

    const targetPallet = activePallet;
    const targetPalletCode = activePallet.code;
    const targetPhotoUri = sendPhotoUri;
    const targetCropUri = sendPhotoCropUri;

    setIsSendToWebModal(false);
    setSendPhotoUri(null);
    setSendPhotoCropUri(null);

    try {
      const batchId = 'aibatch_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
      const batchMetaJson = JSON.stringify({
        is_ai_queue: true,
        batch_id: batchId,
        photo_uri: targetPhotoUri,
        crop_uri: targetCropUri,
      });

      const stampData: ParsedStampData = {
        stamp_line1: 'CHỜ GIẢI MÃ AI',
        stamp_line2: batchId,
        raw_text: batchMetaJson,
        detected_lines: [],
        drive_view_url: targetCropUri || targetPhotoUri,
      };

      const res = await addStampBoxesBulkToPallet(targetPallet.id, stampData, weight, count);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Vibration.vibrate(70);

      const newTotalBoxes = boxes.length + res.addedCount;
      const targetQty = targetPallet.target_qty || defaultTargetQty || 30;

      if (newTotalBoxes < targetQty) {
        triggerSuccessBanner(
          `✅ Đã lưu ${res.addedCount} thùng vào Pallet ${targetPalletCode} (${newTotalBoxes}/${targetQty} thùng). Đủ ${targetQty} thùng sẽ gửi giải mã!`
        );
      }

      const isAutoClosed = await triggerAutoCompleteIfFull(
        targetPallet.id,
        targetPalletCode,
        newTotalBoxes,
        targetQty
      );
      if (!isAutoClosed) {
        await loadActivePallet();
      }
    } catch (err: any) {
      Alert.alert('Lỗi lưu thùng vào Pallet', err?.message || 'Không thể lưu thùng');
    }
  }

  function toLocalDateKey(isoStr: string): string {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatShortHistoryDateLabel(dates: string[]): string {
    if (dates.length === 0) return 'Chọn ngày';
    if (dates.length === 1) {
      const parts = dates[0].split('-');
      return parts.length === 3 ? `${parts[2]}/${parts[1]}` : dates[0];
    }
    return `${dates.length} ngày`;
  }

  async function loadPalletHistory(days: 1 | 3 | 7 | 0 = historyDaysFilter) {
    setIsLoadingQueueHistory(true);
    try {
      const [storedSys, rawUser] = await Promise.all([
        AsyncStorage.getItem('config_system_code'),
        AsyncStorage.getItem('auth_user_profile'),
      ]);
      if (rawUser) {
        try {
          const u = JSON.parse(rawUser);
          setCurrentUserId(u.id || null);
          setCurrentUserName(u.full_name || u.email || null);
        } catch {}
      }
      const systemCode = storedSys || 'KHO_DONG_LANH';
      const limit = days === 0 ? 500 : 150;
      const list = await fetchPalletScanHistory(systemCode, days, limit);
      setPalletHistory(list);
      const dateSet = new Set<string>(historyAvailableDateKeys);
      list.forEach((it) => {
        const dk = toLocalDateKey(it.created_at);
        if (dk) dateSet.add(dk);
      });
      setHistoryAvailableDateKeys(Array.from(dateSet));
    } catch (err: any) {
      Alert.alert('Lỗi', 'Không thể tải lịch sử Pallet: ' + (err?.message || 'Lỗi mạng'));
    } finally {
      setIsLoadingQueueHistory(false);
    }
  }

  async function handleOpenHistoryCalendar() {
    setIsHistoryCalendarOpen(true);
    // Tải ngầm danh sách ngày có dữ liệu để đánh dấu chấm xanh trên lịch
    try {
      const storedSys = await AsyncStorage.getItem('config_system_code');
      const systemCode = storedSys || 'KHO_DONG_LANH';
      const allList = await fetchPalletScanHistory(systemCode, 0, 500);
      const dateSet = new Set<string>();
      allList.forEach((it) => {
        const dk = toLocalDateKey(it.created_at);
        if (dk) dateSet.add(dk);
      });
      setHistoryAvailableDateKeys(Array.from(dateSet));
    } catch {
      // ignore
    }
  }

  async function handleOpenQueueHistory() {
    setIsQueueHistoryModal(true);
    await loadPalletHistory(historySelectedDates.length > 0 ? 0 : historyDaysFilter);
  }

  const dateFilteredPalletHistory = useMemo(() => {
    if (historySelectedDates.length === 0) return palletHistory;
    const allowed = new Set(historySelectedDates);
    return palletHistory.filter((it) => allowed.has(toLocalDateKey(it.created_at)));
  }, [palletHistory, historySelectedDates]);

  const historyCreatorOptions = useMemo(() => {
    const names = new Set<string>();
    dateFilteredPalletHistory.forEach((item) => {
      if (item.created_by_name && item.created_by_name !== 'Không rõ') {
        names.add(item.created_by_name);
      }
    });
    return Array.from(names);
  }, [dateFilteredPalletHistory]);

  const filteredPalletHistory = useMemo(() => {
    if (historyCreatorFilter === 'ALL') return dateFilteredPalletHistory;
    if (historyCreatorFilter === 'ME') {
      return dateFilteredPalletHistory.filter(
        (it) =>
          (currentUserId && it.created_by === currentUserId) ||
          (currentUserName && it.created_by_name === currentUserName)
      );
    }
    return dateFilteredPalletHistory.filter((it) => it.created_by_name === historyCreatorFilter);
  }, [dateFilteredPalletHistory, historyCreatorFilter, currentUserId, currentUserName]);

  const palletHistoryStats = useMemo(() => {
    const totalPallets = filteredPalletHistory.length;
    let approvedPallets = 0;
    let pendingPallets = 0;
    let totalBoxes = 0;
    let totalWeight = 0;

    const byProductMap = new Map<string, { name: string; pallets: number; boxes: number; weight: number }>();
    const byCreatorMap = new Map<string, { name: string; userId: string | null; pallets: number; approved: number; pending: number; boxes: number; weight: number }>();
    const byDeviceMap = new Map<string, { name: string; pallets: number; boxes: number; weight: number }>();

    for (const item of filteredPalletHistory) {
      const isApp = !!item.lot_id;
      if (isApp) approvedPallets++;
      else pendingPallets++;

      const bCount = Number(item.box_count) || 0;
      const wVal = Number(item.total_weight) || 0;
      totalBoxes += bCount;
      totalWeight += wVal;

      const prodName = (item.product_name || 'Chưa rõ sản phẩm').trim();
      const prevProd = byProductMap.get(prodName) || { name: prodName, pallets: 0, boxes: 0, weight: 0 };
      prevProd.pallets += 1;
      prevProd.boxes += bCount;
      prevProd.weight += wVal;
      byProductMap.set(prodName, prevProd);

      const creatorName = (item.created_by_name || 'Không rõ').trim();
      const prevCreator = byCreatorMap.get(creatorName) || {
        name: creatorName,
        userId: item.created_by || null,
        pallets: 0,
        approved: 0,
        pending: 0,
        boxes: 0,
        weight: 0,
      };
      prevCreator.pallets += 1;
      if (isApp) prevCreator.approved += 1;
      else prevCreator.pending += 1;
      prevCreator.boxes += bCount;
      prevCreator.weight += wVal;
      byCreatorMap.set(creatorName, prevCreator);

      const devName = (item.device_platform || 'Khác / Chưa rõ').trim();
      const prevDev = byDeviceMap.get(devName) || { name: devName, pallets: 0, boxes: 0, weight: 0 };
      prevDev.pallets += 1;
      prevDev.boxes += bCount;
      prevDev.weight += wVal;
      byDeviceMap.set(devName, prevDev);
    }

    return {
      totalPallets,
      approvedPallets,
      pendingPallets,
      totalBoxes,
      totalWeight,
      byProduct: Array.from(byProductMap.values()).sort((a, b) => b.pallets - a.pallets || b.boxes - a.boxes),
      byCreator: Array.from(byCreatorMap.values()).sort((a, b) => b.pallets - a.pallets || b.boxes - a.boxes),
      byDevice: Array.from(byDeviceMap.values()).sort((a, b) => b.pallets - a.pallets),
    };
  }, [filteredPalletHistory]);

  // ── Tạo Pallet mới ───────────────────────────────────────
  async function handleCreateNewPallet() {
    if (!newPalletCode.trim()) {
      Alert.alert('Lỗi', 'Vui lòng nhập Số Thứ Tự (STT) Pallet (Ví dụ: C544, F3219, G588...)');
      return;
    }

    try {
      const cleanCode = newPalletCode.trim().toUpperCase();
      const existing = await getPalletByCode(cleanCode);

      if (existing) {
        if (existing.scanned_qty > 0) {
          Alert.alert(
            `⚠️ STT ${cleanCode} ĐÃ CÓ TRONG HỆ THỐNG!`,
            `STT ${cleanCode} hiện đang có ${existing.scanned_qty} thùng (${existing.total_weight.toFixed(1)} Kg).\n\nPallet này có bị xáo trộn hàng và bạn cần quét lại không?`,
            [
              {
                text: '🔄 Quét lại từ đầu (Xoá cũ)',
                style: 'destructive',
                onPress: async () => {
                  await updatePalletTagAndNotes(existing.id, newPalletTag.trim() || null, newPalletNotes.trim() || null);
                  await resetPalletBoxes(existing.id);
                  const activated = (await activateExistingPallet(existing.id)) || existing;
                  setActivePallet({
                    ...activated,
                    tag: newPalletTag.trim() || existing.tag,
                    notes: newPalletNotes.trim() || existing.notes,
                    scanned_qty: 0,
                    total_weight: 0
                  });
                  await persistPalletStickyOnUse(
                    cleanCode,
                    parseInt(newTargetQty, 10) || existing.target_qty || defaultTargetQty,
                    newPalletTag.trim() || existing.tag,
                    newPalletNotes.trim() || existing.notes
                  );
                  setBoxes([]);
                  setIsNewPalletModal(false);
                  setNewPalletCode('');
                  setNewPalletTag('');
                  setNewPalletNotes('');
                  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                  triggerSuccessBanner(`Đã đặt lại STT ${cleanCode} về 0 thùng để quét lại!`);
                }
              },
              {
                text: 'Tiếp tục quét thêm',
                onPress: async () => {
                  await updatePalletTagAndNotes(existing.id, newPalletTag.trim() || null, newPalletNotes.trim() || null);
                  const activated = (await activateExistingPallet(existing.id)) || existing;
                  setActivePallet({
                    ...activated,
                    tag: newPalletTag.trim() || existing.tag,
                    notes: newPalletNotes.trim() || existing.notes
                  });
                  await persistPalletStickyOnUse(
                    cleanCode,
                    parseInt(newTargetQty, 10) || existing.target_qty || defaultTargetQty,
                    newPalletTag.trim() || existing.tag,
                    newPalletNotes.trim() || existing.notes
                  );
                  const existingBoxes = await getBoxesByPallet(existing.id);
                  setBoxes(existingBoxes);
                  setIsNewPalletModal(false);
                  setNewPalletCode('');
                  setNewPalletTag('');
                  setNewPalletNotes('');
                  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                }
              },
              { text: 'Huỷ', style: 'cancel' }
            ]
          );
          return;
        } else {
          await updatePalletTagAndNotes(existing.id, newPalletTag.trim() || null, newPalletNotes.trim() || null);
          const activated = (await activateExistingPallet(existing.id)) || existing;
          setActivePallet({
            ...activated,
            tag: newPalletTag.trim() || existing.tag,
            notes: newPalletNotes.trim() || existing.notes
          });
          await persistPalletStickyOnUse(
            cleanCode,
            parseInt(newTargetQty, 10) || existing.target_qty || defaultTargetQty,
            newPalletTag.trim() || existing.tag,
            newPalletNotes.trim() || existing.notes
          );
          setBoxes([]);
          setIsNewPalletModal(false);
          setNewPalletCode('');
          setNewPalletTag('');
          setNewPalletNotes('');
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          return;
        }
      }

      const qty = parseInt(newTargetQty, 10) || defaultTargetQty;
      const targetPallet = await createNewPallet(
        cleanCode,
        qty,
        'KHO_DONG_LANH',
        newPalletTag.trim() || null,
        newPalletNotes.trim() || null
      );
      await persistPalletStickyOnUse(
        cleanCode,
        qty,
        newPalletTag.trim() || null,
        newPalletNotes.trim() || null
      );
      setActivePallet(targetPallet);
      setBoxes([]);
      setIsNewPalletModal(false);
      setNewPalletCode('');
      setNewPalletTag('');
      setNewPalletNotes('');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e: any) {
      Alert.alert('Lỗi', e.message);
    }
  }

  useEffect(() => {
    if (stampPureVoiceMode && activePallet) {
      const rem = Math.max(1, (activePallet.target_qty || defaultTargetQty || 30) - boxes.length);
      setManualCount(String(rem));
    }
  }, [stampPureVoiceMode, activePallet?.id, activePallet?.target_qty, boxes.length, defaultTargetQty]);

  const handleOpenPureBurstCamera = async () => {
    stopManualSpeech();
    Keyboard.dismiss();
    if (!permission?.granted) {
      const granted = await requestPermission();
      if (!granted?.granted) {
        Alert.alert('Thiếu quyền Camera', 'Vui lòng cấp quyền Camera để chụp nhanh ảnh đối soát.');
        return;
      }
    }
    setIsPureBurstCameraVisible(true);
  };

  const handleBurstShutter = async () => {
    if (!burstCameraRef.current || burstCapturing) return;
    setBurstCapturing(true);
    try {
      const pic = await burstCameraRef.current.takePictureAsync({
        quality: 0.72,
        skipProcessing: false,
      });
      if (pic?.uri) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        setBurstBlink(true);
        setTimeout(() => setBurstBlink(false), 110);
        setPureProofPhotoUris(prev => [...prev, pic.uri]);
      }
    } catch (err: any) {
      console.warn('[PureBurstCamera] Lỗi chụp nhanh:', err);
    } finally {
      setBurstCapturing(false);
    }
  };

  async function handlePureVoiceSaveAndAdvance() {
    if (!activePallet) {
      openNewPalletModal();
      return;
    }
    stopManualSpeech();
    Keyboard.dismiss();

    const totalTarget = Math.max(
      1,
      parseInt(manualCount, 10) || (activePallet.target_qty || defaultTargetQty || 30) - boxes.length
    );
    const { batches, error } = buildStampBatchesFromMultiRows(totalTarget);
    if (error || batches.length === 0) {
      Alert.alert('Kiểm tra số lượng / mã số', error || 'Vui lòng đọc hoặc chọn ít nhất 1 dòng số đóng dấu.');
      return;
    }

    try {
      let currentDict = dictMap;
      let currentFmt = activeFormat;
      if (Object.keys(currentDict).length === 0) {
        try {
          const [m, f] = await Promise.all([getStampDictionariesMap(), getActiveStampFormat()]);
          currentDict = m;
          currentFmt = f;
          setDictMap(m);
          setActiveFormat(f);
        } catch {}
      }

      const w = parseFloat(manualWeight) || 20;
      const capturedProofUris = [...pureProofPhotoUris];
      const createdBoxIds: string[] = [];
      let totalAdded = 0;
      let firstCleanL1 = '';
      let firstCleanL2 = '';

      for (const b of batches) {
        if (!firstCleanL1 && b.line1) firstCleanL1 = b.line1;
        if (!firstCleanL2 && b.line2) firstCleanL2 = b.line2;
        const dec = decodeStamp(b.line1, b.line2, currentDict, currentFmt);
        const rawTextPayload =
          capturedProofUris.length > 0
            ? JSON.stringify({
                line1: b.line1,
                line2: b.line2,
                proof_images: capturedProofUris,
              })
            : `${b.line1}\n${b.line2}`;
        const stampData: ParsedStampData = {
          stamp_line1: b.line1,
          stamp_line2: b.line2,
          raw_text: rawTextPayload,
          detected_lines: [b.line1, b.line2].filter(Boolean),
          decoded: dec,
          photoUri: capturedProofUris[0] || undefined,
        };

        if (b.line1) {
          setLastManualLine1(b.line1);
        }
        void recordDailyStampHistory(
          b.line1,
          b.line2,
          dec?.product_name_full || dec?.special_12_name || '',
          dec?.packaging_date ? `ĐG ${dec.packaging_date}` : (dec?.factory_name || '')
        );
        if (b.line2.length === 16) {
          setHistoricalStampCorpus(prev => ({
            line1List: b.line1
              ? [{ line1: b.line1, productTitle: dec?.product_name_full || undefined }, ...prev.line1List.filter(x => x.line1 !== b.line1)]
              : prev.line1List,
            line2List: Array.from(new Set([b.line2, ...prev.line2List])),
          }));
        }

        if (b.count > 1) {
          const res = await addStampBoxesBulkToPallet(activePallet.id, stampData, w, b.count);
          createdBoxIds.push(...res.newBoxes.map(bx => bx.id));
          totalAdded += res.addedCount;
        } else {
          const res = await addStampBoxToPallet(activePallet.id, stampData, w);
          createdBoxIds.push(res.box.id);
          totalAdded += 1;
        }
      }

      const completedId = activePallet.id;
      const completedCode = activePallet.code.trim().toUpperCase();
      const targetQtyVal = activePallet.target_qty || defaultTargetQty || 30;
      const palletTag = activePallet.tag || null;
      const palletNotes = activePallet.notes || null;
      const newTotal = boxes.length + totalAdded;

      // Nếu có chụp ảnh đối soát (1 hoặc nhiều tấm): đẩy TẤT CẢ lên Google Drive CON_DAU hoàn toàn trong nền (0ms delay)
      if (capturedProofUris.length > 0 && createdBoxIds.length > 0) {
        void (async () => {
          try {
            const uploadedMap = new Map<string, { fileId: string | null; remoteUrl: string | null }>();
            for (let i = 0; i < capturedProofUris.length; i++) {
              const uri = capturedProofUris[i];
              const suffix = capturedProofUris.length > 1 ? `${completedCode}_${i + 1}` : completedCode;
              const upRes = await uploadMobileStampImageToGoogleDrive(uri, suffix);
              const remoteUrl = upRes.viewUrl || upRes.imageUrl || null;
              if (upRes.success && (upRes.fileId || remoteUrl)) {
                uploadedMap.set(uri, { fileId: upRes.fileId || null, remoteUrl });
              }
            }
            if (uploadedMap.size > 0) {
              const db = await getDb();
              const resolvedProofs = capturedProofUris.map(u => uploadedMap.get(u)?.remoteUrl || u);
              const firstInfo = uploadedMap.get(capturedProofUris[0]) || Array.from(uploadedMap.values())[0];
              for (const bxId of createdBoxIds) {
                const bxRow = await db.getFirstAsync<{ raw_text: string | null }>(
                  `SELECT raw_text FROM boxes WHERE id = ?`,
                  [bxId]
                );
                let nextRaw = bxRow?.raw_text || null;
                if (nextRaw && nextRaw.startsWith('{')) {
                  try {
                    const p = JSON.parse(nextRaw);
                    p.proof_images = resolvedProofs;
                    nextRaw = JSON.stringify(p);
                  } catch {}
                }
                await db.runAsync(
                  `UPDATE boxes SET drive_file_id = ?, drive_view_url = ?, stamp_image_url = ?, raw_text = ? WHERE id = ?`,
                  [firstInfo?.fileId || null, firstInfo?.remoteUrl || null, firstInfo?.remoteUrl || null, nextRaw, bxId]
                );
              }
            }
          } catch (e) {
            console.warn('[PureVoiceProof] Tải nhiều ảnh đối soát ngầm:', e);
          }
        })();
      }

      // Giữ lại luôn dãy số Dòng 1 & Dòng 2 của lần quét trước để bấm lưu Pallet kế tiếp siêu tốc, xóa ảnh đối soát cũ
      setManualLine1(pinPureLine1 ? firstCleanL1 : '');
      setManualLine2(firstCleanL2);
      setPureProofPhotoUris([]);
      setExtraLine1Rows([]);
      setExtraLine2Rows([]);
      setFocusedRowTarget({ group: 'line1', extraId: null });
      setActiveSuggestInputKey(null);

      if (autoCompleteOnFull && newTotal >= targetQtyVal) {
        await completePallet(completedId);
        await persistPalletStickyOnUse(completedCode, targetQtyVal, palletTag, palletNotes);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

        const nextStt = getNextSTT(completedCode);
        if (nextStt && nextStt !== completedCode) {
          const existingNext = await getPalletByCode(nextStt);
          if (!existingNext) {
            const nextPallet = await createNewPallet(
              nextStt,
              targetQtyVal,
              'KHO_DONG_LANH',
              palletTag,
              palletNotes
            );
            setActivePallet(nextPallet);
            setBoxes([]);
            setManualCount(String(targetQtyVal));
            triggerSuccessBanner(`🎉 Đã chốt ${completedCode} (${newTotal} thùng) → Sang ${nextStt}!`);
            return;
          } else if (existingNext.scanned_qty === 0) {
            const activated = (await activateExistingPallet(existingNext.id)) || existingNext;
            setActivePallet(activated);
            setBoxes([]);
            setManualCount(String(activated.target_qty || targetQtyVal));
            triggerSuccessBanner(`🎉 Đã chốt ${completedCode} (${newTotal} thùng) → Sang ${nextStt}!`);
            return;
          }
        }

        setActivePallet(null);
        setBoxes([]);
        triggerSuccessBanner(`🎉 Đã chốt hoàn thành Pallet ${completedCode} (${newTotal} thùng)!`);
      } else {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        await loadActivePallet();
        const remaining = Math.max(1, targetQtyVal - newTotal);
        setManualCount(String(remaining));
        triggerSuccessBanner(`✅ Đã lưu +${totalAdded} thùng vào ${completedCode} (${newTotal}/${targetQtyVal})`);
      }
    } catch (err: any) {
      Alert.alert('Lỗi lưu thùng', err?.message || 'Không thể lưu thùng');
    }
  }

  captureHandlerRef.current = stampPureVoiceMode
    ? () => {
        if (!activePallet) {
          openNewPalletModal();
          return;
        }
        if (activeVoiceFieldRef.current) {
          stopManualSpeech();
          return;
        }
        const l1Len = sanitizeVoiceStampInput(manualLine1, true).replace(/[^0-9]/g, '').length;
        handleToggleManualVoice(l1Len >= 12 ? 'line2' : 'line1');
      }
    : handleCaptureAndRecognize;

  async function handleDeleteBox(box: BoxLabel) {
    Alert.alert(
      'Xóa thùng hàng',
      `Bạn muốn xóa thùng #${box.box_index} (${box.stamp_line1 || box.lot_code}) khỏi Pallet?`,
      [
        { text: 'Hủy', style: 'cancel' },
        {
          text: 'Xóa',
          style: 'destructive',
          onPress: async () => {
            if (!activePallet) return;
            await deleteBox(box.id, activePallet.id);
            await loadActivePallet();
          }
        }
      ]
    );
  }

  async function triggerAutoCompleteIfFull(palletId: string, palletCode: string, totalBoxesCount: number, targetQty: number) {
    if (autoCompleteOnFull && totalBoxesCount >= targetQty) {
      try {
        const palletTag = activePallet?.tag || null;
        const palletNotes = activePallet?.notes || null;
        const flushRes = await flushPalletAiQueueBatches(palletId, palletCode, palletTag, palletNotes);
        await completePallet(palletId);
        await persistPalletStickyOnUse(palletCode, targetQty, palletTag, palletNotes);
        setActivePallet(null);
        setBoxes([]);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        triggerSuccessBanner(
          flushRes.aiBoxCount > 0
            ? `🎉 Pallet ${palletCode} đã đủ ${totalBoxesCount}/${targetQty} thùng! Đã tự động chốt & gửi lên Server giải mã!`
            : `🎉 Pallet ${palletCode} đã đủ ${totalBoxesCount}/${targetQty} thùng và được TỰ ĐỘNG CHỐT!`
        );
        Alert.alert(
          '🎉 TỰ ĐỘNG CHỐT PALLET THÀNH CÔNG',
          flushRes.aiBoxCount > 0
            ? `Pallet ${palletCode} đã đạt đủ chỉ tiêu ${totalBoxesCount}/${targetQty} thùng. Hệ thống đã TỰ ĐỘNG CHỐT và gửi các đợt ảnh con dấu lên Server giải mã!\n\nBạn có thể chọn hoặc nhập STT Pallet mới để tiếp tục.`
            : `Pallet ${palletCode} đã đạt đủ chỉ tiêu ${totalBoxesCount}/${targetQty} thùng và đã được hệ thống TỰ ĐỘNG CHỐT thành công!\n\nBạn có thể chọn hoặc nhập STT Pallet mới để tiếp tục.`,
          [
            { text: 'Nhập STT Pallet Mới', onPress: () => openNewPalletModal(null) },
            { text: 'Đóng', style: 'cancel' }
          ]
        );
        return true;
      } catch (err: any) {
        console.warn('Lỗi tự động chốt pallet:', err);
      }
    }
    return false;
  }

  async function handleCompletePallet() {
    if (!activePallet) return;
    Alert.alert(
      'Hoàn thành & Chốt Pallet?',
      `Pallet ${activePallet.code} đã có ${boxes.length} thùng (${activePallet.total_weight.toFixed(1)} Kg).`,
      [
        { text: 'Chưa chốt', style: 'cancel' },
        {
          text: 'Chốt Pallet',
          onPress: async () => {
            const palletId = activePallet.id;
            const palletCode = activePallet.code;
            const palletTag = activePallet.tag || null;
            const palletNotes = activePallet.notes || null;
            const flushRes = await flushPalletAiQueueBatches(palletId, palletCode, palletTag, palletNotes);
            await completePallet(palletId);
            await persistPalletStickyOnUse(palletCode, activePallet.target_qty || defaultTargetQty, palletTag, palletNotes);
            setActivePallet(null);
            setBoxes([]);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            Alert.alert(
              'Đã chốt Pallet',
              flushRes.aiBoxCount > 0
                ? `Pallet ${palletCode} đã hoàn thành và gửi ${flushRes.aiBoxCount} thùng ảnh con dấu lên Server giải mã!`
                : `Pallet ${palletCode} đã hoàn thành!`,
              [
                { text: 'Nhập STT Pallet Mới', onPress: () => openNewPalletModal(null) },
                { text: 'Đóng', style: 'cancel' }
              ]
            );
          }
        }
      ]
    );
  }

  if (!stampPureVoiceMode) {
    if (!permission) {
      return (
        <View style={styles.centerContainer}>
          <ActivityIndicator size="large" color="#38bdf8" />
          <Text style={styles.permissionText}>Đang yêu cầu quyền camera...</Text>
        </View>
      );
    }

    if (!permission.granted) {
      return (
        <View style={styles.centerContainer}>
          <Ionicons name="camera-outline" size={64} color="#94a3b8" />
          <Text style={styles.permissionTitle}>Cần quyền truy cập Camera</Text>
          <Text style={styles.permissionText}>App cần sử dụng máy ảnh để quét dãy số dấu mực trên thùng.</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={requestPermission}>
            <Text style={styles.primaryBtnText}>Cấp Quyền Camera</Text>
          </TouchableOpacity>
        </View>
      );
    }
  }

  const isPalletFull = activePallet && boxes.length >= activePallet.target_qty;

  return (
    <View style={styles.container}>
      {/* ── TOP PALLET STATUS BAR ─────────────────────────── */}
      <View style={styles.topBar}>
        <View style={styles.palletInfoRow}>
          <TouchableOpacity
            style={styles.palletBadge}
            onPress={() => openNewPalletModal(activePallet)}
            activeOpacity={0.8}
          >
            <Ionicons name="finger-print" size={16} color={isDark ? "#fbbf24" : "#059669"} />
            <Text style={styles.palletBadgeLabel}>DẤU MỰC</Text>
            <Text style={styles.palletCodeText}>
              {activePallet ? `STT: ${activePallet.code}` : 'Chưa chọn Pallet'}
            </Text>
            {activePallet?.tag ? (
              <View style={{ backgroundColor: '#ea580c', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, marginLeft: 4 }}>
                <Text style={{ color: '#fff', fontSize: 10, fontWeight: '800' }}>🏷️ {activePallet.tag}</Text>
              </View>
            ) : null}
            {activePallet?.notes ? (
              <View style={{ backgroundColor: '#2563eb', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, marginLeft: 4 }}>
                <Text style={{ color: '#fff', fontSize: 10, fontWeight: '800' }}>📝 Ghi chú</Text>
              </View>
            ) : null}
            <Ionicons name="chevron-down" size={14} color={isDark ? "#94a3b8" : "#059669"} style={{ marginLeft: 2 }} />
          </TouchableOpacity>

          <View style={styles.topActionBtns}>
            <TouchableOpacity
              style={[styles.iconButton, { borderColor: isDark ? '#818cf855' : '#bbf7d0', borderWidth: 1 }]}
              onPress={handleOpenQueueHistory}
            >
              <Ionicons name="time-outline" size={18} color={isDark ? "#a5b4fc" : "#059669"} />
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.iconButton, { borderColor: isDark ? '#10b98155' : '#86efac', borderWidth: 1 }]}
              onPress={handleSyncStampRules}
              disabled={syncingRules}
            >
              {syncingRules ? (
                <ActivityIndicator size="small" color={isDark ? "#34d399" : "#059669"} />
              ) : (
                <Ionicons name="cloud-download-outline" size={18} color={isDark ? "#34d399" : "#059669"} />
              )}
            </TouchableOpacity>
          </View>
        </View>

        {activePallet ? (
          <View style={styles.progressContainer}>
            <View style={styles.progressHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <Text style={styles.progressText}>
                  Tiến độ: <Text style={styles.progressHighlight}>{boxes.length}</Text> / {activePallet.target_qty} thùng
                </Text>
                {boxes.length > 0 && (
                  <TouchableOpacity
                    style={styles.resetButton}
                    onPress={handleResetActivePallet}
                  >
                    <Ionicons name="refresh-outline" size={12} color="#ef4444" />
                    <Text style={styles.resetButtonText}>Làm mới</Text>
                  </TouchableOpacity>
                )}
              </View>
              <Text style={styles.weightText}>
                Tổng: <Text style={styles.progressHighlight}>{activePallet.total_weight.toFixed(1)}</Text> Kg
              </Text>
            </View>
            <View style={styles.progressBarBg}>
              <View
                style={[
                  styles.progressBarFill,
                  { width: `${Math.min(100, (boxes.length / activePallet.target_qty) * 100)}%` },
                  isPalletFull && styles.progressBarFull
                ]}
              />
            </View>
          </View>
        ) : null}
      </View>

      {stampPureVoiceMode ? (
        /* ══════════════════════════════════════════════════════════════════════
           CHẾ ĐỘ ĐÓNG DẤU THUẦN ĐỌC MÃ SỐ (TIẾT KIỆM PIN · SIÊU TỐC KHO ĐÔNG)
           ══════════════════════════════════════════════════════════════════════ */
        <View style={{ flex: 1 }}>

          {successBanner && (
            <View
              style={{
                marginHorizontal: 12,
                marginTop: 8,
                paddingVertical: 7,
                paddingHorizontal: 12,
                borderRadius: 10,
                backgroundColor: isDark ? '#065f46' : '#d1fae5',
                borderWidth: 1,
                borderColor: '#10b981',
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: '800', color: isDark ? '#ecfdf5' : '#065f46', textAlign: 'center' }}>
                {successBanner}
              </Text>
            </View>
          )}

          {!activePallet ? (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
              <View
                style={{
                  width: 64,
                  height: 64,
                  borderRadius: 20,
                  backgroundColor: isDark ? 'rgba(245, 158, 11, 0.14)' : '#fef3c7',
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderWidth: 1,
                  borderColor: '#f59e0b',
                }}
              >
                <Ionicons name="mic" size={32} color="#f59e0b" />
              </View>
              <Text style={{ fontSize: 16, fontWeight: '900', color: isDark ? '#f8fafc' : '#0f172a' }}>
                Chưa chọn Pallet để đọc mã số
              </Text>
              <Text style={{ fontSize: 12, color: isDark ? '#94a3b8' : '#64748b', textAlign: 'center', maxWidth: 280 }}>
                Chọn hoặc nhập STT Pallet đầu tiên. Sau khi chốt đủ thùng, hệ thống sẽ tự động nhảy sang STT + 1 liên tục.
              </Text>
              <TouchableOpacity
                onPress={() => openNewPalletModal()}
                activeOpacity={0.85}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  paddingHorizontal: 22,
                  paddingVertical: 13,
                  borderRadius: 14,
                  backgroundColor: '#059669',
                }}
              >
                <Ionicons name="add-circle" size={20} color="#ffffff" />
                <Text style={{ color: '#ffffff', fontSize: 14, fontWeight: '900' }}>
                  Chọn / Nhập STT Pallet Ngay
                </Text>
              </TouchableOpacity>
            </View>
          ) : (
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{ padding: 12, paddingBottom: 28, gap: 10 }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/* KHỐI NHẬP & MIC SIÊU TỐC DÒNG 1 + DÒNG 2 (HỖ TRỢ NHIỀU DÒNG TỰ BÙ TRỪ SL) */}
              {(() => {
                const cleanL1 = sanitizeVoiceStampInput(manualLine1, true);
                const cleanL2 = sanitizeVoiceStampInput(manualLine2, false);
                const l1Digits = cleanL1.replace(/[^0-9]/g, '').length;
                const l2Digits = cleanL2.length;
                const dec = decodeStamp(cleanL1, cleanL2, dictMap, activeFormat);
                const l1Corpus = [
                  ...dailyStampHistory.map(h => ({ line1: h.line1, productTitle: h.productTitle })),
                  ...historicalStampCorpus.line1List,
                ];
                const l2Corpus = [
                  ...dailyStampHistory.map(h => h.line2),
                  ...historicalStampCorpus.line2List,
                ];
                const l1Sugs = suggestLine1Fixes(cleanL1, dictMap, l1Corpus);
                const l2Sugs = suggestLine2Fixes(cleanL2, dictMap, l2Corpus);
                const l2Errors = cleanL2.length >= 13 ? diagnoseLine2Errors(cleanL2, dictMap) : [];
                const countNum = Math.max(1, parseInt(manualCount, 10) || activePallet.target_qty || defaultTargetQty || 30);
                const sumExtraL1 = extraLine1Rows.reduce((acc, r) => acc + (parseInt(r.qty, 10) || 0), 0);
                const sumExtraL2 = extraLine2Rows.reduce((acc, r) => acc + (parseInt(r.qty, 10) || 0), 0);
                const l1PrimaryQty = Math.max(0, countNum - sumExtraL1);
                const l2PrimaryQty = Math.max(0, countNum - sumExtraL2);
                const hasMultiL1 = extraLine1Rows.length > 0;
                const hasMultiL2 = extraLine2Rows.length > 0;
                const willCompletePallet = autoCompleteOnFull && boxes.length + countNum >= activePallet.target_qty;
                const nextSttPreview = getNextSTT(activePallet.code);

                const aliasByCode12 = new Map<string, StampProductAliasEntry>();
                for (const a of stampProductAliases) {
                  const d12 = (a.code || '').replace(/[^0-9]/g, '').slice(0, 12);
                  if (d12.length === 12) aliasByCode12.set(d12, a);
                }

                const renderRecentLine1Dropdown = (
                  inputKey: string,
                  currentRaw: string,
                  onPick: (val: string) => void
                ) => {
                  const trimmedRaw = (currentRaw || '').trim();
                  const hasLetters = /[a-zA-ZÀ-ỹ]/.test(trimmedRaw);
                  if (activeSuggestInputKey !== inputKey && activeVoiceField !== inputKey && !hasLetters) return null;

                  // CHẾ ĐỘ 1: Người dùng gõ tên viết tắt / tên SP (VD: "đô b", "dona c", "ri6"...) -> Bắc cầu ra mã Dòng 1
                  if (hasLetters) {
                    const aliasMatches = searchStampCodesByAlias(trimmedRaw, stampProductAliases, dictMap, l1Corpus);
                    return (
                      <View
                        style={{
                          marginTop: 6,
                          padding: 8,
                          borderRadius: 10,
                          backgroundColor: isDark ? '#0b1526' : '#ecfdf5',
                          borderWidth: 1,
                          borderColor: isDark ? 'rgba(16, 185, 129, 0.55)' : '#6ee7b7',
                          gap: 6,
                        }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                          <Text style={{ fontSize: 10.5, fontWeight: '800', color: isDark ? '#34d399' : '#047857' }}>
                            🔍 Gợi ý theo tên viết tắt / SP ({aliasMatches.length} — chạm để điền mã):
                          </Text>
                          <TouchableOpacity
                            onPress={() => setActiveSuggestInputKey(null)}
                            style={{ paddingHorizontal: 6, paddingVertical: 1 }}
                          >
                            <Text style={{ fontSize: 10, fontWeight: '800', color: '#94a3b8' }}>Ẩn ✕</Text>
                          </TouchableOpacity>
                        </View>
                        {aliasMatches.length === 0 ? (
                          <Text style={{ fontSize: 11, color: '#94a3b8', paddingVertical: 6, textAlign: 'center' }}>
                            Không tìm thấy mã sản phẩm khớp với "{trimmedRaw}"
                          </Text>
                        ) : (
                          <ScrollView
                            style={{ maxHeight: 240 }}
                            nestedScrollEnabled
                            keyboardShouldPersistTaps="handled"
                            showsVerticalScrollIndicator={false}
                          >
                            <View style={{ gap: 5 }}>
                              {aliasMatches.map(m => (
                                <TouchableOpacity
                                  key={m.line1}
                                  onPress={() => {
                                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                    onPick(m.line1);
                                    setActiveSuggestInputKey(null);
                                  }}
                                  style={{
                                    width: '100%',
                                    paddingHorizontal: 9,
                                    paddingVertical: 6,
                                    borderRadius: 8,
                                    backgroundColor: isDark ? '#1e293b' : '#ffffff',
                                    borderWidth: 1,
                                    borderColor: isDark ? '#334155' : '#a7f3d0',
                                  }}
                                >
                                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                                    <Text style={{ fontSize: 12.5, fontWeight: '900', color: isDark ? '#fbbf24' : '#b45309' }}>
                                      {m.line1}
                                    </Text>
                                    {!!m.aliases && (
                                      <Text
                                        style={{
                                          fontSize: 10,
                                          fontWeight: '800',
                                          color: isDark ? '#6ee7b7' : '#065f46',
                                          backgroundColor: isDark ? 'rgba(16, 185, 129, 0.2)' : '#d1fae5',
                                          paddingHorizontal: 6,
                                          paddingVertical: 1.5,
                                          borderRadius: 5,
                                        }}
                                        numberOfLines={1}
                                      >
                                        🏷️ {m.aliases}
                                      </Text>
                                    )}
                                  </View>
                                  {!!m.productTitle && (
                                    <Text style={{ fontSize: 10.5, fontWeight: '600', color: isDark ? '#e2e8f0' : '#334155', marginTop: 2, lineHeight: 14 }}>
                                      {m.productTitle}
                                    </Text>
                                  )}
                                  {!!m.sku && (
                                    <Text style={{ fontSize: 9.5, color: '#64748b', marginTop: 1 }}>
                                      SKU: {m.sku}
                                    </Text>
                                  )}
                                </TouchableOpacity>
                              ))}
                            </View>
                          </ScrollView>
                        )}
                      </View>
                    );
                  }

                  // CHẾ ĐỘ 2: Đang trống hoặc đang nhập/nói số -> hiện 10 mẫu Dòng 1 gần nhất
                  const cleanCur = sanitizeVoiceStampInput(currentRaw, true);
                  const curDigits = cleanCur.replace(/[^0-9]/g, '');
                  const seen = new Set<string>();
                  const items: Array<{ line1: string; productTitle: string; aliases?: string; tag?: string }> = [];

                  const pushItem = (rawCode: string, rawTitle?: string, tag?: string) => {
                    if (items.length >= 10) return;
                    const norm = sanitizeVoiceStampInput(rawCode, true);
                    const digits = norm.replace(/[^0-9]/g, '');
                    if (digits.length < 10 || seen.has(norm)) return;
                    if (norm === cleanCur) return;
                    if (curDigits.length > 0 && curDigits.length < 12 && !digits.includes(curDigits)) return;
                    seen.add(norm);
                    const matchedAlias = aliasByCode12.get(digits.slice(0, 12));
                    let title = (rawTitle || matchedAlias?.rule_name || matchedAlias?.product_name || '').trim();
                    if (!title) {
                      const d = decodeStamp(norm, '', dictMap, activeFormat);
                      title = d?.product_name_full || d?.special_12_name || '';
                    }
                    items.push({ line1: norm, productTitle: title, aliases: matchedAlias?.aliases || undefined, tag });
                  };

                  // 1. Ưu tiên cao nhất: vừa quét gần nhất (hôm nay + lịch sử + LOT đã tải về)
                  for (const item of l1Corpus) {
                    pushItem(item.line1, item.productTitle);
                    if (items.length >= 10) break;
                  }

                  // 2. Nếu chưa đủ 10 mẫu: bổ sung từ bảng mã Ngoại lệ 12 số đã tải về
                  if (items.length < 10 && dictMap['special_12']) {
                    for (const [spCode, spName] of Object.entries(dictMap['special_12'])) {
                      const cleanSp = spCode.replace(/[^0-9]/g, '');
                      if (cleanSp.length >= 12) {
                        pushItem(`${cleanSp.slice(0, 12)}-0`, spName, 'Quy tắc');
                      }
                      if (items.length >= 10) break;
                    }
                  }

                  if (items.length === 0) return null;
                  return (
                    <View
                      style={{
                        marginTop: 6,
                        padding: 8,
                        borderRadius: 10,
                        backgroundColor: isDark ? '#111827' : '#fffbeb',
                        borderWidth: 1,
                        borderColor: isDark ? 'rgba(245, 158, 11, 0.45)' : '#fcd34d',
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <Text style={{ fontSize: 10.5, fontWeight: '800', color: isDark ? '#fbbf24' : '#92400e' }}>
                          🕒 Dòng 1 gần nhất ({items.length}/10 — chạm để điền):
                        </Text>
                        <TouchableOpacity
                          onPress={() => setActiveSuggestInputKey(null)}
                          style={{ paddingHorizontal: 6, paddingVertical: 1 }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: '800', color: '#94a3b8' }}>Ẩn ✕</Text>
                        </TouchableOpacity>
                      </View>
                      <ScrollView
                        style={{ maxHeight: 210 }}
                        nestedScrollEnabled
                        keyboardShouldPersistTaps="handled"
                        showsVerticalScrollIndicator={false}
                      >
                        <View style={{ gap: 4 }}>
                          {items.map(it => (
                            <TouchableOpacity
                              key={it.line1}
                              onPress={() => {
                                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                onPick(it.line1);
                                setActiveSuggestInputKey(null);
                              }}
                              style={{
                                width: '100%',
                                paddingHorizontal: 9,
                                paddingVertical: 5.5,
                                borderRadius: 8,
                                backgroundColor: isDark ? '#1e293b' : '#ffffff',
                                borderWidth: 1,
                                borderColor: isDark ? '#334155' : '#fde68a',
                              }}
                            >
                              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                                <Text style={{ fontSize: 12, fontWeight: '900', color: isDark ? '#fbbf24' : '#b45309' }}>
                                  {it.line1}
                                </Text>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                  {!!it.aliases && (
                                    <Text
                                      style={{
                                        fontSize: 9,
                                        fontWeight: '800',
                                        color: isDark ? '#6ee7b7' : '#065f46',
                                        backgroundColor: isDark ? 'rgba(16, 185, 129, 0.18)' : '#d1fae5',
                                        paddingHorizontal: 5,
                                        paddingVertical: 1,
                                        borderRadius: 4,
                                      }}
                                    >
                                      {it.aliases}
                                    </Text>
                                  )}
                                  {it.tag && (
                                    <Text
                                      style={{
                                        fontSize: 8.5,
                                        fontWeight: '800',
                                        color: isDark ? '#94a3b8' : '#64748b',
                                        backgroundColor: isDark ? '#0f172a' : '#f1f5f9',
                                        paddingHorizontal: 5,
                                        paddingVertical: 1,
                                        borderRadius: 4,
                                      }}
                                    >
                                      {it.tag}
                                    </Text>
                                  )}
                                </View>
                              </View>
                              {!!it.productTitle && (
                                <Text style={{ fontSize: 10.5, fontWeight: '600', color: isDark ? '#e2e8f0' : '#334155', marginTop: 1.5, lineHeight: 14 }}>
                                  {it.productTitle}
                                </Text>
                              )}
                            </TouchableOpacity>
                          ))}
                        </View>
                      </ScrollView>
                    </View>
                  );
                };

                const renderRecentLine2Dropdown = (
                  inputKey: string,
                  currentRaw: string,
                  onPick: (val: string) => void
                ) => {
                  if (activeSuggestInputKey !== inputKey && activeVoiceField !== inputKey) return null;
                  const cleanCur = sanitizeVoiceStampInput(currentRaw, false);
                  const seen = new Set<string>();
                  const items: string[] = [];
                  for (const rawL2 of l2Corpus) {
                    const code = (rawL2 || '').replace(/[^0-9]/g, '');
                    if (code.length !== 16 || seen.has(code)) continue;
                    if (code === cleanCur) continue;
                    if (cleanCur.length > 0 && cleanCur.length < 15 && !code.includes(cleanCur)) {
                      continue;
                    }
                    seen.add(code);
                    items.push(code);
                    if (items.length >= 10) break;
                  }
                  if (items.length === 0) return null;
                  return (
                    <View
                      style={{
                        marginTop: 6,
                        padding: 8,
                        borderRadius: 10,
                        backgroundColor: isDark ? '#0b1726' : '#ecfdf5',
                        borderWidth: 1,
                        borderColor: isDark ? 'rgba(16, 185, 129, 0.45)' : '#6ee7b7',
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <Text style={{ fontSize: 10.5, fontWeight: '800', color: isDark ? '#34d399' : '#047857' }}>
                          🕒 Dòng 2 gần nhất ({items.length}/10 — chạm để điền):
                        </Text>
                        <TouchableOpacity
                          onPress={() => setActiveSuggestInputKey(null)}
                          style={{ paddingHorizontal: 6, paddingVertical: 1 }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: '800', color: '#94a3b8' }}>Ẩn ✕</Text>
                        </TouchableOpacity>
                      </View>
                      <ScrollView
                        style={{ maxHeight: 240 }}
                        nestedScrollEnabled
                        keyboardShouldPersistTaps="handled"
                        showsVerticalScrollIndicator={false}
                      >
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
                          {items.map(code => {
                            const pDay = code.slice(1, 3);
                            const pMonth = code.slice(3, 5);
                            const rDay = code.slice(5, 7);
                            const rMonth = code.slice(7, 9);
                            const rYear = code.slice(9, 11);
                            const provName = dictMap['province']?.[code.slice(14, 16)] || '';
                            const shortInfo = `ĐG ${pDay}/${pMonth} · NL ${rDay}/${rMonth}/${rYear}${provName ? ` · ${provName}` : ''}`;
                            return (
                              <TouchableOpacity
                                key={code}
                                onPress={() => {
                                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                  onPick(code);
                                  setActiveSuggestInputKey(null);
                                }}
                                style={{
                                  width: '48.6%',
                                  paddingHorizontal: 8,
                                  paddingVertical: 6,
                                  borderRadius: 8,
                                  backgroundColor: isDark ? '#1e293b' : '#ffffff',
                                  borderWidth: 1,
                                  borderColor: isDark ? '#334155' : '#a7f3d0',
                                }}
                              >
                                <Text style={{ fontSize: 11, fontWeight: '900', color: isDark ? '#34d399' : '#047857' }} numberOfLines={1}>
                                  {code}
                                </Text>
                                <Text style={{ fontSize: 9.5, color: isDark ? '#cbd5e1' : '#475569', marginTop: 2 }}>
                                  {shortInfo}
                                </Text>
                              </TouchableOpacity>
                            );
                          })}
                        </View>
                      </ScrollView>
                    </View>
                  );
                };

                return (
                  <>
                    <View
                      style={{
                        padding: 12,
                        borderRadius: 16,
                        backgroundColor: isDark ? '#0f172a' : '#ffffff',
                        borderWidth: 1,
                        borderColor: isDark ? '#1e293b' : '#e2e8f0',
                        gap: 12,
                      }}
                    >
                      {/* DÒNG 1 (HỖ TRỢ NHIỀU DÒNG SẢN PHẨM + CỘT SỐ LƯỢNG TỰ TRỪ) */}
                      <View>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap', gap: 4 }}>
                          <Text style={{ fontSize: 11.5, fontWeight: '900', color: isDark ? '#fbbf24' : '#b45309' }}>
                            DÒNG 1 (MÃ SP){hasMultiL1 ? ` · ${extraLine1Rows.length + 1} DÒNG` : ':'}
                          </Text>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            <TouchableOpacity
                              onPress={handleAddExtraLine1Row}
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 3,
                                paddingHorizontal: 7,
                                paddingVertical: 3,
                                borderRadius: 6,
                                backgroundColor: isDark ? 'rgba(245, 158, 11, 0.2)' : '#fef3c7',
                                borderWidth: 1,
                                borderColor: '#f59e0b',
                              }}
                            >
                              <Ionicons name="add-circle" size={12} color={isDark ? '#fbbf24' : '#b45309'} />
                              <Text style={{ fontSize: 10, fontWeight: '900', color: isDark ? '#fbbf24' : '#b45309' }}>
                                Thêm dòng
                              </Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                              onPress={() => {
                                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                setPinPureLine1(p => !p);
                              }}
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 3,
                                paddingHorizontal: 7,
                                paddingVertical: 2.5,
                                borderRadius: 6,
                                backgroundColor: pinPureLine1
                                  ? (isDark ? 'rgba(16, 185, 129, 0.2)' : '#d1fae5')
                                  : (isDark ? '#1e293b' : '#f1f5f9'),
                                borderWidth: 1,
                                borderColor: pinPureLine1 ? '#10b981' : (isDark ? '#334155' : '#cbd5e1'),
                              }}
                            >
                              <Ionicons
                                name={pinPureLine1 ? 'pricetag' : 'pricetag-outline'}
                                size={11}
                                color={pinPureLine1 ? '#10b981' : '#94a3b8'}
                              />
                              <Text
                                style={{
                                  fontSize: 10,
                                  fontWeight: '800',
                                  color: pinPureLine1 ? (isDark ? '#34d399' : '#047857') : '#94a3b8',
                                }}
                              >
                                {pinPureLine1 ? 'Đã ghim SP' : 'Ghim SP'}
                              </Text>
                            </TouchableOpacity>

                            {!!lastManualLine1 && lastManualLine1 !== cleanL1 && (
                              <TouchableOpacity
                                onPress={() => setManualLine1(lastManualLine1)}
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 2.5,
                                  borderRadius: 6,
                                  backgroundColor: isDark ? 'rgba(245, 158, 11, 0.2)' : '#fef3c7',
                                  borderWidth: 1,
                                  borderColor: '#f59e0b',
                                }}
                              >
                                <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fbbf24' : '#b45309' }}>
                                  ⚡ Lặp D1
                                </Text>
                              </TouchableOpacity>
                            )}

                            {!hasMultiL1 && (
                              <Text style={{ fontSize: 11, fontWeight: '900', color: l1Digits >= 12 ? '#10b981' : '#94a3b8' }}>
                                {l1Digits} số
                              </Text>
                            )}
                          </View>
                        </View>

                        {hasMultiL1 && (
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                            <Text style={{ flex: 1, fontSize: 10, fontWeight: '800', color: isDark ? '#94a3b8' : '#64748b' }}>
                              Hàng #1 (tự trừ từ {countNum} thùng)
                            </Text>
                            <Text style={{ width: 52, textAlign: 'center', fontSize: 10, fontWeight: '900', color: '#f59e0b' }}>
                              SL
                            </Text>
                            <View style={{ width: 44 }} />
                          </View>
                        )}

                        {/* DÒNG 1 - HÀNG #1 (GỐC — THẲNG CỘT TUYỆT ĐỐI 44px) */}
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <View style={{ flex: 1, position: 'relative', justifyContent: 'center' }}>
                            <TextInput
                              ref={manualLine1InputRef}
                              style={[
                                styles.textInput,
                                {
                                  marginBottom: 0,
                                  height: 44,
                                  paddingVertical: 0,
                                  paddingHorizontal: 11,
                                  paddingRight: 30,
                                  fontSize: hasMultiL1 ? 15 : 16.5,
                                  fontWeight: '900',
                                  color: isDark ? '#fbbf24' : '#b45309',
                                  borderColor: l1Digits >= 12 ? '#10b981' : (isDark ? '#334155' : '#cbd5e1'),
                                },
                              ]}
                              value={manualLine1}
                              onPressIn={() => {
                                setFocusedRowTarget({ group: 'line1', extraId: null });
                                setActiveSuggestInputKey('line1');
                              }}
                              onFocus={() => {
                                setFocusedRowTarget({ group: 'line1', extraId: null });
                                setActiveSuggestInputKey('line1');
                              }}
                              onChangeText={setManualLine1}
                              onEndEditing={() => {
                                if (!/[a-zA-ZÀ-ỹ]/.test(manualLine1)) {
                                  setManualLine1(sanitizeVoiceStampInput(manualLine1, true));
                                }
                              }}
                              placeholder="Nhập mã số hoặc tên viết tắt (VD: đô b)..."
                              placeholderTextColor="#64748b"
                              keyboardType="default"
                              autoCorrect={false}
                              autoCapitalize="none"
                              returnKeyType="next"
                            />
                            {!!manualLine1 && (
                              <TouchableOpacity
                                onPress={() => setManualLine1('')}
                                style={{ position: 'absolute', right: 6, padding: 4 }}
                              >
                                <Ionicons name="close-circle" size={18} color="#94a3b8" />
                              </TouchableOpacity>
                            )}
                          </View>

                          {hasMultiL1 && (
                            <TextInput
                              value={String(l1PrimaryQty)}
                              onChangeText={t => handlePrimaryQtyManualEdit('line1', t, countNum)}
                              keyboardType="number-pad"
                              placeholder="SL"
                              placeholderTextColor="#64748b"
                              style={{
                                width: 52,
                                height: 44,
                                borderRadius: 10,
                                borderWidth: 1.5,
                                borderColor: l1PrimaryQty > 0 ? '#f59e0b' : '#ef4444',
                                backgroundColor: isDark ? 'rgba(245, 158, 11, 0.14)' : '#fffbeb',
                                color: isDark ? '#fbbf24' : '#b45309',
                                fontSize: 15.5,
                                fontWeight: '900',
                                textAlign: 'center',
                              }}
                            />
                          )}

                          <TouchableOpacity
                            onPress={() => handleToggleManualVoice('line1')}
                            activeOpacity={0.8}
                            style={{
                              width: 44,
                              height: 44,
                              borderRadius: 11,
                              backgroundColor: activeVoiceField === 'line1' ? '#dc2626' : '#0284c7',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Ionicons name={activeVoiceField === 'line1' ? 'stop' : 'mic'} size={20} color="#ffffff" />
                          </TouchableOpacity>
                        </View>

                        {activeVoiceField === 'line1' && (
                          <Text style={{ fontSize: 11.5, fontWeight: '800', color: '#f87171', marginTop: 4 }}>
                            🎙️ Đang nghe Dòng 1 #1... (đọc liền các chữ số)
                          </Text>
                        )}
                        {!!cleanL1 && cleanL1 !== manualLine1 && (
                          <Text style={{ fontSize: 11.5, fontWeight: '800', color: '#fbbf24', marginTop: 3 }}>
                            → Chuẩn hóa: {cleanL1}
                          </Text>
                        )}
                        {l1Sugs.length === 0 && renderRecentLine1Dropdown('line1', manualLine1, setManualLine1)}

                        {l1Sugs.length > 0 && (
                          <View
                            style={{
                              marginTop: 6,
                              padding: 8,
                              borderRadius: 10,
                              backgroundColor: isDark ? 'rgba(136, 19, 55, 0.28)' : '#fff1f2',
                              borderWidth: 1,
                              borderColor: '#f43f5e',
                              gap: 5,
                            }}
                          >
                            <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fda4af' : '#be123c' }}>
                              ✨ Gợi ý sửa thiếu/sai số Dòng 1 (chạm để điền):
                            </Text>
                            {l1Sugs.map(sug => (
                              <TouchableOpacity
                                key={sug.value}
                                onPress={() => {
                                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                  setManualLine1(sug.value);
                                }}
                                style={{
                                  paddingHorizontal: 9,
                                  paddingVertical: 6,
                                  borderRadius: 8,
                                  backgroundColor: isDark ? '#0f172a' : '#ffffff',
                                  borderWidth: 1,
                                  borderColor: isDark ? '#334155' : '#fecdd3',
                                }}
                              >
                                <Text style={{ fontSize: 13, fontWeight: '900', letterSpacing: 0.4 }}>
                                  {sug.segments.map((seg, sIdx) => (
                                    <Text
                                      key={sIdx}
                                      style={
                                        seg.highlight
                                          ? { color: '#ef4444', backgroundColor: isDark ? 'rgba(239,68,68,0.24)' : '#fee2e2', fontWeight: '900' }
                                          : { color: isDark ? '#fbbf24' : '#b45309' }
                                      }
                                    >
                                      {seg.text}
                                    </Text>
                                  ))}
                                </Text>
                                <Text style={{ fontSize: 10, color: isDark ? '#94a3b8' : '#475569', marginTop: 1 }} numberOfLines={1}>
                                  {sug.summary}
                                </Text>
                              </TouchableOpacity>
                            ))}
                          </View>
                        )}

                        {/* CÁC DÒNG 1 PHỤ (#2, #3...) KHI BẤM [+ THÊM DÒNG] */}
                        {extraLine1Rows.map((row, rIdx) => {
                          const voiceKey = `line1_extra:${row.id}`;
                          const rowClean = sanitizeVoiceStampInput(row.value, true);
                          const rowDigits = rowClean.replace(/[^0-9]/g, '').length;
                          const rowSugs = suggestLine1Fixes(rowClean, dictMap, l1Corpus);
                          const rowDec = decodeStamp(rowClean, cleanL2, dictMap, activeFormat);

                          return (
                            <View key={row.id} style={{ marginTop: 8 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 3 }}>
                                <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fbbf24' : '#b45309' }}>
                                  Hàng #{rIdx + 2}
                                </Text>
                                <TouchableOpacity
                                  onPress={() => {
                                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                    setExtraLine1Rows(prev => prev.filter(x => x.id !== row.id));
                                  }}
                                  style={{ flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 4 }}
                                >
                                  <Ionicons name="close-circle-outline" size={13} color="#ef4444" />
                                  <Text style={{ fontSize: 10, fontWeight: '800', color: '#ef4444' }}>Xóa dòng</Text>
                                </TouchableOpacity>
                              </View>

                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                <View style={{ flex: 1, position: 'relative', justifyContent: 'center' }}>
                                  <TextInput
                                    ref={el => {
                                      extraRowInputRefs.current[voiceKey] = el;
                                    }}
                                    style={[
                                      styles.textInput,
                                      {
                                        marginBottom: 0,
                                        height: 44,
                                        paddingVertical: 0,
                                        paddingHorizontal: 11,
                                        paddingRight: 30,
                                        fontSize: 15,
                                        fontWeight: '900',
                                        color: isDark ? '#fbbf24' : '#b45309',
                                        borderColor: rowDigits >= 12 ? '#10b981' : (isDark ? '#334155' : '#cbd5e1'),
                                      },
                                    ]}
                                    value={row.value}
                                    onPressIn={() => {
                                      setFocusedRowTarget({ group: 'line1', extraId: row.id });
                                      setActiveSuggestInputKey(voiceKey);
                                    }}
                                    onFocus={() => {
                                      setFocusedRowTarget({ group: 'line1', extraId: row.id });
                                      setActiveSuggestInputKey(voiceKey);
                                    }}
                                    onChangeText={t =>
                                      setExtraLine1Rows(prev => prev.map(x => (x.id === row.id ? { ...x, value: t } : x)))
                                    }
                                    onEndEditing={() =>
                                      setExtraLine1Rows(prev =>
                                        prev.map(x =>
                                          x.id === row.id && !/[a-zA-ZÀ-ỹ]/.test(x.value)
                                            ? { ...x, value: sanitizeVoiceStampInput(x.value, true) }
                                            : x
                                        )
                                      )
                                    }
                                    placeholder={`Mã số hoặc tên viết tắt #${rIdx + 2}`}
                                    placeholderTextColor="#64748b"
                                    keyboardType="default"
                                    autoCorrect={false}
                                    autoCapitalize="none"
                                  />
                                  {!!row.value && (
                                    <TouchableOpacity
                                      onPress={() =>
                                        setExtraLine1Rows(prev => prev.map(x => (x.id === row.id ? { ...x, value: '' } : x)))
                                      }
                                      style={{ position: 'absolute', right: 6, padding: 4 }}
                                    >
                                      <Ionicons name="close-circle" size={18} color="#94a3b8" />
                                    </TouchableOpacity>
                                  )}
                                </View>

                                <TextInput
                                  value={row.qty}
                                  onChangeText={t => {
                                    const onlyDigits = t.replace(/[^0-9]/g, '');
                                    setExtraLine1Rows(prev => prev.map(x => (x.id === row.id ? { ...x, qty: onlyDigits } : x)));
                                  }}
                                  keyboardType="number-pad"
                                  placeholder="SL"
                                  placeholderTextColor="#64748b"
                                  style={{
                                    width: 52,
                                    height: 44,
                                    borderRadius: 10,
                                    borderWidth: 1.5,
                                    borderColor: parseInt(row.qty, 10) > 0 ? '#10b981' : '#f59e0b',
                                    backgroundColor: isDark ? '#1e293b' : '#ffffff',
                                    color: isDark ? '#34d399' : '#047857',
                                    fontSize: 15.5,
                                    fontWeight: '900',
                                    textAlign: 'center',
                                  }}
                                />

                                <TouchableOpacity
                                  onPress={() => handleToggleManualVoice(voiceKey)}
                                  activeOpacity={0.8}
                                  style={{
                                    width: 44,
                                    height: 44,
                                    borderRadius: 11,
                                    backgroundColor: activeVoiceField === voiceKey ? '#dc2626' : '#0284c7',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                  }}
                                >
                                  <Ionicons name={activeVoiceField === voiceKey ? 'stop' : 'mic'} size={20} color="#ffffff" />
                                </TouchableOpacity>
                              </View>

                              {activeVoiceField === voiceKey && (
                                <Text style={{ fontSize: 11, fontWeight: '800', color: '#f87171', marginTop: 3 }}>
                                  🎙️ Đang nghe Dòng 1 #{rIdx + 2}...
                                </Text>
                              )}
                              {!!rowDec?.product_name_full && (
                                <Text style={{ fontSize: 10.5, fontWeight: '700', color: isDark ? '#cbd5e1' : '#475569', marginTop: 2, marginLeft: 28 }} numberOfLines={1}>
                                  ↳ {rowDec.product_name_full}
                                </Text>
                              )}
                              {rowSugs.length === 0 &&
                                renderRecentLine1Dropdown(voiceKey, row.value, val =>
                                  setExtraLine1Rows(prev => prev.map(x => (x.id === row.id ? { ...x, value: val } : x)))
                                )}
                              {rowSugs.length > 0 && (
                                <View
                                  style={{
                                    marginTop: 5,
                                    marginLeft: 28,
                                    padding: 7,
                                    borderRadius: 10,
                                    backgroundColor: isDark ? 'rgba(136, 19, 55, 0.28)' : '#fff1f2',
                                    borderWidth: 1,
                                    borderColor: '#f43f5e',
                                    gap: 4,
                                  }}
                                >
                                  {rowSugs.map(sug => (
                                    <TouchableOpacity
                                      key={sug.value}
                                      onPress={() => {
                                        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                        setExtraLine1Rows(prev =>
                                          prev.map(x => (x.id === row.id ? { ...x, value: sug.value } : x))
                                        );
                                      }}
                                      style={{
                                        paddingHorizontal: 8,
                                        paddingVertical: 5,
                                        borderRadius: 8,
                                        backgroundColor: isDark ? '#0f172a' : '#ffffff',
                                        borderWidth: 1,
                                        borderColor: isDark ? '#334155' : '#fecdd3',
                                      }}
                                    >
                                      <Text style={{ fontSize: 12.5, fontWeight: '900' }}>
                                        {sug.segments.map((seg, sIdx) => (
                                          <Text
                                            key={sIdx}
                                            style={
                                              seg.highlight
                                                ? { color: '#ef4444', backgroundColor: isDark ? 'rgba(239,68,68,0.24)' : '#fee2e2', fontWeight: '900' }
                                                : { color: isDark ? '#fbbf24' : '#b45309' }
                                            }
                                          >
                                            {seg.text}
                                          </Text>
                                        ))}
                                      </Text>
                                    </TouchableOpacity>
                                  ))}
                                </View>
                              )}
                            </View>
                          );
                        })}
                      </View>

                      {/* DÒNG 2 (HỖ TRỢ NHIỀU DÒNG NGÀY/NGUỒN GỐC + CỘT SỐ LƯỢNG TỰ TRỪ) */}
                      <View>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap', gap: 4 }}>
                          <Text style={{ fontSize: 11.5, fontWeight: '900', color: isDark ? '#34d399' : '#047857' }}>
                            DÒNG 2 (16 SỐ · NGÀY & NGUỒN){hasMultiL2 ? ` · ${extraLine2Rows.length + 1} DÒNG` : ':'}
                          </Text>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                            <TouchableOpacity
                              onPress={handleAddExtraLine2Row}
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 3,
                                paddingHorizontal: 7,
                                paddingVertical: 3,
                                borderRadius: 6,
                                backgroundColor: isDark ? 'rgba(16, 185, 129, 0.2)' : '#d1fae5',
                                borderWidth: 1,
                                borderColor: '#10b981',
                              }}
                            >
                              <Ionicons name="add-circle" size={12} color={isDark ? '#34d399' : '#047857'} />
                              <Text style={{ fontSize: 10, fontWeight: '900', color: isDark ? '#34d399' : '#047857' }}>
                                Thêm dòng
                              </Text>
                            </TouchableOpacity>

                            {!hasMultiL2 && (
                              <Text style={{ fontSize: 11, fontWeight: '900', color: l2Digits === 16 ? '#10b981' : '#94a3b8' }}>
                                {l2Digits}/16 số
                              </Text>
                            )}
                          </View>
                        </View>

                        {hasMultiL2 && (
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                            <Text style={{ flex: 1, fontSize: 10, fontWeight: '800', color: isDark ? '#94a3b8' : '#64748b' }}>
                              Hàng #1 (tự trừ từ {countNum} thùng)
                            </Text>
                            <Text style={{ width: 52, textAlign: 'center', fontSize: 10, fontWeight: '900', color: '#10b981' }}>
                              SL
                            </Text>
                            <View style={{ width: 44 }} />
                          </View>
                        )}

                        {/* DÒNG 2 - HÀNG #1 (GỐC — THẲNG CỘT TUYỆT ĐỐI 44px) */}
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <View style={{ flex: 1, position: 'relative', justifyContent: 'center' }}>
                            <TextInput
                              ref={manualLine2InputRef}
                              style={[
                                styles.textInput,
                                {
                                  marginBottom: 0,
                                  height: 44,
                                  paddingVertical: 0,
                                  paddingHorizontal: 11,
                                  paddingRight: 30,
                                  fontSize: hasMultiL2 ? 15 : 16.5,
                                  fontWeight: '900',
                                  color: isDark ? '#34d399' : '#047857',
                                  borderColor: l2Digits === 16 ? '#10b981' : (isDark ? '#334155' : '#cbd5e1'),
                                },
                              ]}
                              value={manualLine2}
                              onPressIn={() => {
                                setFocusedRowTarget({ group: 'line2', extraId: null });
                                setActiveSuggestInputKey('line2');
                              }}
                              onFocus={() => {
                                setFocusedRowTarget({ group: 'line2', extraId: null });
                                setActiveSuggestInputKey('line2');
                              }}
                              onChangeText={setManualLine2}
                              onEndEditing={() => setManualLine2(sanitizeVoiceStampInput(manualLine2, false))}
                              placeholder="Đọc 1 lèo 16 số Dòng 2"
                              placeholderTextColor="#64748b"
                              keyboardType="default"
                              autoCorrect={false}
                              autoCapitalize="none"
                              returnKeyType="done"
                            />
                            {!!manualLine2 && (
                              <TouchableOpacity
                                onPress={() => setManualLine2('')}
                                style={{ position: 'absolute', right: 6, padding: 4 }}
                              >
                                <Ionicons name="close-circle" size={18} color="#94a3b8" />
                              </TouchableOpacity>
                            )}
                          </View>

                          {hasMultiL2 && (
                            <TextInput
                              value={String(l2PrimaryQty)}
                              onChangeText={t => handlePrimaryQtyManualEdit('line2', t, countNum)}
                              keyboardType="number-pad"
                              placeholder="SL"
                              placeholderTextColor="#64748b"
                              style={{
                                width: 52,
                                height: 44,
                                borderRadius: 10,
                                borderWidth: 1.5,
                                borderColor: l2PrimaryQty > 0 ? '#10b981' : '#ef4444',
                                backgroundColor: isDark ? 'rgba(16, 185, 129, 0.14)' : '#ecfdf5',
                                color: isDark ? '#34d399' : '#047857',
                                fontSize: 15.5,
                                fontWeight: '900',
                                textAlign: 'center',
                              }}
                            />
                          )}

                          <TouchableOpacity
                            onPress={() => handleToggleManualVoice('line2')}
                            activeOpacity={0.8}
                            style={{
                              width: 44,
                              height: 44,
                              borderRadius: 11,
                              backgroundColor: activeVoiceField === 'line2' ? '#dc2626' : '#059669',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Ionicons name={activeVoiceField === 'line2' ? 'stop' : 'mic'} size={20} color="#ffffff" />
                          </TouchableOpacity>
                        </View>

                        {activeVoiceField === 'line2' && (
                          <Text style={{ fontSize: 11.5, fontWeight: '800', color: '#f87171', marginTop: 4 }}>
                            🎙️ Đang nghe Dòng 2 #1... (đọc liền 16 chữ số)
                          </Text>
                        )}
                        {!!cleanL2 && cleanL2 !== manualLine2 && (
                          <Text style={{ fontSize: 11.5, fontWeight: '800', color: '#34d399', marginTop: 3 }}>
                            → Chuẩn hóa: {cleanL2}
                          </Text>
                        )}
                        {l2Sugs.length === 0 && renderRecentLine2Dropdown('line2', manualLine2, setManualLine2)}

                        {l2Errors.length > 0 && (
                          <View style={{ marginTop: 4, gap: 2 }}>
                            {l2Errors.map((errMsg, eIdx) => (
                              <Text key={eIdx} style={{ fontSize: 11, fontWeight: '800', color: '#ef4444' }}>
                                ⚠️ {errMsg}
                              </Text>
                            ))}
                          </View>
                        )}

                        {l2Sugs.length > 0 && (
                          <View
                            style={{
                              marginTop: 6,
                              padding: 8,
                              borderRadius: 10,
                              backgroundColor: isDark ? 'rgba(136, 19, 55, 0.28)' : '#fff1f2',
                              borderWidth: 1,
                              borderColor: '#f43f5e',
                              gap: 5,
                            }}
                          >
                            <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fda4af' : '#be123c' }}>
                              ✨ Gợi ý đủ 16 số (chữ đỏ là số thiếu/khác — chạm để điền):
                            </Text>
                            {l2Sugs.map(sug => (
                              <TouchableOpacity
                                key={sug.value}
                                onPress={() => {
                                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                  setManualLine2(sug.value);
                                }}
                                style={{
                                  paddingHorizontal: 9,
                                  paddingVertical: 6,
                                  borderRadius: 8,
                                  backgroundColor: isDark ? '#0f172a' : '#ffffff',
                                  borderWidth: 1,
                                  borderColor: isDark ? '#334155' : '#fecdd3',
                                }}
                              >
                                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                  <Text style={{ fontSize: 13, fontWeight: '900', letterSpacing: 0.4, flex: 1 }}>
                                    {sug.segments.map((seg, sIdx) => (
                                      <Text
                                        key={sIdx}
                                        style={
                                          seg.highlight
                                            ? { color: '#ef4444', backgroundColor: isDark ? 'rgba(239,68,68,0.25)' : '#fee2e2', fontWeight: '900' }
                                            : { color: isDark ? '#34d399' : '#047857' }
                                        }
                                      >
                                        {seg.text}
                                      </Text>
                                    ))}
                                  </Text>
                                  <Text
                                    style={{
                                      fontSize: 9,
                                      fontWeight: '800',
                                      color: isDark ? '#cbd5e1' : '#475569',
                                      backgroundColor: isDark ? '#1e293b' : '#f1f5f9',
                                      paddingHorizontal: 5,
                                      paddingVertical: 1,
                                      borderRadius: 4,
                                    }}
                                  >
                                    {sug.source === 'history' ? 'Lịch sử' : 'Quy tắc'}
                                  </Text>
                                </View>
                                <Text style={{ fontSize: 10, color: isDark ? '#94a3b8' : '#475569', marginTop: 2 }}>
                                  {sug.summary}
                                </Text>
                              </TouchableOpacity>
                            ))}
                          </View>
                        )}

                        {/* CÁC DÒNG 2 PHỤ (#2, #3...) KHI BẤM [+ THÊM DÒNG] */}
                        {extraLine2Rows.map((row, rIdx) => {
                          const voiceKey = `line2_extra:${row.id}`;
                          const rowClean = sanitizeVoiceStampInput(row.value, false);
                          const rowDigits = rowClean.length;
                          const rowErrors = rowClean.length >= 13 ? diagnoseLine2Errors(rowClean, dictMap) : [];
                          const rowSugs = suggestLine2Fixes(rowClean, dictMap, l2Corpus);
                          const rowDec = decodeStamp(cleanL1, rowClean, dictMap, activeFormat);

                          return (
                            <View key={row.id} style={{ marginTop: 8 }}>
                              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 3 }}>
                                <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#34d399' : '#047857' }}>
                                  Hàng #{rIdx + 2}
                                </Text>
                                <TouchableOpacity
                                  onPress={() => {
                                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                    setExtraLine2Rows(prev => prev.filter(x => x.id !== row.id));
                                  }}
                                  style={{ flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 4 }}
                                >
                                  <Ionicons name="close-circle-outline" size={13} color="#ef4444" />
                                  <Text style={{ fontSize: 10, fontWeight: '800', color: '#ef4444' }}>Xóa dòng</Text>
                                </TouchableOpacity>
                              </View>

                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                <View style={{ flex: 1, position: 'relative', justifyContent: 'center' }}>
                                  <TextInput
                                    ref={el => {
                                      extraRowInputRefs.current[voiceKey] = el;
                                    }}
                                    style={[
                                      styles.textInput,
                                      {
                                        marginBottom: 0,
                                        height: 44,
                                        paddingVertical: 0,
                                        paddingHorizontal: 11,
                                        paddingRight: 30,
                                        fontSize: 15,
                                        fontWeight: '900',
                                        color: isDark ? '#34d399' : '#047857',
                                        borderColor: rowDigits === 16 ? '#10b981' : (isDark ? '#334155' : '#cbd5e1'),
                                      },
                                    ]}
                                    value={row.value}
                                    onPressIn={() => {
                                      setFocusedRowTarget({ group: 'line2', extraId: row.id });
                                      setActiveSuggestInputKey(voiceKey);
                                    }}
                                    onFocus={() => {
                                      setFocusedRowTarget({ group: 'line2', extraId: row.id });
                                      setActiveSuggestInputKey(voiceKey);
                                    }}
                                    onChangeText={t =>
                                      setExtraLine2Rows(prev => prev.map(x => (x.id === row.id ? { ...x, value: t } : x)))
                                    }
                                    onEndEditing={() =>
                                      setExtraLine2Rows(prev =>
                                        prev.map(x =>
                                          x.id === row.id ? { ...x, value: sanitizeVoiceStampInput(x.value, false) } : x
                                        )
                                      )
                                    }
                                    placeholder={`Nhập / nói 16 số #${rIdx + 2}`}
                                    placeholderTextColor="#64748b"
                                    keyboardType="default"
                                    autoCorrect={false}
                                    autoCapitalize="none"
                                  />
                                  {!!row.value && (
                                    <TouchableOpacity
                                      onPress={() =>
                                        setExtraLine2Rows(prev => prev.map(x => (x.id === row.id ? { ...x, value: '' } : x)))
                                      }
                                      style={{ position: 'absolute', right: 6, padding: 4 }}
                                    >
                                      <Ionicons name="close-circle" size={18} color="#94a3b8" />
                                    </TouchableOpacity>
                                  )}
                                </View>

                                <TextInput
                                  value={row.qty}
                                  onChangeText={t => {
                                    const onlyDigits = t.replace(/[^0-9]/g, '');
                                    setExtraLine2Rows(prev => prev.map(x => (x.id === row.id ? { ...x, qty: onlyDigits } : x)));
                                  }}
                                  keyboardType="number-pad"
                                  placeholder="SL"
                                  placeholderTextColor="#64748b"
                                  style={{
                                    width: 52,
                                    height: 44,
                                    borderRadius: 10,
                                    borderWidth: 1.5,
                                    borderColor: parseInt(row.qty, 10) > 0 ? '#10b981' : '#f59e0b',
                                    backgroundColor: isDark ? '#1e293b' : '#ffffff',
                                    color: isDark ? '#fbbf24' : '#b45309',
                                    fontSize: 15.5,
                                    fontWeight: '900',
                                    textAlign: 'center',
                                  }}
                                />

                                <TouchableOpacity
                                  onPress={() => handleToggleManualVoice(voiceKey)}
                                  activeOpacity={0.8}
                                  style={{
                                    width: 44,
                                    height: 44,
                                    borderRadius: 11,
                                    backgroundColor: activeVoiceField === voiceKey ? '#dc2626' : '#059669',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                  }}
                                >
                                  <Ionicons name={activeVoiceField === voiceKey ? 'stop' : 'mic'} size={20} color="#ffffff" />
                                </TouchableOpacity>
                              </View>

                              {activeVoiceField === voiceKey && (
                                <Text style={{ fontSize: 11, fontWeight: '800', color: '#f87171', marginTop: 3 }}>
                                  🎙️ Đang nghe Dòng 2 #{rIdx + 2}...
                                </Text>
                              )}
                              {!!rowDec?.traceability_full && (
                                <Text style={{ fontSize: 10.5, fontWeight: '700', color: isDark ? '#cbd5e1' : '#475569', marginTop: 2, marginLeft: 28 }} numberOfLines={1}>
                                  ↳ {rowDec.traceability_full}
                                </Text>
                              )}
                              {rowSugs.length === 0 &&
                                renderRecentLine2Dropdown(voiceKey, row.value, val =>
                                  setExtraLine2Rows(prev => prev.map(x => (x.id === row.id ? { ...x, value: val } : x)))
                                )}
                              {rowErrors.length > 0 && (
                                <View style={{ marginTop: 3, marginLeft: 28, gap: 1 }}>
                                  {rowErrors.map((errMsg, eIdx) => (
                                    <Text key={eIdx} style={{ fontSize: 10.5, fontWeight: '800', color: '#ef4444' }}>
                                      ⚠️ {errMsg}
                                    </Text>
                                  ))}
                                </View>
                              )}
                              {rowSugs.length > 0 && (
                                <View
                                  style={{
                                    marginTop: 5,
                                    marginLeft: 28,
                                    padding: 7,
                                    borderRadius: 10,
                                    backgroundColor: isDark ? 'rgba(136, 19, 55, 0.28)' : '#fff1f2',
                                    borderWidth: 1,
                                    borderColor: '#f43f5e',
                                    gap: 4,
                                  }}
                                >
                                  {rowSugs.map(sug => (
                                    <TouchableOpacity
                                      key={sug.value}
                                      onPress={() => {
                                        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                        setExtraLine2Rows(prev =>
                                          prev.map(x => (x.id === row.id ? { ...x, value: sug.value } : x))
                                        );
                                      }}
                                      style={{
                                        paddingHorizontal: 8,
                                        paddingVertical: 5,
                                        borderRadius: 8,
                                        backgroundColor: isDark ? '#0f172a' : '#ffffff',
                                        borderWidth: 1,
                                        borderColor: isDark ? '#334155' : '#fecdd3',
                                      }}
                                    >
                                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                        <Text style={{ fontSize: 12.5, fontWeight: '900', flex: 1 }}>
                                          {sug.segments.map((seg, sIdx) => (
                                            <Text
                                              key={sIdx}
                                              style={
                                                seg.highlight
                                                  ? { color: '#ef4444', backgroundColor: isDark ? 'rgba(239,68,68,0.25)' : '#fee2e2', fontWeight: '900' }
                                                  : { color: isDark ? '#34d399' : '#047857' }
                                              }
                                            >
                                              {seg.text}
                                            </Text>
                                          ))}
                                        </Text>
                                        <Text style={{ fontSize: 9, fontWeight: '800', color: '#94a3b8' }}>
                                          {sug.source === 'history' ? 'Lịch sử' : 'Quy tắc'}
                                        </Text>
                                      </View>
                                      <Text style={{ fontSize: 9.5, color: isDark ? '#94a3b8' : '#475569', marginTop: 1 }}>
                                        {sug.summary}
                                      </Text>
                                    </TouchableOpacity>
                                  ))}
                                </View>
                              )}
                            </View>
                          );
                        })}
                      </View>
                    </View>

                    {/* 3. THẺ XEM TRƯỚC GIẢI MÃ TRỰC TIẾP */}
                    <View
                      style={{
                        padding: 12,
                        borderRadius: 14,
                        backgroundColor: isDark ? '#1e1b4b' : '#f0fdf4',
                        borderWidth: 1,
                        borderColor: isDark ? '#4338ca' : '#86efac',
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                        <Text style={{ color: isDark ? '#a5b4fc' : '#15803d', fontSize: 10, fontWeight: '900' }}>
                          🔍 GIẢI MÃ TỨC THÌ (OFFLINE):
                        </Text>
                        {dec.is_special_12 && (
                          <View style={{ backgroundColor: '#065f46', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 5, borderWidth: 1, borderColor: '#34d399' }}>
                            <Text style={{ color: '#6ee7b7', fontSize: 9, fontWeight: '900' }}>⭐ NGOẠI LỆ 12 SỐ</Text>
                          </View>
                        )}
                      </View>
                      <Text style={{ color: isDark ? '#f8fafc' : '#0f172a', fontSize: 13.5, fontWeight: '800', lineHeight: 19 }}>
                        {dec.product_name_full || 'Đang chờ đọc mã sản phẩm (Dòng 1)...'}
                      </Text>
                      <Text style={{ color: isDark ? '#cbd5e1' : '#475569', fontSize: 11, marginTop: 4, lineHeight: 16 }}>
                        {dec.traceability_full || 'Đang chờ đủ 16 số Dòng 2 để giải mã ngày ĐG, nhập NL & vùng miền...'}
                      </Text>
                    </View>

                    {/* 4. KHỐI SỐ LƯỢNG THÙNG & NÚT LƯU / CHỐT SIÊU TỐC */}
                    <View
                      style={{
                        padding: 12,
                        borderRadius: 16,
                        backgroundColor: isDark ? '#0f172a' : '#ffffff',
                        borderWidth: 1,
                        borderColor: isDark ? '#1e293b' : '#e2e8f0',
                        gap: 10,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <Text style={{ fontSize: 11.5, fontWeight: '800', color: isDark ? '#cbd5e1' : '#334155' }}>
                            Số thùng tạo (cố định {manualWeight || '20'} Kg/thùng):
                          </Text>
                          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                            {(() => {
                              const rem = Math.max(1, activePallet.target_qty - boxes.length);
                              const chips = Array.from(new Set([String(rem), '1', '5', '10', '15', '20']));
                              return chips.map(c => {
                                const isSel = manualCount === c;
                                const label = c === String(rem) && rem > 1 ? `Đủ (${rem})` : c === '1' ? '1 thùng' : `+${c}`;
                                return (
                                  <TouchableOpacity
                                    key={c}
                                    onPress={() => setManualCount(c)}
                                    style={{
                                      paddingHorizontal: 9,
                                      paddingVertical: 5,
                                      borderRadius: 8,
                                      backgroundColor: isSel
                                        ? (isDark ? 'rgba(245, 158, 11, 0.22)' : '#fef3c7')
                                        : (isDark ? '#1e293b' : '#f1f5f9'),
                                      borderWidth: 1,
                                      borderColor: isSel ? '#f59e0b' : (isDark ? '#334155' : '#cbd5e1'),
                                    }}
                                  >
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        fontWeight: '800',
                                        color: isSel ? (isDark ? '#fbbf24' : '#b45309') : (isDark ? '#cbd5e1' : '#475569'),
                                      }}
                                    >
                                      {label}
                                    </Text>
                                  </TouchableOpacity>
                                );
                              });
                            })()}
                          </View>
                        </View>

                        <TextInput
                          value={manualCount}
                          onChangeText={setManualCount}
                          keyboardType="number-pad"
                          style={{
                            width: 62,
                            height: 44,
                            borderRadius: 10,
                            borderWidth: 1.5,
                            borderColor: '#f59e0b',
                            backgroundColor: isDark ? '#1e293b' : '#fffbeb',
                            color: isDark ? '#fbbf24' : '#b45309',
                            fontSize: 18,
                            fontWeight: '900',
                            textAlign: 'center',
                          }}
                        />
                      </View>

                      {pureProofPhotoUris.length > 0 && (
                        <View
                          style={{
                            padding: 7,
                            borderRadius: 10,
                            backgroundColor: isDark ? 'rgba(16, 185, 129, 0.12)' : '#ecfdf5',
                            borderWidth: 1,
                            borderColor: isDark ? 'rgba(16, 185, 129, 0.4)' : '#6ee7b7',
                            gap: 6,
                          }}
                        >
                          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                            <Text style={{ fontSize: 11, fontWeight: '800', color: isDark ? '#34d399' : '#047857' }}>
                              📷 Đã chụp {pureProofPhotoUris.length} ảnh đối soát (đồng bộ tất cả vào LOT)
                            </Text>
                            <TouchableOpacity onPress={() => setPureProofPhotoUris([])}>
                              <Text style={{ fontSize: 10, fontWeight: '800', color: '#ef4444' }}>Xóa hết</Text>
                            </TouchableOpacity>
                          </View>
                          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                            {pureProofPhotoUris.map((uri, pIdx) => (
                              <View key={`${uri}-${pIdx}`} style={{ position: 'relative' }}>
                                <Image
                                  source={{ uri }}
                                  style={{ width: 46, height: 46, borderRadius: 8, backgroundColor: '#0f172a' }}
                                />
                                <TouchableOpacity
                                  onPress={() => setPureProofPhotoUris(prev => prev.filter((_, i) => i !== pIdx))}
                                  style={{
                                    position: 'absolute',
                                    top: -4,
                                    right: -4,
                                    width: 18,
                                    height: 18,
                                    borderRadius: 9,
                                    backgroundColor: '#dc2626',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                  }}
                                >
                                  <Ionicons name="close" size={12} color="#ffffff" />
                                </TouchableOpacity>
                              </View>
                            ))}
                            <TouchableOpacity
                              onPress={handleOpenPureBurstCamera}
                              style={{
                                width: 46,
                                height: 46,
                                borderRadius: 8,
                                borderWidth: 1.5,
                                borderStyle: 'dashed',
                                borderColor: '#10b981',
                                alignItems: 'center',
                                justifyContent: 'center',
                                backgroundColor: isDark ? '#0f172a' : '#ffffff',
                              }}
                            >
                              <Ionicons name="add" size={20} color="#10b981" />
                            </TouchableOpacity>
                          </ScrollView>
                        </View>
                      )}

                      <View style={{ flexDirection: 'row', gap: 8 }}>
                        <TouchableOpacity
                          onPress={handleOpenPureBurstCamera}
                          activeOpacity={0.85}
                          style={{
                            width: 50,
                            height: 50,
                            borderRadius: 14,
                            backgroundColor: pureProofPhotoUris.length > 0
                              ? (isDark ? 'rgba(16, 185, 129, 0.22)' : '#d1fae5')
                              : (isDark ? '#1e293b' : '#f1f5f9'),
                            borderWidth: 1.5,
                            borderColor: pureProofPhotoUris.length > 0 ? '#10b981' : (isDark ? '#475569' : '#cbd5e1'),
                            alignItems: 'center',
                            justifyContent: 'center',
                            position: 'relative',
                          }}
                        >
                          <Ionicons
                            name={pureProofPhotoUris.length > 0 ? 'camera' : 'camera-outline'}
                            size={22}
                            color={pureProofPhotoUris.length > 0 ? '#10b981' : (isDark ? '#cbd5e1' : '#334155')}
                          />
                          {pureProofPhotoUris.length > 0 && (
                            <View
                              style={{
                                position: 'absolute',
                                top: -5,
                                right: -5,
                                minWidth: 19,
                                height: 19,
                                paddingHorizontal: 4,
                                borderRadius: 10,
                                backgroundColor: '#10b981',
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              <Text style={{ color: '#0f172a', fontSize: 10, fontWeight: '900' }}>
                                {pureProofPhotoUris.length}
                              </Text>
                            </View>
                          )}
                        </TouchableOpacity>

                        {/* FULL-SCREEN MODAL CHỤP NHANH LIÊN TIẾP (GIỐNG CHẾ ĐỘ CHỤP NHANH BÊN SỐ LIỆU) */}
                        <Modal
                          visible={isPureBurstCameraVisible}
                          animationType="fade"
                          statusBarTranslucent
                          onRequestClose={() => setIsPureBurstCameraVisible(false)}
                        >
                          <View style={{ flex: 1, backgroundColor: '#000000' }}>
                            <CameraView
                              ref={burstCameraRef}
                              style={StyleSheet.absoluteFill}
                              facing="back"
                              flash={burstFlash}
                            />
                            {burstBlink && (
                              <View
                                style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(255,255,255,0.65)' }]}
                                pointerEvents="none"
                              />
                            )}

                            {/* Top bar */}
                            <View
                              style={{
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                right: 0,
                                paddingTop: Platform.OS === 'android' ? 40 : 54,
                                paddingHorizontal: 14,
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                              }}
                            >
                              <TouchableOpacity
                                onPress={() => setIsPureBurstCameraVisible(false)}
                                style={{
                                  width: 40,
                                  height: 40,
                                  borderRadius: 20,
                                  backgroundColor: 'rgba(15,23,42,0.75)',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <Ionicons name="close" size={22} color="#ffffff" />
                              </TouchableOpacity>

                              <View
                                style={{
                                  paddingHorizontal: 12,
                                  paddingVertical: 6,
                                  borderRadius: 999,
                                  backgroundColor: 'rgba(15,23,42,0.82)',
                                  borderWidth: 1,
                                  borderColor: 'rgba(16,185,129,0.55)',
                                }}
                              >
                                <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '900' }}>
                                  CHỤP NHANH {activePallet?.code || ''}{pureProofPhotoUris.length > 0 ? ` • ${pureProofPhotoUris.length} ảnh` : ''}
                                </Text>
                              </View>

                              <TouchableOpacity
                                onPress={() => setBurstFlash(f => (f === 'off' ? 'on' : 'off'))}
                                style={{
                                  width: 40,
                                  height: 40,
                                  borderRadius: 20,
                                  backgroundColor: burstFlash === 'on' ? '#fbbf24' : 'rgba(15,23,42,0.75)',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <Ionicons
                                  name={burstFlash === 'on' ? 'flash' : 'flash-off'}
                                  size={20}
                                  color={burstFlash === 'on' ? '#0f172a' : '#ffffff'}
                                />
                              </TouchableOpacity>
                            </View>

                            {/* Bottom controls: Dải ảnh + Nút chụp tròn lớn + Nút Xong */}
                            <View
                              style={{
                                position: 'absolute',
                                bottom: 0,
                                left: 0,
                                right: 0,
                                paddingBottom: Platform.OS === 'android' ? 76 : 48,
                                paddingTop: 12,
                                paddingHorizontal: 16,
                                backgroundColor: 'rgba(2,6,23,0.78)',
                                gap: 12,
                              }}
                            >
                              {pureProofPhotoUris.length > 0 && (
                                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                                  {pureProofPhotoUris.map((uri, idx) => (
                                    <View key={`${uri}-${idx}`} style={{ position: 'relative' }}>
                                      <Image
                                        source={{ uri }}
                                        style={{ width: 50, height: 50, borderRadius: 8, borderWidth: 1.5, borderColor: '#10b981' }}
                                      />
                                      <TouchableOpacity
                                        onPress={() => setPureProofPhotoUris(prev => prev.filter((_, i) => i !== idx))}
                                        style={{
                                          position: 'absolute',
                                          top: -4,
                                          right: -4,
                                          width: 18,
                                          height: 18,
                                          borderRadius: 9,
                                          backgroundColor: '#dc2626',
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                        }}
                                      >
                                        <Ionicons name="close" size={11} color="#ffffff" />
                                      </TouchableOpacity>
                                    </View>
                                  ))}
                                </ScrollView>
                              )}

                              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                                <View style={{ width: 84 }}>
                                  <Text style={{ color: '#cbd5e1', fontSize: 11, fontWeight: '700' }}>
                                    Bấm liên tiếp
                                  </Text>
                                  <Text style={{ color: '#94a3b8', fontSize: 10 }}>
                                    Chụp nhiều góc
                                  </Text>
                                </View>

                                <TouchableOpacity
                                  onPress={handleBurstShutter}
                                  disabled={burstCapturing}
                                  activeOpacity={0.8}
                                  style={{
                                    width: 72,
                                    height: 72,
                                    borderRadius: 36,
                                    borderWidth: 4,
                                    borderColor: '#ffffff',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                  }}
                                >
                                  <View
                                    style={{
                                      width: 58,
                                      height: 58,
                                      borderRadius: 29,
                                      backgroundColor: burstCapturing ? '#94a3b8' : '#ffffff',
                                    }}
                                  />
                                </TouchableOpacity>

                                <TouchableOpacity
                                  onPress={() => setIsPureBurstCameraVisible(false)}
                                  style={{
                                    minWidth: 84,
                                    height: 44,
                                    paddingHorizontal: 14,
                                    borderRadius: 12,
                                    backgroundColor: '#059669',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                  }}
                                >
                                  <Text style={{ color: '#ffffff', fontSize: 13, fontWeight: '900' }}>
                                    Xong ({pureProofPhotoUris.length})
                                  </Text>
                                </TouchableOpacity>
                              </View>
                            </View>
                          </View>
                        </Modal>

                        {boxes.length > 0 && (
                          <TouchableOpacity
                            onPress={handleCompletePallet}
                            style={{
                              paddingHorizontal: 14,
                              height: 50,
                              borderRadius: 14,
                              backgroundColor: '#d97706',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexDirection: 'row',
                              gap: 5,
                            }}
                          >
                            <Ionicons name="lock-closed" size={16} color="#ffffff" />
                            <Text style={{ color: '#ffffff', fontSize: 12.5, fontWeight: '900' }}>
                              Chốt lẻ ({boxes.length})
                            </Text>
                          </TouchableOpacity>
                        )}

                        <TouchableOpacity
                          onPress={handlePureVoiceSaveAndAdvance}
                          disabled={!cleanL1 && !cleanL2}
                          activeOpacity={0.85}
                          style={{
                            flex: 1,
                            height: 50,
                            borderRadius: 14,
                            backgroundColor: !cleanL1 && !cleanL2 ? '#64748b' : '#059669',
                            opacity: !cleanL1 && !cleanL2 ? 0.5 : 1,
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 8,
                            paddingHorizontal: 12,
                          }}
                        >
                          <Ionicons name="checkmark-done-circle" size={20} color="#ffffff" />
                          <Text style={{ color: '#ffffff', fontSize: 13.5, fontWeight: '900' }} numberOfLines={1}>
                            {willCompletePallet && nextSttPreview && nextSttPreview !== activePallet.code
                              ? `Lưu ${countNum} thùng & Sang ${nextSttPreview}`
                              : willCompletePallet
                                ? `Lưu ${countNum} thùng & Chốt ${activePallet.code}`
                                : `Lưu +${countNum} thùng vào ${activePallet.code}`}
                          </Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  </>
                );
              })()}

              {/* 5. DANH SÁCH THÙNG ĐÃ LƯU TRONG PALLET HIỆN TẠI (NẾU GHÉP NHIỀU ĐỢT) */}
              {boxes.length > 0 && (
                <View style={{ gap: 6, marginTop: 4 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 11, fontWeight: '800', color: isDark ? '#94a3b8' : '#64748b' }}>
                      ĐÃ LƯU TRONG PALLET {activePallet.code} ({boxes.length} THÙNG):
                    </Text>
                    <TouchableOpacity onPress={onNavigateToPallets}>
                      <Text style={styles.seeAllText}>Xem tất cả Pallet →</Text>
                    </TouchableOpacity>
                  </View>
                  {boxes.slice(-8).reverse().map(b => (
                    <View key={b.id} style={styles.stampBoxCard}>
                      <View style={styles.stampBoxHeader}>
                        <View style={styles.stampBoxIndexBadge}>
                          <Text style={styles.stampBoxIndexText}>#{b.box_index}</Text>
                        </View>
                        <Text style={styles.stampBoxCodeText} numberOfLines={1}>
                          {b.stamp_line1 || b.lot_code || '---'}
                        </Text>
                        <View style={styles.stampBoxWeightBadge}>
                          <Text style={styles.stampBoxWeightText}>{b.weight} {b.unit || 'Kg'}</Text>
                        </View>
                        <TouchableOpacity onPress={() => handleDeleteBox(b)} style={{ padding: 4 }}>
                          <Ionicons name="trash-outline" size={17} color="#ef4444" />
                        </TouchableOpacity>
                      </View>
                      {b.product_name ? (
                        <Text style={styles.stampBoxTitle} numberOfLines={1}>{b.product_name}</Text>
                      ) : null}
                      {b.stamp_line2 ? (
                        <Text style={styles.stampBoxSub} numberOfLines={1}>Dòng 2: {b.stamp_line2}</Text>
                      ) : null}
                    </View>
                  ))}
                </View>
              )}
            </ScrollView>
          )}
        </View>
      ) : (
      <>
      {/* ── HARDWARE VOLUME KEY HINT & TORCH ─────────────── */}
      <View style={styles.volumeBar}>
        <View style={styles.volumeKeyHintBadge}>
          <Ionicons name="volume-low" size={15} color={isDark ? "#38bdf8" : "#047857"} />
          <Text style={styles.volumeKeyHintText}>Bấm [Giảm âm lượng] để chụp</Text>
        </View>

        <TouchableOpacity
          style={[styles.torchBtn, !isCameraRunning && { opacity: 0.45 }]}
          onPress={() => {
            if (!isCameraRunning) return;
            setTorch(t => !t);
          }}
          disabled={!isCameraRunning}
        >
          <Ionicons
            name={torch && isCameraRunning ? 'flash' : 'flash-outline'}
            size={18}
            color={torch && isCameraRunning ? '#facc15' : (isDark ? '#94a3b8' : '#059669')}
          />
        </TouchableOpacity>
      </View>

      {/* ── CAMERA BOX (GỌN GIỐNG QUÉT TEM) ──────────────── */}
      <View
        style={styles.compactCameraBox}
        onLayout={e => {
          const { width, height } = e.nativeEvent.layout;
          if (width > 0 && height > 0) {
            cameraBoxSizeRef.current = { width, height };
          }
        }}
      >
        {!activePallet ? (
          <View style={styles.noPalletOverlay}>
            <Ionicons name="cube-outline" size={36} color={isDark ? "#38bdf8" : "#059669"} />
            <Text style={styles.noPalletOverlayTitle}>Chưa chọn Pallet</Text>
            <Text style={styles.noPalletOverlaySub}>
              Để tránh quét nhầm hàng, vui lòng chọn hoặc nhập số Pallet trước.
            </Text>
            <TouchableOpacity
              style={styles.selectPalletOverlayBtn}
              onPress={() => openNewPalletModal()}
            >
              <Ionicons name="add-circle-outline" size={18} color="#fff" />
              <Text style={styles.selectPalletOverlayBtnText}>Chọn / Nhập Pallet Ngay</Text>
            </TouchableOpacity>
          </View>
        ) : isCameraRunning ? (
          <>
            <CameraView
              ref={cameraRef}
              style={StyleSheet.absoluteFill}
              facing="back"
              enableTorch={torch}
            />

            {/* Khung ngắm 2 dòng dấu mực gọn */}
            <View style={styles.compactReticleContainer}>
              <View style={[styles.compactStampFrame, isScanning && styles.stampTargetFrameScanning]}>
                <View style={[styles.corner, styles.tl]} />
                <View style={[styles.corner, styles.tr]} />
                <View style={[styles.corner, styles.bl]} />
                <View style={[styles.corner, styles.br]} />

                <View style={styles.lineGuideRow}>
                  <Text style={styles.lineGuideTag}>Dòng 1</Text>
                  <View style={styles.lineGuideDash} />
                  <Text style={styles.lineGuideExample}>10102010204001</Text>
                </View>

                <View style={[styles.lineGuideRow, { marginTop: 10 }]}>
                  <Text style={styles.lineGuideTag}>Dòng 2</Text>
                  <View style={styles.lineGuideDash} />
                  <Text style={styles.lineGuideExample}>1110926001471609</Text>
                </View>
              </View>

              <Text style={styles.compactHintText}>
                Đặt 2 dòng dấu mực vào khung · Bấm nút hoặc Giảm âm lượng
              </Text>
            </View>

            {/* Nút tắt camera nhanh để tiết kiệm pin */}
            <TouchableOpacity
              style={styles.cameraTogglePill}
              onPress={toggleCamera}
              activeOpacity={0.8}
            >
              <Ionicons name="videocam-off-outline" size={14} color="#fca5a5" />
              <Text style={styles.cameraTogglePillText}>Tắt Camera</Text>
            </TouchableOpacity>
          </>
        ) : (
          <View style={styles.cameraPausedContainer}>
            <View style={styles.cameraPausedIconCircle}>
              <Ionicons name="videocam-off-outline" size={34} color={isDark ? "#94a3b8" : "#059669"} />
            </View>
            <Text style={styles.cameraPausedTitle}>Camera đang tắt</Text>
            <Text style={styles.cameraPausedSub}>
              Tạm tắt để tiết kiệm pin. Bạn vẫn có thể Nhập Số bên dưới.
            </Text>
            <TouchableOpacity
              style={styles.cameraEnableBtn}
              onPress={toggleCamera}
              activeOpacity={0.85}
            >
              <Ionicons name="videocam" size={16} color={isDark ? "#0f172a" : "#ffffff"} />
              <Text style={styles.cameraEnableBtnText}>Bật Camera</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Success Banner */}
        {successBanner && (
          <Animated.View style={[styles.bannerContainer, { opacity: bannerAnim }]}>
            <Text style={styles.bannerText}>{successBanner}</Text>
          </Animated.View>
        )}

        {/* Scanning Spinner */}
        {isScanning && (
          <View style={styles.scanningOverlay}>
            <ActivityIndicator size="large" color={isDark ? "#fbbf24" : "#059669"} />
            <Text style={styles.scanningText}>Đang đọc dãy số con dấu...</Text>
          </View>
        )}
      </View>

      {/* ── CÔNG TẮC QUÉT NHANH KHO ĐÔNG ──────────────────── */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: 10,
          paddingVertical: 6,
          backgroundColor: quickStampMode
            ? (isDark ? 'rgba(245, 158, 11, 0.16)' : '#fffbeb')
            : (isDark ? '#0f172a' : '#f8fafc'),
          borderBottomWidth: 1,
          borderBottomColor: quickStampMode ? '#f59e0b' : (isDark ? '#1e293b' : '#e2e8f0'),
        }}
      >
        <TouchableOpacity
          onPress={handleToggleQuickStampMode}
          activeOpacity={0.8}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}
        >
          <Ionicons
            name={quickStampMode ? 'flash' : 'flash-outline'}
            size={16}
            color={quickStampMode ? '#f59e0b' : (isDark ? '#94a3b8' : '#64748b')}
          />
          <Text
            style={{
              fontSize: 12,
              fontWeight: '800',
              color: quickStampMode
                ? (isDark ? '#fbbf24' : '#b45309')
                : (isDark ? '#cbd5e1' : '#334155'),
            }}
            numberOfLines={1}
          >
            {quickStampMode
              ? 'Quét Nhanh: BẬT (chụp 1-3 ảnh → Xong nhảy +1)'
              : 'Quét Nhanh Kho Đông (Tắt · đang dùng quy trình chuẩn)'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={handleToggleQuickStampMode}
          activeOpacity={0.8}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 999,
            backgroundColor: quickStampMode ? '#f59e0b' : (isDark ? '#334155' : '#cbd5e1'),
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: '900',
              color: quickStampMode ? '#0f172a' : (isDark ? '#e2e8f0' : '#334155'),
            }}
          >
            {quickStampMode ? 'BẬT' : 'TẮT'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* ── KHAY QUÉT NHANH ĐA ẢNH (CHỈ HIỆN KHI BẬT QUÉT NHANH) ── */}
      {quickStampMode && activePallet && (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 8,
            backgroundColor: isDark ? 'rgba(245, 158, 11, 0.1)' : '#fffbeb',
            borderBottomWidth: 1,
            borderBottomColor: isDark ? 'rgba(245, 158, 11, 0.35)' : '#fde68a',
            gap: 8,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Text style={{ fontSize: 11, fontWeight: '800', color: isDark ? '#fbbf24' : '#92400e' }}>
              ⚡ Ảnh gom {activePallet.code} ({quickShots.length}/3)
            </Text>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 6,
                backgroundColor: isDark ? 'rgba(245, 158, 11, 0.2)' : '#fef3c7',
                borderWidth: 1,
                borderColor: '#f59e0b',
              }}
            >
              <Text style={{ fontSize: 10, fontWeight: '900', color: isDark ? '#fbbf24' : '#92400e' }}>
                Mặc định x{activePallet.target_qty || defaultTargetQty || 30} thùng
              </Text>
            </View>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            {[0, 1, 2].map(idx => {
              const shot = quickShots[idx];
              if (shot) {
                return (
                  <View
                    key={shot.id}
                    style={{
                      width: 54,
                      height: 40,
                      borderRadius: 8,
                      overflow: 'hidden',
                      borderWidth: 1.5,
                      borderColor: '#f59e0b',
                      backgroundColor: '#000',
                    }}
                  >
                    <Image
                      source={{ uri: shot.cropUri || shot.photoUri }}
                      style={{ width: '100%', height: '100%' }}
                      resizeMode="cover"
                    />
                    <TouchableOpacity
                      onPress={() => setQuickShots(prev => prev.filter(s => s.id !== shot.id))}
                      style={{
                        position: 'absolute',
                        top: 2,
                        right: 2,
                        width: 16,
                        height: 16,
                        borderRadius: 8,
                        backgroundColor: '#dc2626',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Ionicons name="close" size={11} color="#ffffff" />
                    </TouchableOpacity>
                  </View>
                );
              }
              return (
                <TouchableOpacity
                  key={idx}
                  onPress={handleQuickStampCapture}
                  disabled={isQuickCapturing}
                  style={{
                    width: 54,
                    height: 40,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderStyle: 'dashed',
                    borderColor: isDark ? 'rgba(245, 158, 11, 0.5)' : '#d97706',
                    backgroundColor: isDark ? '#0f172a' : '#ffffff',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Ionicons name="camera-outline" size={14} color={isDark ? '#fbbf24' : '#b45309'} />
                  <Text style={{ fontSize: 9, fontWeight: '700', color: isDark ? '#fbbf24' : '#b45309' }}>+{idx + 1}</Text>
                </TouchableOpacity>
              );
            })}

            <TouchableOpacity
              onPress={handleQuickFinishPallet}
              disabled={quickShots.length === 0 || isQuickSubmitting}
              activeOpacity={0.85}
              style={{
                flex: 1,
                height: 40,
                borderRadius: 10,
                backgroundColor: quickShots.length === 0 ? '#64748b' : '#059669',
                opacity: quickShots.length === 0 || isQuickSubmitting ? 0.55 : 1,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                paddingHorizontal: 8,
              }}
            >
              {isQuickSubmitting ? (
                <ActivityIndicator color="#ffffff" size="small" />
              ) : (
                <Ionicons name="checkmark-done-circle" size={16} color="#ffffff" />
              )}
              <Text style={{ color: '#ffffff', fontSize: 12, fontWeight: '900' }} numberOfLines={1}>
                {(() => {
                  const nextStt = getNextSTT(activePallet.code);
                  return nextStt && nextStt !== activePallet.code
                    ? `Xong ${activePallet.code} → ${nextStt}`
                    : `Xong ${activePallet.code}`;
                })()}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* ── ACTION BUTTONS ────────────────────────────────── */}
      <View style={styles.actionRow}>
        <TouchableOpacity
          style={[styles.captureActionBtn, (!activePallet || isScanning || isQuickCapturing) && { opacity: 0.6 }]}
          disabled={isScanning || isCapturingForWeb || isQuickCapturing}
          onPress={handleCaptureAndRecognize}
        >
          {isScanning || isQuickCapturing ? (
            <>
              <ActivityIndicator color="#ffffff" size="small" />
              <Text numberOfLines={1} style={styles.captureActionText}>
                {isQuickCapturing ? 'Đang chụp...' : 'Đang đọc...'}
              </Text>
            </>
          ) : (
            <>
              <Ionicons name="camera" size={15} color="#ffffff" />
              <Text numberOfLines={1} style={styles.captureActionText}>
                {quickStampMode ? `Chụp (${quickShots.length}/3)` : 'Chụp'}
              </Text>
            </>
          )}
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.uploadActionBtn, (!activePallet || isScanning) && { opacity: 0.6 }]}
          disabled={isScanning || isCapturingForWeb}
          onPress={handlePickStampImage}
        >
          <Ionicons name="image-outline" size={14} color={isDark ? "#c084fc" : "#ffffff"} />
          <Text numberOfLines={1} style={styles.uploadActionText}>Tải ảnh</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.aiSendActionBtn, (!activePallet || isCapturingForWeb) && { opacity: 0.6 }]}
          disabled={isScanning || isCapturingForWeb}
          onPress={handleOpenSendToWeb}
        >
          {isCapturingForWeb ? (
            <ActivityIndicator color="#ffffff" size="small" />
          ) : (
            <>
              <Ionicons name="cloud-upload-outline" size={14} color={isDark ? "#fbbf24" : "#ffffff"} />
              <Text numberOfLines={1} style={styles.aiSendActionText}>Gửi AI</Text>
            </>
          )}
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.manualActionBtn, !activePallet && { opacity: 0.6 }]}
          onPress={() => {
            if (!activePallet) {
              openNewPalletModal();
              return;
            }
            const fillCount = activePallet
              ? Math.max(1, activePallet.target_qty - boxes.length)
              : defaultTargetQty;
            setManualCount(String(fillCount));
            setIsManualModal(true);
          }}
        >
          <Ionicons name="keypad-outline" size={14} color={isDark ? "#38bdf8" : "#ffffff"} />
          <Text numberOfLines={1} style={styles.manualActionText}>Nhập số</Text>
        </TouchableOpacity>

        {activePallet && boxes.length > 0 && (
          <TouchableOpacity
            style={styles.completeActionBtn}
            onPress={handleCompletePallet}
          >
            <Ionicons name="cube-outline" size={14} color="#ffffff" />
            <Text numberOfLines={1} style={styles.completeActionText}>Chốt</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* ── DANH SÁCH THÙNG HÀNG ──────────────────────────── */}
      <View style={styles.listHeaderRow}>
        <Text style={styles.listHeaderTitle}>
          {activePallet ? `Danh sách thùng đã quét (${boxes.length})` : 'Thùng hàng'}
        </Text>
        <TouchableOpacity onPress={onNavigateToPallets}>
          <Text style={styles.seeAllText}>Xem tất cả Pallet →</Text>
        </TouchableOpacity>
      </View>

      <ScrollView style={styles.boxList}>
        {!activePallet ? (
          <View style={styles.emptyBox}>
            <Ionicons name="cube-outline" size={32} color={isDark ? "#64748b" : "#059669"} />
            <Text style={styles.emptyText}>Chưa có Pallet nào đang chọn</Text>
            <TouchableOpacity onPress={() => openNewPalletModal()} style={{ marginTop: 8 }}>
              <Text style={{ color: isDark ? '#10b981' : '#059669', fontWeight: '800' }}>+ Bấm để chọn hoặc nhập Pallet mới</Text>
            </TouchableOpacity>
          </View>
        ) : boxes.length === 0 ? (
          <View style={styles.emptyBox}>
            <Ionicons name="finger-print-outline" size={32} color={isDark ? "#64748b" : "#059669"} />
            <Text style={styles.emptyText}>Chưa có thùng nào trong Pallet {activePallet.code}</Text>
            <Text style={styles.emptySubText}>
              Bấm nút [Chụp Dấu Mực] hoặc bấm phím [Giảm âm lượng] để quét
            </Text>
          </View>
        ) : (
          <>
            {boxes.length < activePallet.target_qty && (
              <TouchableOpacity
                style={[styles.quickStampCloneBanner, { marginHorizontal: 0, marginTop: 0, marginBottom: 8 }]}
                onPress={() => handleOpenCloneModal(boxes[boxes.length - 1])}
                activeOpacity={0.8}
              >
                <Ionicons name="copy" size={15} color={isDark ? "#fbbf24" : "#047857"} />
                <Text style={styles.quickStampCloneText}>
                  ⚡ Nhân bản thùng #{boxes[boxes.length - 1].box_index} cho {activePallet.target_qty - boxes.length} thùng còn lại
                </Text>
                <Ionicons name="chevron-forward" size={15} color={isDark ? "#fbbf24" : "#047857"} />
              </TouchableOpacity>
            )}
            {boxes.map((b) => (
              <View key={b.id} style={styles.stampBoxCard}>
                <View style={styles.stampBoxHeader}>
                  <View style={styles.stampBoxIndexBadge}>
                    <Text style={styles.stampBoxIndexText}>#{b.box_index}</Text>
                  </View>
                  <Text style={styles.stampBoxCodeText} numberOfLines={1}>
                    {b.stamp_line1 || b.lot_code || '---'}
                  </Text>
                  <View style={styles.stampBoxWeightBadge}>
                    <Text style={styles.stampBoxWeightText}>{b.weight} {b.unit || 'Kg'}</Text>
                  </View>
                  <TouchableOpacity
                    onPress={() => handleOpenCloneModal(b)}
                    style={{ padding: 4 }}
                  >
                    <Ionicons name="copy-outline" size={16} color={isDark ? "#38bdf8" : "#059669"} />
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => handleDeleteBox(b)}
                    style={{ padding: 4 }}
                  >
                    <Ionicons name="trash-outline" size={17} color="#ef4444" />
                  </TouchableOpacity>
                </View>
                {b.product_name ? (
                  <Text style={styles.stampBoxTitle} numberOfLines={1}>{b.product_name}</Text>
                ) : null}
                {b.stamp_line2 ? (
                  <Text style={styles.stampBoxSub} numberOfLines={1}>Dòng 2: {b.stamp_line2}</Text>
                ) : null}
              </View>
            ))}
          </>
        )}
      </ScrollView>
      </>
      )}

      {/* ── MODAL XÁC NHẬN KẾT QUẢ ĐỌC CON DẤU ────────────── */}
      {pendingStamp && (
        <Modal
          visible={true}
          transparent
          animationType="slide"
          onRequestClose={() => setPendingStamp(null)}
        >
          <View style={styles.modalBackdrop}>
            <View style={styles.confirmStampCard}>
              <View style={styles.confirmHeader}>
                <View style={styles.confirmTitleRow}>
                  <Ionicons name="checkmark-circle" size={22} color="#10b981" />
                  <Text style={styles.confirmTitle}>ĐÃ ĐỌC ĐƯỢC CON DẤU</Text>
                </View>
                <TouchableOpacity onPress={() => setPendingStamp(null)}>
                  <Ionicons name="close" size={22} color="#94a3b8" />
                </TouchableOpacity>
              </View>

              <View style={styles.stampResultBox}>
                <View style={styles.stampResultLine}>
                  <Text style={styles.stampLineLabel}>DÒNG 1 (MÃ SẢN PHẨM):</Text>
                  <TextInput
                    style={styles.stampLineInput}
                    value={pendingStamp.stamp_line1}
                    onChangeText={t => setPendingStamp({ ...pendingStamp, stamp_line1: t })}
                    placeholder="Chưa phát hiện dòng 1"
                    placeholderTextColor="#64748b"
                    keyboardType="number-pad"
                  />
                  <Text style={styles.stampCharCount}>{pendingStamp.stamp_line1.length} ký tự</Text>
                </View>

                <View style={[styles.stampResultLine, { marginTop: 12 }]}>
                  <Text style={styles.stampLineLabel}>DÒNG 2 (DÃY SỐ PHỤ):</Text>
                  <TextInput
                    style={styles.stampLineInput}
                    value={pendingStamp.stamp_line2}
                    onChangeText={t => setPendingStamp({ ...pendingStamp, stamp_line2: t })}
                    placeholder="Chưa phát hiện dòng 2"
                    placeholderTextColor="#64748b"
                    keyboardType="number-pad"
                  />
                  <Text style={styles.stampCharCount}>{pendingStamp.stamp_line2.length} ký tự</Text>
                </View>
              </View>

              {/* Giải mã tiếng Việt tức thì từ bộ từ điển offline */}
              {(() => {
                const dec = decodeStamp(pendingStamp.stamp_line1, pendingStamp.stamp_line2, dictMap, activeFormat);
                return (
                  <View style={{ backgroundColor: isDark ? '#1e1b4b' : '#f0fdf4', padding: 12, borderRadius: 14, borderWidth: 1, borderColor: isDark ? '#4338ca' : '#86efac', marginBottom: 12 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                      <Text style={{ color: isDark ? '#a5b4fc' : '#15803d', fontSize: 10, fontWeight: '800', letterSpacing: 0.5 }}>
                        🔍 GIẢI MÃ TỨC THÌ (OFFLINE):
                      </Text>
                      {dec.is_special_12 && (
                        <View style={{ backgroundColor: '#065f46', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, borderWidth: 1, borderColor: '#34d399' }}>
                          <Text style={{ color: '#6ee7b7', fontSize: 9, fontWeight: '800' }}>⭐ NGOẠI LỆ 12 SỐ</Text>
                        </View>
                      )}
                    </View>
                    {dec.product_name_full ? (
                      <Text style={{ color: isDark ? '#f8fafc' : '#0f172a', fontSize: 13, fontWeight: '700', marginBottom: 3 }}>
                        {dec.product_name_full} {dec.package_spec_name && !dec.is_special_12 ? `• ${dec.package_spec_name}` : ''}
                      </Text>
                    ) : (
                      <Text style={{ color: isDark ? '#94a3b8' : '#64748b', fontSize: 11, fontStyle: 'italic' }}>
                        Dòng 1 chưa đủ 12 ký tự để nhận diện sản phẩm
                      </Text>
                    )}
                    {dec.traceability_full && (
                      <Text style={{ color: isDark ? '#cbd5e1' : '#475569', fontSize: 11, lineHeight: 16 }}>
                        {dec.traceability_full}
                      </Text>
                    )}
                  </View>
                );
              })()}

              {/* Khối lượng thùng */}
              <View style={[styles.countInputRow, { marginBottom: 10 }]}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={styles.weightLabel}>Khối lượng thùng (Kg):</Text>
                  <TextInput
                    style={styles.weightInput}
                    value={pendingWeight}
                    onChangeText={setPendingWeight}
                    keyboardType="decimal-pad"
                  />
                </View>
                <View style={[styles.quickChipsRow, { marginTop: 8 }]}>
                  {['10', '15', '18', '20', '25'].map((w) => (
                    <TouchableOpacity
                      key={w}
                      style={[
                        styles.quickChip,
                        pendingWeight === w && { backgroundColor: 'rgba(14, 165, 233, 0.2)', borderColor: '#38bdf8' }
                      ]}
                      onPress={() => setPendingWeight(w)}
                    >
                      <Text
                        style={[
                          styles.quickChipText,
                          pendingWeight === w && { color: '#7dd3fc', fontWeight: '800' }
                        ]}
                      >
                        {w} Kg
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              {/* Số lượng thùng (Nhân bản nhanh) */}
              <View style={styles.countInputRow}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={styles.weightLabel}>Số lượng thùng tạo:</Text>
                  {parseInt(pendingCount, 10) > 1 && (
                    <Text style={styles.bulkNoticeTag}>Nhân bản {pendingCount} thùng</Text>
                  )}
                </View>
                <TextInput
                  style={[styles.countInput, parseInt(pendingCount, 10) > 1 && styles.countInputBulk]}
                  value={pendingCount}
                  onChangeText={setPendingCount}
                  keyboardType="number-pad"
                  placeholder="1"
                  placeholderTextColor="#64748b"
                />
                {activePallet && (
                  <View style={styles.quickChipsRow}>
                    <TouchableOpacity
                      style={[styles.quickChip, pendingCount === '1' && styles.quickChipActive]}
                      onPress={() => setPendingCount('1')}
                    >
                      <Text style={[styles.quickChipText, pendingCount === '1' && styles.quickChipActiveText]}>1 thùng</Text>
                    </TouchableOpacity>
                    {activePallet.target_qty - boxes.length > 0 && (
                      <TouchableOpacity
                        style={[styles.quickChip, pendingCount === String(activePallet.target_qty - boxes.length) && styles.quickChipActive]}
                        onPress={() => setPendingCount(String(Math.max(1, activePallet.target_qty - boxes.length)))}
                      >
                        <Text style={[styles.quickChipText, pendingCount === String(activePallet.target_qty - boxes.length) && styles.quickChipActiveText]}>
                          Điền đủ ({activePallet.target_qty - boxes.length})
                        </Text>
                      </TouchableOpacity>
                    )}
                    <TouchableOpacity
                      style={[styles.quickChip, pendingCount === '5' && styles.quickChipActive]}
                      onPress={() => setPendingCount('5')}
                    >
                      <Text style={[styles.quickChipText, pendingCount === '5' && styles.quickChipActiveText]}>+5</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.quickChip, pendingCount === '10' && styles.quickChipActive]}
                      onPress={() => setPendingCount('10')}
                    >
                      <Text style={[styles.quickChipText, pendingCount === '10' && styles.quickChipActiveText]}>+10</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.quickChip, pendingCount === '20' && styles.quickChipActive]}
                      onPress={() => setPendingCount('20')}
                    >
                      <Text style={[styles.quickChipText, pendingCount === '20' && styles.quickChipActiveText]}>+20</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>

              {/* Action Buttons */}
              <View style={styles.confirmActionRow}>
                <TouchableOpacity
                  style={styles.btnRescan}
                  onPress={() => setPendingStamp(null)}
                >
                  <Ionicons name="refresh" size={16} color="#94a3b8" />
                  <Text style={styles.btnRescanText}>Quét Lại</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.btnConfirmSave, isSaving && { opacity: 0.6 }]}
                  onPress={handleConfirmSaveStampBox}
                  disabled={isSaving}
                >
                  {isSaving ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <>
                      <Ionicons name={parseInt(pendingCount, 10) > 1 ? "copy" : "save"} size={16} color="#fff" />
                      <Text style={styles.btnConfirmSaveText} numberOfLines={1} ellipsizeMode="tail">
                        {parseInt(pendingCount, 10) > 1
                          ? `Lưu (${pendingCount} Thùng) Vào ${activePallet?.code || ''}`
                          : `Lưu Vào Pallet ${activePallet?.code || ''}`}
                      </Text>
                    </>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
      )}

      {/* ── MODAL NHẬP THỦ CÔNG ───────────────────────────── */}
      <Modal
        visible={isManualModal}
        transparent
        animationType="fade"
        onRequestClose={() => {
          Keyboard.dismiss();
          setIsManualModal(false);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={[
            styles.modalBackdrop,
            isKeyboardVisible && {
              justifyContent: 'flex-start',
              paddingTop: Platform.OS === 'android' ? 24 : 44,
            },
          ]}
        >
          <View style={[styles.modalCard, { maxHeight: isKeyboardVisible ? '96%' : '88%', display: 'flex', flexDirection: 'column' }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Nhập Dãy Số Con Dấu Thủ Công</Text>
              <TouchableOpacity onPress={() => {
                Keyboard.dismiss();
                setIsManualModal(false);
              }}>
                <Ionicons name="close" size={20} color="#94a3b8" />
              </TouchableOpacity>
            </View>

            <ScrollView
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={{ flexShrink: 1 }}
              contentContainerStyle={{ paddingBottom: 16 }}
            >
              {/* GỢI Ý 10 DÃY SỐ KHÁC NHAU TRONG NGÀY (LƯỚI 2 CỘT THOÁNG RỘNG) */}
              {dailyStampHistory.length > 0 && (
                <View style={{ marginBottom: 10 }}>
                  <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#94a3b8' : '#64748b', marginBottom: 6 }}>
                    🕒 GỢI Ý TRONG NGÀY ({dailyStampHistory.length}/10) — BẤM ĐỂ ĐIỀN NHANH:
                  </Text>
                  <View
                    style={{
                      flexDirection: 'row',
                      flexWrap: 'wrap',
                      gap: 6,
                    }}
                  >
                    {dailyStampHistory.map((h, idx) => (
                      <TouchableOpacity
                        key={`${h.line1}-${h.line2}-${idx}`}
                        onPress={() => {
                          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                          Keyboard.dismiss();
                          setManualLine1(h.line1);
                          setManualLine2(h.line2);
                        }}
                        activeOpacity={0.8}
                        style={{
                          width: '48.5%',
                          paddingHorizontal: 8,
                          paddingVertical: 7,
                          borderRadius: 10,
                          backgroundColor: isDark ? '#1e293b' : '#f1f5f9',
                          borderWidth: 1,
                          borderColor:
                            sanitizeVoiceStampInput(manualLine1, true) === h.line1 &&
                            sanitizeVoiceStampInput(manualLine2, false) === h.line2
                              ? '#f59e0b'
                              : isDark
                                ? '#334155'
                                : '#cbd5e1',
                        }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                          <Text style={{ fontSize: 10, fontWeight: '900', color: isDark ? '#fbbf24' : '#b45309', flex: 1 }} numberOfLines={1}>
                            {h.line1 || '---'}
                          </Text>
                          {!!h.line1 && (
                            <TouchableOpacity
                              onPress={(e) => {
                                e.stopPropagation();
                                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                setManualLine1(h.line1);
                              }}
                              style={{
                                paddingHorizontal: 4,
                                paddingVertical: 1,
                                borderRadius: 4,
                                backgroundColor: isDark ? 'rgba(245,158,11,0.22)' : '#fef3c7',
                              }}
                            >
                              <Text style={{ fontSize: 8, fontWeight: '800', color: isDark ? '#fbbf24' : '#92400e' }}>Chỉ D1</Text>
                            </TouchableOpacity>
                          )}
                        </View>
                        {!!h.line2 && (
                          <Text style={{ fontSize: 9.5, fontWeight: '700', color: isDark ? '#34d399' : '#047857', marginTop: 2 }} numberOfLines={1}>
                            {h.line2}
                          </Text>
                        )}
                        {(h.productTitle || h.traceSummary) ? (
                          <Text style={{ fontSize: 9, color: isDark ? '#94a3b8' : '#475569', marginTop: 2 }} numberOfLines={1}>
                            {[h.traceSummary, h.productTitle].filter(Boolean).join(' · ')}
                          </Text>
                        ) : null}
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              )}

              {(() => {
                const cleanL1 = sanitizeVoiceStampInput(manualLine1, true);
                const cleanL2 = sanitizeVoiceStampInput(manualLine2, false);
                const l1Digits = cleanL1.replace(/[^0-9]/g, '').length;
                const l2Digits = cleanL2.length;
                const dec = decodeStamp(cleanL1, cleanL2, dictMap, activeFormat);
                return (
                  <>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 4, marginBottom: 4 }}>
                      <Text style={[styles.inputLabel, { marginTop: 0, marginBottom: 0 }]}>Dòng 1 (Bấm Mic để đọc hoặc gõ):</Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        {!!lastManualLine1 && lastManualLine1 !== cleanL1 && (
                          <TouchableOpacity
                            onPress={() => setManualLine1(lastManualLine1)}
                            style={{
                              paddingHorizontal: 6,
                              paddingVertical: 2,
                              borderRadius: 6,
                              backgroundColor: isDark ? 'rgba(245, 158, 11, 0.2)' : '#fef3c7',
                              borderWidth: 1,
                              borderColor: '#f59e0b',
                            }}
                          >
                            <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fbbf24' : '#b45309' }}>
                              ⚡ Dùng lại D1
                            </Text>
                          </TouchableOpacity>
                        )}
                        <Text
                          style={{
                            fontSize: 10,
                            fontWeight: '800',
                            color: l1Digits >= 12 ? '#10b981' : '#94a3b8',
                          }}
                        >
                          {l1Digits} số
                        </Text>
                      </View>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <View style={{ flex: 1, position: 'relative', justifyContent: 'center' }}>
                        <TextInput
                          ref={manualLine1InputRef}
                          style={[styles.textInput, { paddingRight: 32, marginBottom: 0 }]}
                          value={manualLine1}
                          onChangeText={setManualLine1}
                          onEndEditing={() => setManualLine1(sanitizeVoiceStampInput(manualLine1, true))}
                          placeholder="Đọc 1 lèo 13 số (tự chèn -)"
                          placeholderTextColor="#64748b"
                          keyboardType="default"
                          autoCorrect={false}
                          autoCapitalize="none"
                          returnKeyType="next"
                        />
                        {!!manualLine1 && (
                          <TouchableOpacity
                            onPress={() => setManualLine1('')}
                            style={{ position: 'absolute', right: 8, padding: 4 }}
                          >
                            <Ionicons name="close-circle" size={18} color="#94a3b8" />
                          </TouchableOpacity>
                        )}
                      </View>
                      <TouchableOpacity
                        onPress={() => handleToggleManualVoice('line1')}
                        activeOpacity={0.8}
                        style={{
                          width: 44,
                          height: 44,
                          borderRadius: 12,
                          backgroundColor: activeVoiceField === 'line1' ? '#dc2626' : '#0284c7',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Ionicons name={activeVoiceField === 'line1' ? 'stop' : 'mic'} size={20} color="#ffffff" />
                      </TouchableOpacity>
                    </View>
                    {activeVoiceField === 'line1' && (
                      <Text style={{ fontSize: 11, fontWeight: '800', color: '#f87171', marginTop: 3 }}>
                        🎙️ Đang nghe Dòng 1... (đọc 1 lèo các số)
                      </Text>
                    )}
                    {!!cleanL1 && cleanL1 !== manualLine1 && (
                      <Text style={{ fontSize: 11, fontWeight: '700', color: '#fbbf24', marginTop: 2 }}>
                        → Chuẩn hóa: {cleanL1}
                      </Text>
                    )}
                    {(() => {
                      const l1Sugs = suggestLine1Fixes(cleanL1, dictMap, [
                        ...dailyStampHistory.map(h => ({ line1: h.line1, productTitle: h.productTitle })),
                        ...historicalStampCorpus.line1List,
                      ]);
                      if (l1Sugs.length === 0) return null;
                      return (
                        <View
                          style={{
                            marginTop: 6,
                            padding: 8,
                            borderRadius: 10,
                            backgroundColor: isDark ? 'rgba(136, 19, 55, 0.28)' : '#fff1f2',
                            borderWidth: 1,
                            borderColor: '#f43f5e',
                            gap: 5,
                          }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fda4af' : '#be123c' }}>
                            ✨ Gợi ý sửa thiếu/sai số Dòng 1 (bấm để điền):
                          </Text>
                          {l1Sugs.map(sug => (
                            <TouchableOpacity
                              key={sug.value}
                              onPress={() => {
                                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                setManualLine1(sug.value);
                              }}
                              activeOpacity={0.8}
                              style={{
                                paddingHorizontal: 8,
                                paddingVertical: 6,
                                borderRadius: 8,
                                backgroundColor: isDark ? '#0f172a' : '#ffffff',
                                borderWidth: 1,
                                borderColor: isDark ? '#334155' : '#fecdd3',
                              }}
                            >
                              <Text style={{ fontSize: 12, fontWeight: '900', letterSpacing: 0.4 }}>
                                {sug.segments.map((seg, sIdx) => (
                                  <Text
                                    key={sIdx}
                                    style={
                                      seg.highlight
                                        ? { color: '#ef4444', backgroundColor: isDark ? 'rgba(239,68,68,0.22)' : '#fee2e2', fontWeight: '900' }
                                        : { color: isDark ? '#fbbf24' : '#b45309' }
                                    }
                                  >
                                    {seg.text}
                                  </Text>
                                ))}
                              </Text>
                              <Text style={{ fontSize: 10, color: isDark ? '#94a3b8' : '#475569', marginTop: 1 }} numberOfLines={1}>
                                {sug.summary}
                              </Text>
                            </TouchableOpacity>
                          ))}
                        </View>
                      );
                    })()}

                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8, marginBottom: 4 }}>
                      <Text style={[styles.inputLabel, { marginTop: 0, marginBottom: 0 }]}>Dòng 2 (16 số · Bấm Mic để đọc):</Text>
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: '800',
                          color: l2Digits === 16 ? '#10b981' : '#94a3b8',
                        }}
                      >
                        {l2Digits}/16 số
                      </Text>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <View style={{ flex: 1, position: 'relative', justifyContent: 'center' }}>
                        <TextInput
                          ref={manualLine2InputRef}
                          style={[styles.textInput, { paddingRight: 32, marginBottom: 0 }]}
                          value={manualLine2}
                          onChangeText={setManualLine2}
                          onEndEditing={() => setManualLine2(sanitizeVoiceStampInput(manualLine2, false))}
                          placeholder="Đọc 1 lèo 16 số Dòng 2"
                          placeholderTextColor="#64748b"
                          keyboardType="default"
                          autoCorrect={false}
                          autoCapitalize="none"
                          returnKeyType="next"
                        />
                        {!!manualLine2 && (
                          <TouchableOpacity
                            onPress={() => setManualLine2('')}
                            style={{ position: 'absolute', right: 8, padding: 4 }}
                          >
                            <Ionicons name="close-circle" size={18} color="#94a3b8" />
                          </TouchableOpacity>
                        )}
                      </View>
                      <TouchableOpacity
                        onPress={() => handleToggleManualVoice('line2')}
                        activeOpacity={0.8}
                        style={{
                          width: 44,
                          height: 44,
                          borderRadius: 12,
                          backgroundColor: activeVoiceField === 'line2' ? '#dc2626' : '#059669',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Ionicons name={activeVoiceField === 'line2' ? 'stop' : 'mic'} size={20} color="#ffffff" />
                      </TouchableOpacity>
                    </View>
                    {activeVoiceField === 'line2' && (
                      <Text style={{ fontSize: 11, fontWeight: '800', color: '#f87171', marginTop: 3 }}>
                        🎙️ Đang nghe Dòng 2... (đọc 1 lèo 16 số)
                      </Text>
                    )}
                    {!!cleanL2 && cleanL2 !== manualLine2 && (
                      <Text style={{ fontSize: 11, fontWeight: '700', color: '#34d399', marginTop: 2 }}>
                        → Chuẩn hóa: {cleanL2}
                      </Text>
                    )}
                    {(() => {
                      const l2Sugs = suggestLine2Fixes(cleanL2, dictMap, [
                        ...dailyStampHistory.map(h => h.line2),
                        ...historicalStampCorpus.line2List,
                      ]);
                      const l2Errs = cleanL2.length >= 13 ? diagnoseLine2Errors(cleanL2, dictMap) : [];
                      if (l2Sugs.length === 0 && l2Errs.length === 0) return null;
                      return (
                        <View
                          style={{
                            marginTop: 6,
                            padding: 8,
                            borderRadius: 10,
                            backgroundColor: isDark ? 'rgba(136, 19, 55, 0.28)' : '#fff1f2',
                            borderWidth: 1,
                            borderColor: '#f43f5e',
                            gap: 5,
                          }}
                        >
                          {l2Errs.map((errMsg, eIdx) => (
                            <Text key={eIdx} style={{ fontSize: 10.5, fontWeight: '800', color: '#ef4444' }}>
                              ⚠️ {errMsg}
                            </Text>
                          ))}
                          {l2Sugs.length > 0 && (
                            <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fda4af' : '#be123c' }}>
                              ✨ Gợi ý đủ 16 số (chữ đỏ là số thiếu/khác — bấm để điền):
                            </Text>
                          )}
                          {l2Sugs.map(sug => (
                            <TouchableOpacity
                              key={sug.value}
                              onPress={() => {
                                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                setManualLine2(sug.value);
                              }}
                              activeOpacity={0.8}
                              style={{
                                paddingHorizontal: 8,
                                paddingVertical: 6,
                                borderRadius: 8,
                                backgroundColor: isDark ? '#0f172a' : '#ffffff',
                                borderWidth: 1,
                                borderColor: isDark ? '#334155' : '#fecdd3',
                              }}
                            >
                              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                <Text style={{ fontSize: 12, fontWeight: '900', letterSpacing: 0.4, flex: 1 }}>
                                  {sug.segments.map((seg, sIdx) => (
                                    <Text
                                      key={sIdx}
                                      style={
                                        seg.highlight
                                          ? { color: '#ef4444', backgroundColor: isDark ? 'rgba(239,68,68,0.25)' : '#fee2e2', fontWeight: '900' }
                                          : { color: isDark ? '#34d399' : '#047857' }
                                      }
                                    >
                                      {seg.text}
                                    </Text>
                                  ))}
                                </Text>
                                <Text
                                  style={{
                                    fontSize: 9,
                                    fontWeight: '800',
                                    color: isDark ? '#cbd5e1' : '#475569',
                                    backgroundColor: isDark ? '#1e293b' : '#f1f5f9',
                                    paddingHorizontal: 5,
                                    paddingVertical: 1,
                                    borderRadius: 4,
                                  }}
                                >
                                  {sug.source === 'history' ? 'Lịch sử' : 'Quy tắc'}
                                </Text>
                              </View>
                              <Text style={{ fontSize: 10, color: isDark ? '#94a3b8' : '#475569', marginTop: 2 }}>
                                {sug.summary}
                              </Text>
                            </TouchableOpacity>
                          ))}
                        </View>
                      );
                    })()}

                    {/* Live preview giải mã trong modal thủ công */}
                    {(dec.product_name_full || dec.traceability_full) && (
                      <View style={{ backgroundColor: isDark ? '#1e1b4b' : '#f0fdf4', padding: 10, borderRadius: 12, borderWidth: 1, borderColor: isDark ? '#4338ca' : '#86efac', marginVertical: 8 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 3 }}>
                          <Text style={{ color: isDark ? '#a5b4fc' : '#15803d', fontSize: 9, fontWeight: '800' }}>XEM TRƯỚC GIẢI MÃ:</Text>
                          {dec.is_special_12 && (
                            <View style={{ backgroundColor: '#065f46', paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, borderWidth: 1, borderColor: '#34d399' }}>
                              <Text style={{ color: '#6ee7b7', fontSize: 8, fontWeight: '800' }}>⭐ NGOẠI LỆ 12 SỐ</Text>
                            </View>
                          )}
                        </View>
                        {dec.product_name_full && (
                          <Text style={{ color: isDark ? '#f8fafc' : '#0f172a', fontSize: 12, fontWeight: '700', marginBottom: 2 }}>
                            {dec.product_name_full}
                          </Text>
                        )}
                        {dec.traceability_full && (
                          <Text style={{ color: isDark ? '#cbd5e1' : '#475569', fontSize: 10 }}>
                            {dec.traceability_full}
                          </Text>
                        )}
                      </View>
                    )}
                  </>
                );
              })()}

              <Text style={styles.inputLabel}>Khối lượng (Kg):</Text>
              <TextInput
                style={styles.textInput}
                value={manualWeight}
                onChangeText={setManualWeight}
                placeholder="20"
                placeholderTextColor="#64748b"
                keyboardType="decimal-pad"
                returnKeyType="next"
              />

              <Text style={styles.inputLabel}>Số lượng thùng tạo (Nhân bản):</Text>
              <TextInput
                style={[styles.textInput, parseInt(manualCount, 10) > 1 && { borderColor: '#fbbf24', color: '#fbbf24' }]}
                value={manualCount}
                onChangeText={setManualCount}
                placeholder="1"
                placeholderTextColor="#64748b"
                keyboardType="number-pad"
                returnKeyType="done"
                onSubmitEditing={() => Keyboard.dismiss()}
              />

              {activePallet && (
                <View style={[styles.quickChipsRow, { marginTop: 8 }]}>
                  {activePallet.target_qty - boxes.length > 0 && (
                    <TouchableOpacity
                      style={[styles.quickChip, styles.quickChipActive]}
                      onPress={() => setManualCount(String(Math.max(1, activePallet.target_qty - boxes.length)))}
                    >
                      <Text style={styles.quickChipActiveText}>
                        Điền đủ ({activePallet.target_qty - boxes.length})
                      </Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity style={styles.quickChip} onPress={() => setManualCount('5')}>
                    <Text style={styles.quickChipText}>+5</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.quickChip} onPress={() => setManualCount('10')}>
                    <Text style={styles.quickChipText}>+10</Text>
                  </TouchableOpacity>
                </View>
              )}

              <View style={[styles.modalActions, { marginTop: 14, borderTopWidth: 1, borderTopColor: '#334155', paddingTop: 12 }]}>
                <TouchableOpacity
                  style={styles.modalCancelBtn}
                  onPress={() => {
                    Keyboard.dismiss();
                    setIsManualModal(false);
                  }}
                >
                  <Text style={styles.modalCancelText}>Hủy</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.modalSaveBtn}
                  onPress={() => {
                    Keyboard.dismiss();
                    handleSaveManual();
                  }}
                >
                  <Text style={styles.modalSaveText}>Lưu Thùng</Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* ── MODAL CHỌN / ĐỔI PALLET ──────────────────────── */}
      <Modal
        visible={isNewPalletModal}
        transparent
        animationType="fade"
        onRequestClose={() => {
          Keyboard.dismiss();
          setIsNewPalletModal(false);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={[
            styles.modalBackdrop,
            isKeyboardVisible && {
              justifyContent: 'flex-start',
              paddingTop: Platform.OS === 'android' ? 24 : 44,
            },
          ]}
        >
          <View style={[styles.modalCard, { maxHeight: isKeyboardVisible ? '96%' : '88%', display: 'flex', flexDirection: 'column' }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Chọn / Tạo Pallet Quét Dấu</Text>
              <TouchableOpacity onPress={() => {
                Keyboard.dismiss();
                setIsNewPalletModal(false);
              }}>
                <Ionicons name="close" size={20} color="#94a3b8" />
              </TouchableOpacity>
            </View>

            <ScrollView
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={{ flexShrink: 1 }}
              contentContainerStyle={{ paddingBottom: 16 }}
            >
              {/* HÀNG 1: STT PALLET & MỤC TIÊU SỐ THÙNG (SONG SONG) */}
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <View style={{ flex: 1.25 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                    <Text style={[styles.inputLabel, { marginTop: 0, marginBottom: 0 }]}>Số STT Pallet *:</Text>
                    {(() => {
                      const baseStt = (activePallet?.code || lastSavedStt || '').trim();
                      const nextSuggestion = baseStt ? getNextSTT(baseStt) : '';
                      if (!nextSuggestion || nextSuggestion === newPalletCode.trim().toUpperCase()) return null;
                      return (
                        <TouchableOpacity
                          onPress={() => setNewPalletCode(nextSuggestion)}
                          activeOpacity={0.7}
                          style={{
                            paddingHorizontal: 6,
                            paddingVertical: 2,
                            borderRadius: 6,
                            backgroundColor: isDark ? 'rgba(245, 158, 11, 0.2)' : '#fef3c7',
                            borderWidth: 1,
                            borderColor: '#f59e0b',
                          }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: '800', color: isDark ? '#fbbf24' : '#b45309' }}>
                            ⚡ +1 ({nextSuggestion})
                          </Text>
                        </TouchableOpacity>
                      );
                    })()}
                  </View>
                  <TextInput
                    style={[styles.textInput, { paddingVertical: 8, fontSize: 15, fontWeight: '700' }]}
                    value={newPalletCode}
                    onChangeText={setNewPalletCode}
                    placeholder="VD: C544, G22..."
                    placeholderTextColor="#64748b"
                    autoCapitalize="characters"
                    returnKeyType="next"
                  />
                </View>

                <View style={{ flex: 1 }}>
                  <Text style={[styles.inputLabel, { marginTop: 0 }]}>Mục tiêu (Mặc định: {defaultTargetQty}):</Text>
                  <TextInput
                    style={[styles.textInput, { paddingVertical: 8, fontSize: 15, fontWeight: '700', textAlign: 'center' }]}
                    value={newTargetQty}
                    onChangeText={setNewTargetQty}
                    placeholder={String(defaultTargetQty)}
                    placeholderTextColor="#64748b"
                    keyboardType="number-pad"
                    returnKeyType="next"
                  />
                </View>
              </View>

              {/* HÀNG 2: DẤU TÍCH GHI NHỚ TỰ ĐỘNG CHỐT */}
              <TouchableOpacity
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  marginTop: 8,
                  marginBottom: 6,
                  paddingVertical: 7,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  backgroundColor: autoCompleteOnFull
                    ? (isDark ? 'rgba(16, 185, 129, 0.14)' : '#ecfdf5')
                    : (isDark ? '#0f172a' : '#ffffff'),
                  borderWidth: 1,
                  borderColor: autoCompleteOnFull ? '#10b981' : (isDark ? '#334155' : '#cbd5e1'),
                }}
                onPress={handleToggleAutoComplete}
                activeOpacity={0.7}
              >
                <Ionicons
                  name={autoCompleteOnFull ? "checkbox" : "square-outline"}
                  size={20}
                  color={autoCompleteOnFull ? "#10b981" : (isDark ? "#94a3b8" : "#64748b")}
                />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: autoCompleteOnFull ? (isDark ? '#34d399' : '#047857') : (isDark ? '#e2e8f0' : '#0f172a'), fontSize: 12, fontWeight: '700' }}>
                    Tự động chốt khi quét đủ {newTargetQty || defaultTargetQty} thùng
                  </Text>
                </View>
              </TouchableOpacity>

              {/* HÀNG 2B: DẤU TÍCH LƯU THÔNG TIN CHO LẦN SAU & TỰ TĂNG STT +1 */}
              <TouchableOpacity
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  marginBottom: 6,
                  paddingVertical: 7,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  backgroundColor: rememberPalletInfo
                    ? (isDark ? 'rgba(245, 158, 11, 0.14)' : '#fffbeb')
                    : (isDark ? '#0f172a' : '#ffffff'),
                  borderWidth: 1,
                  borderColor: rememberPalletInfo ? '#f59e0b' : (isDark ? '#334155' : '#cbd5e1'),
                }}
                onPress={handleToggleRememberPalletInfo}
                activeOpacity={0.7}
              >
                <Ionicons
                  name={rememberPalletInfo ? "checkbox" : "square-outline"}
                  size={20}
                  color={rememberPalletInfo ? "#f59e0b" : (isDark ? "#94a3b8" : "#64748b")}
                />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: rememberPalletInfo ? (isDark ? '#fbbf24' : '#b45309') : (isDark ? '#e2e8f0' : '#0f172a'), fontSize: 12, fontWeight: '700' }}>
                    Lưu thông tin cho lần sau (tự tăng STT +1)
                  </Text>
                </View>
              </TouchableOpacity>

              {/* HÀNG 3: MÃ PHỤ (TAG) */}
              <Text style={[styles.inputLabel, { marginTop: 4 }]}>Mã phụ (Tag):</Text>
              <TextInput
                style={[styles.textInput, { paddingVertical: 8 }]}
                value={newPalletTag}
                onChangeText={setNewPalletTag}
                placeholder="Ví dụ: OEM-A, XK-HQ, HÀNG LOẠI 1..."
                placeholderTextColor="#64748b"
                autoCapitalize="characters"
                returnKeyType="next"
              />

              {/* HÀNG 4: GHI CHÚ PALLET / LOT HÀNG */}
              <Text style={[styles.inputLabel, { marginTop: 4 }]}>Ghi chú Pallet / LOT hàng:</Text>
              <TextInput
                style={[styles.textInput, { minHeight: 38, paddingVertical: 8 }]}
                value={newPalletNotes}
                onChangeText={setNewPalletNotes}
                placeholder="Nhập ghi chú cho LOT hàng (nếu có)..."
                placeholderTextColor="#64748b"
                returnKeyType="done"
                onSubmitEditing={() => Keyboard.dismiss()}
              />

              {/* HÀNG 5: CÁC NÚT HÀNH ĐỘNG NẰM TRONG SCROLLVIEW ĐẢM BẢO KHÔNG BỊ BÀN PHÍM CHE */}
              <View style={[styles.modalActions, { marginTop: 14, borderTopWidth: 1, borderTopColor: '#334155', paddingTop: 12 }]}>
                <TouchableOpacity
                  style={styles.modalCancelBtn}
                  onPress={() => {
                    Keyboard.dismiss();
                    setIsNewPalletModal(false);
                  }}
                >
                  <Text style={styles.modalCancelText}>Đóng</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.modalSaveBtn}
                  onPress={() => {
                    Keyboard.dismiss();
                    handleCreateNewPallet();
                  }}
                >
                  <Text style={styles.modalSaveText}>Xác Nhận Pallet</Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
      {/* ── MODAL NHÂN BẢN THÙNG MẪU ────────────────────── */}
      <Modal
        visible={cloneModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setCloneModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Ionicons name="copy" size={20} color="#fbbf24" />
                <Text style={styles.modalTitle}>Nhân Bản Thùng Dấu Mực</Text>
              </View>
              <TouchableOpacity onPress={() => setCloneModalVisible(false)}>
                <Ionicons name="close" size={20} color="#94a3b8" />
              </TouchableOpacity>
            </View>

            {cloneSampleBox && (
              <View style={styles.sampleBoxCard}>
                <Text style={styles.sampleBoxTitle}>
                  Thùng mẫu: #{cloneSampleBox.box_index} · {cloneSampleBox.sku}
                </Text>
                <Text style={styles.sampleBoxSub}>
                  {cloneSampleBox.product_name}
                </Text>
                <Text style={styles.sampleBoxMeta}>
                  Dòng 1: {cloneSampleBox.stamp_line1 || 'N/A'} | Dòng 2: {cloneSampleBox.stamp_line2 || 'N/A'}
                </Text>
              </View>
            )}

            <Text style={styles.inputLabel}>Số lượng thùng cần nhân bản thêm:</Text>
            <TextInput
              style={[styles.textInput, { fontSize: 18, fontWeight: '700', color: '#fbbf24' }]}
              value={cloneCount}
              onChangeText={setCloneCount}
              keyboardType="number-pad"
              placeholder="1"
              placeholderTextColor="#64748b"
            />

            {activePallet && (
              <View style={[styles.quickChipsRow, { marginTop: 10 }]}>
                {activePallet.target_qty - boxes.length > 0 && (
                  <TouchableOpacity
                    style={[styles.quickChip, styles.quickChipActive]}
                    onPress={() => setCloneCount(String(Math.max(1, activePallet.target_qty - boxes.length)))}
                  >
                    <Text style={styles.quickChipActiveText}>
                      Điền đủ ({activePallet.target_qty - boxes.length} thùng)
                    </Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity style={styles.quickChip} onPress={() => setCloneCount('5')}>
                  <Text style={styles.quickChipText}>+5</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.quickChip} onPress={() => setCloneCount('10')}>
                  <Text style={styles.quickChipText}>+10</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.quickChip} onPress={() => setCloneCount('20')}>
                  <Text style={styles.quickChipText}>+20</Text>
                </TouchableOpacity>
              </View>
            )}

            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                onPress={() => setCloneModalVisible(false)}
                disabled={isCloning}
              >
                <Text style={styles.modalCancelText}>Hủy</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.modalSaveBtn, isCloning && { opacity: 0.6 }]}
                onPress={handleConfirmClone}
                disabled={isCloning}
              >
                {isCloning ? (
                  <ActivityIndicator size="small" color="#0f172a" />
                ) : (
                  <Text style={styles.modalSaveText}>Xác Nhận Nhân Bản</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      {/* ── MODAL CHỤP CON DẤU LƯU VÀO PALLET & CHỜ GỬI GIẢI MÃ AI (GIỐNG QUÉT DẤU THƯỜNG) ──── */}
      <Modal
        visible={isSendToWebModal}
        transparent
        animationType="slide"
        onRequestClose={() => {
          if (!isSendingToWeb) setIsSendToWebModal(false);
        }}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.confirmStampCard, { maxHeight: '90%' }]}>
            <View style={styles.confirmHeader}>
              <View style={styles.confirmTitleRow}>
                <Ionicons name="checkmark-circle" size={22} color="#10b981" />
                <Text style={styles.confirmTitle}>
                  ĐÃ CHỤP CON DẤU (STT: {activePallet?.code || ''})
                </Text>
              </View>
              <TouchableOpacity
                onPress={() => {
                  if (!isSendingToWeb) setIsSendToWebModal(false);
                }}
                disabled={isSendingToWeb}
              >
                <Ionicons name="close" size={22} color="#94a3b8" />
              </TouchableOpacity>
            </View>

            <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
              {/* Khung ảnh con dấu vừa chụp (Thay thế phần giải mã offline) */}
              {sendPhotoUri && (
                <View style={{ backgroundColor: isDark ? '#0f172a' : '#f8fafc', padding: 10, borderRadius: 14, borderWidth: 1, borderColor: isDark ? '#334155' : '#e2e8f0', marginBottom: 10 }}>
                  <View style={[styles.sendPreviewContainer, { marginBottom: 8, height: 155 }]}>
                    <Image
                      source={{ uri: sendPhotoCropUri || sendPhotoUri }}
                      style={[styles.sendPreviewImage, { height: 155 }]}
                      resizeMode="contain"
                    />
                  </View>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text style={{ color: isDark ? '#a5b4fc' : '#059669', fontSize: 11, fontWeight: '700' }}>
                      📦 Lưu vào Pallet {activePallet?.code} ({boxes.length}/{activePallet?.target_qty || 30} thùng)
                    </Text>
                    <Text style={{ color: isDark ? '#94a3b8' : '#64748b', fontSize: 10 }}>
                      Đủ {activePallet?.target_qty || 30} thùng sẽ gửi giải mã
                    </Text>
                  </View>
                </View>
              )}

              {/* Khối lượng thùng (Kg) - Giống hệt Hình 2 */}
              <View style={[styles.countInputRow, { marginBottom: 10 }]}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={styles.weightLabel}>Khối lượng thùng (Kg):</Text>
                  <TextInput
                    style={styles.weightInput}
                    value={sendBoxWeight}
                    onChangeText={setSendBoxWeight}
                    keyboardType="decimal-pad"
                  />
                </View>
                <View style={[styles.quickChipsRow, { marginTop: 8 }]}>
                  {['10', '15', '18', '20', '25'].map((w) => (
                    <TouchableOpacity
                      key={w}
                      style={[
                        styles.quickChip,
                        sendBoxWeight === w && { backgroundColor: 'rgba(14, 165, 233, 0.2)', borderColor: '#38bdf8' }
                      ]}
                      onPress={() => setSendBoxWeight(w)}
                    >
                      <Text
                        style={[
                          styles.quickChipText,
                          sendBoxWeight === w && { color: '#7dd3fc', fontWeight: '800' }
                        ]}
                      >
                        {w} Kg
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              {/* Số lượng thùng tạo (Nhân bản nhanh) - Giống hệt Hình 2 */}
              <View style={styles.countInputRow}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={styles.weightLabel}>Số lượng thùng tạo:</Text>
                  {parseInt(sendBoxCount, 10) > 1 && (
                    <Text style={styles.bulkNoticeTag}>Nhân bản {sendBoxCount} thùng</Text>
                  )}
                </View>
                <TextInput
                  style={[styles.countInput, parseInt(sendBoxCount, 10) > 1 && styles.countInputBulk]}
                  value={sendBoxCount}
                  onChangeText={setSendBoxCount}
                  keyboardType="number-pad"
                  placeholder="1"
                  placeholderTextColor="#64748b"
                />
                {activePallet && (
                  <View style={styles.quickChipsRow}>
                    <TouchableOpacity
                      style={[styles.quickChip, sendBoxCount === '1' && styles.quickChipActive]}
                      onPress={() => setSendBoxCount('1')}
                    >
                      <Text style={[styles.quickChipText, sendBoxCount === '1' && styles.quickChipActiveText]}>1 thùng</Text>
                    </TouchableOpacity>
                    {(activePallet.target_qty || 30) - boxes.length > 0 && (
                      <TouchableOpacity
                        style={[
                          styles.quickChip,
                          sendBoxCount === String(Math.max(1, (activePallet.target_qty || 30) - boxes.length)) && styles.quickChipActive
                        ]}
                        onPress={() => setSendBoxCount(String(Math.max(1, (activePallet.target_qty || 30) - boxes.length)))}
                      >
                        <Text
                          style={[
                            styles.quickChipText,
                            sendBoxCount === String(Math.max(1, (activePallet.target_qty || 30) - boxes.length)) && styles.quickChipActiveText
                          ]}
                        >
                          Điền đủ ({Math.max(1, (activePallet.target_qty || 30) - boxes.length)})
                        </Text>
                      </TouchableOpacity>
                    )}
                    {['5', '10', '20'].map((c) => (
                      <TouchableOpacity
                        key={c}
                        style={[styles.quickChip, sendBoxCount === c && styles.quickChipActive]}
                        onPress={() => setSendBoxCount(c)}
                      >
                        <Text style={[styles.quickChipText, sendBoxCount === c && styles.quickChipActiveText]}>+{c}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                )}
              </View>
            </ScrollView>

            {/* Action Buttons - Giống hệt Hình 2 */}
            <View style={[styles.confirmActionRow, { marginTop: 12 }]}>
              <TouchableOpacity
                style={styles.btnRescan}
                onPress={() => setIsSendToWebModal(false)}
                disabled={isSendingToWeb}
              >
                <Ionicons name="refresh" size={16} color="#94a3b8" />
                <Text style={styles.btnRescanText}>Quét Lại</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.btnConfirmSave, isSendingToWeb && { opacity: 0.6 }]}
                onPress={handleConfirmSendToWeb}
                disabled={isSendingToWeb}
              >
                {isSendingToWeb ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <>
                    <Ionicons name="save" size={16} color="#fff" />
                    <Text style={styles.btnConfirmSaveText} numberOfLines={1} ellipsizeMode="tail">
                      {parseInt(sendBoxCount, 10) > 1
                        ? `Lưu (${sendBoxCount} Thùng) Vào ${activePallet?.code || ''}`
                        : `Lưu Vào Pallet ${activePallet?.code || ''}`}
                    </Text>
                  </>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ── MODAL LỊCH SỬ TẠO PALLET (RỘNG TỐI ĐA + THỐNG KÊ ĐẦY ĐỦ) ── */}
      <Modal
        visible={isQueueHistoryModal}
        transparent
        animationType="slide"
        onRequestClose={() => setIsQueueHistoryModal(false)}
      >
        <View
          style={{
            flex: 1,
            backgroundColor: 'rgba(2, 6, 23, 0.82)',
            paddingHorizontal: 8,
            paddingTop: Platform.OS === 'android' ? (StatusBar.currentHeight || 28) + 6 : 44,
            paddingBottom: Platform.OS === 'android' ? 56 : 24,
          }}
        >
          <View
            style={[
              styles.modalCard,
              {
                flex: 1,
                width: '100%',
                maxWidth: '100%',
                maxHeight: '100%',
                padding: 14,
              },
            ]}
          >
            <View style={[styles.modalHeader, { marginBottom: 10 }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Ionicons name={showHistoryStats ? 'stats-chart' : 'time'} size={20} color="#38bdf8" />
                <Text style={styles.modalTitle}>
                  {showHistoryStats ? 'Thống Kê Tạo Pallet' : 'Lịch Sử Tạo Pallet'}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <TouchableOpacity
                  onPress={() => setShowHistoryStats((v) => !v)}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 5,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 8,
                    backgroundColor: showHistoryStats ? '#0284c7' : '#1e293b',
                    borderWidth: 1,
                    borderColor: showHistoryStats ? '#38bdf8' : '#334155',
                  }}
                >
                  <Ionicons
                    name={showHistoryStats ? 'list' : 'stats-chart'}
                    size={15}
                    color={showHistoryStats ? '#ffffff' : '#38bdf8'}
                  />
                  <Text
                    style={{
                      color: showHistoryStats ? '#ffffff' : '#38bdf8',
                      fontSize: 11,
                      fontWeight: '800',
                    }}
                  >
                    {showHistoryStats ? 'Danh sách' : 'Thống kê'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => setIsQueueHistoryModal(false)}
                  style={{ padding: 4 }}
                >
                  <Ionicons name="close" size={22} color="#94a3b8" />
                </TouchableOpacity>
              </View>
            </View>

            {/* Bộ lọc thời gian: Hôm nay / 3 ngày / 7 ngày / Tất cả / Chọn ngày */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: 8 }}>
              {([
                { label: 'Hôm nay', days: 1 as const },
                { label: '3 ngày', days: 3 as const },
                { label: '7 ngày', days: 7 as const },
                { label: 'Tất cả', days: 0 as const },
              ]).map((opt) => {
                const active = historySelectedDates.length === 0 && historyDaysFilter === opt.days;
                return (
                  <TouchableOpacity
                    key={opt.days}
                    onPress={() => {
                      setHistorySelectedDates([]);
                      setHistoryDaysFilter(opt.days);
                      loadPalletHistory(opt.days);
                    }}
                    disabled={isLoadingQueueHistory}
                    style={{
                      flex: 1,
                      paddingVertical: 6,
                      borderRadius: 8,
                      alignItems: 'center',
                      backgroundColor: active ? '#0284c7' : '#1e293b',
                      borderWidth: 1,
                      borderColor: active ? '#38bdf8' : '#334155',
                    }}
                  >
                    <Text
                      style={{
                        color: active ? '#ffffff' : '#94a3b8',
                        fontSize: 11,
                        fontWeight: '700',
                      }}
                    >
                      {opt.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
              <TouchableOpacity
                onPress={handleOpenHistoryCalendar}
                disabled={isLoadingQueueHistory}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 4,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: historySelectedDates.length > 0 ? '#0284c7' : '#1e293b',
                  borderWidth: 1,
                  borderColor: historySelectedDates.length > 0 ? '#38bdf8' : '#334155',
                }}
              >
                <Ionicons
                  name="calendar-outline"
                  size={13}
                  color={historySelectedDates.length > 0 ? '#ffffff' : '#38bdf8'}
                />
                <Text
                  style={{
                    color: historySelectedDates.length > 0 ? '#ffffff' : '#38bdf8',
                    fontSize: 11,
                    fontWeight: '700',
                  }}
                >
                  {formatShortHistoryDateLabel(historySelectedDates)}
                </Text>
              </TouchableOpacity>
            </View>

            {/* Bộ lọc người tạo (nhân viên) */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ maxHeight: 32, marginBottom: 8 }}
              contentContainerStyle={{ gap: 6, alignItems: 'center' }}
            >
              <TouchableOpacity
                onPress={() => setHistoryCreatorFilter('ALL')}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: historyCreatorFilter === 'ALL' ? '#312e81' : '#1e293b',
                  borderWidth: 1,
                  borderColor: historyCreatorFilter === 'ALL' ? '#818cf8' : '#334155',
                }}
              >
                <Text style={{ color: historyCreatorFilter === 'ALL' ? '#e0e7ff' : '#94a3b8', fontSize: 11, fontWeight: '700' }}>
                  Tất cả NV ({dateFilteredPalletHistory.length})
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={() => setHistoryCreatorFilter('ME')}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: historyCreatorFilter === 'ME' ? '#064e3b' : '#1e293b',
                  borderWidth: 1,
                  borderColor: historyCreatorFilter === 'ME' ? '#34d399' : '#334155',
                }}
              >
                <Text style={{ color: historyCreatorFilter === 'ME' ? '#a7f3d0' : '#94a3b8', fontSize: 11, fontWeight: '700' }}>
                  Của tôi
                </Text>
              </TouchableOpacity>

              {historyCreatorOptions.map((creatorName) => {
                const active = historyCreatorFilter === creatorName;
                return (
                  <TouchableOpacity
                    key={creatorName}
                    onPress={() => setHistoryCreatorFilter(creatorName)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 999,
                      backgroundColor: active ? '#312e81' : '#1e293b',
                      borderWidth: 1,
                      borderColor: active ? '#818cf8' : '#334155',
                    }}
                  >
                    <Text style={{ color: active ? '#e0e7ff' : '#94a3b8', fontSize: 11, fontWeight: '700' }}>
                      {creatorName}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <Text style={{ color: '#94a3b8', fontSize: 12 }}>
                Hiển thị <Text style={{ color: '#f8fafc', fontWeight: '700' }}>{filteredPalletHistory.length}</Text> Pallet
                {' · '}
                <Text style={{ color: '#38bdf8', fontWeight: '700' }}>{palletHistoryStats.totalBoxes.toLocaleString('vi-VN')} thùng</Text>
                {' · '}
                <Text style={{ color: '#34d399', fontWeight: '700' }}>{palletHistoryStats.totalWeight.toLocaleString('vi-VN')} Kg</Text>
              </Text>
              <TouchableOpacity
                onPress={() => loadPalletHistory(historySelectedDates.length > 0 ? 0 : historyDaysFilter)}
                disabled={isLoadingQueueHistory}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 4, backgroundColor: '#1e293b', borderRadius: 6 }}
              >
                <Ionicons name="refresh" size={13} color="#38bdf8" />
                <Text style={{ color: '#38bdf8', fontSize: 11, fontWeight: '700' }}>Làm mới</Text>
              </TouchableOpacity>
            </View>

            {isLoadingQueueHistory ? (
              <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                <ActivityIndicator size="small" color="#38bdf8" />
                <Text style={{ color: '#94a3b8', fontSize: 12, marginTop: 8 }}>Đang tải lịch sử Pallet...</Text>
              </View>
            ) : filteredPalletHistory.length === 0 ? (
              <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 }}>
                <Ionicons name="file-tray-outline" size={38} color="#64748b" />
                <Text style={{ color: '#94a3b8', fontSize: 13, marginTop: 8, textAlign: 'center' }}>
                  {historySelectedDates.length > 0
                    ? 'Không có Pallet nào trong ngày đã chọn.'
                    : historyDaysFilter === 1
                      ? 'Hôm nay chưa có Pallet nào được gửi lên.'
                      : 'Không tìm thấy Pallet nào phù hợp bộ lọc.'}
                </Text>
              </View>
            ) : showHistoryStats ? (
              /* ── MÀN HÌNH THỐNG KÊ ĐẦY ĐỦ ── */
              <ScrollView showsVerticalScrollIndicator={false} style={{ flex: 1 }}>
                {/* 4 ô KPI tổng quan */}
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                  <View style={{ width: '48.5%', backgroundColor: '#0f172a', borderWidth: 1, borderColor: '#1e293b', borderRadius: 12, padding: 10 }}>
                    <Text style={{ color: '#94a3b8', fontSize: 10, fontWeight: '700', textTransform: 'uppercase' }}>Tổng Pallet</Text>
                    <Text style={{ color: '#f8fafc', fontSize: 22, fontWeight: '900', marginTop: 2 }}>
                      {palletHistoryStats.totalPallets}
                    </Text>
                    <Text style={{ color: '#94a3b8', fontSize: 10, marginTop: 2 }}>
                      <Text style={{ color: '#34d399', fontWeight: '700' }}>{palletHistoryStats.approvedPallets} đã duyệt</Text>
                      {' · '}
                      <Text style={{ color: '#f59e0b', fontWeight: '700' }}>{palletHistoryStats.pendingPallets} chờ duyệt</Text>
                    </Text>
                  </View>

                  <View style={{ width: '48.5%', backgroundColor: '#0f172a', borderWidth: 1, borderColor: '#1e293b', borderRadius: 12, padding: 10 }}>
                    <Text style={{ color: '#94a3b8', fontSize: 10, fontWeight: '700', textTransform: 'uppercase' }}>Tổng Thùng / Kg</Text>
                    <Text style={{ color: '#38bdf8', fontSize: 20, fontWeight: '900', marginTop: 2 }}>
                      {palletHistoryStats.totalBoxes.toLocaleString('vi-VN')} <Text style={{ fontSize: 12, color: '#94a3b8' }}>thùng</Text>
                    </Text>
                    <Text style={{ color: '#34d399', fontSize: 11, fontWeight: '800', marginTop: 2 }}>
                      {palletHistoryStats.totalWeight.toLocaleString('vi-VN')} Kg
                    </Text>
                  </View>

                  <View style={{ width: '48.5%', backgroundColor: '#0f172a', borderWidth: 1, borderColor: '#1e293b', borderRadius: 12, padding: 10 }}>
                    <Text style={{ color: '#94a3b8', fontSize: 10, fontWeight: '700', textTransform: 'uppercase' }}>Số loại sản phẩm</Text>
                    <Text style={{ color: '#fbbf24', fontSize: 22, fontWeight: '900', marginTop: 2 }}>
                      {palletHistoryStats.byProduct.length}
                    </Text>
                    <Text style={{ color: '#64748b', fontSize: 10, marginTop: 2 }}>Mặt hàng khác nhau</Text>
                  </View>

                  <View style={{ width: '48.5%', backgroundColor: '#0f172a', borderWidth: 1, borderColor: '#1e293b', borderRadius: 12, padding: 10 }}>
                    <Text style={{ color: '#94a3b8', fontSize: 10, fontWeight: '700', textTransform: 'uppercase' }}>Nhân viên tạo</Text>
                    <Text style={{ color: '#a78bfa', fontSize: 22, fontWeight: '900', marginTop: 2 }}>
                      {palletHistoryStats.byCreator.length}
                    </Text>
                    <Text style={{ color: '#64748b', fontSize: 10, marginTop: 2 }}>Người đã gửi Pallet</Text>
                  </View>
                </View>

                {/* Thống kê theo Nhân viên */}
                <View style={{ backgroundColor: '#0f172a', borderWidth: 1, borderColor: '#1e293b', borderRadius: 12, padding: 12, marginBottom: 12 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                    <Ionicons name="people" size={15} color="#a78bfa" />
                    <Text style={{ color: '#f8fafc', fontSize: 13, fontWeight: '800' }}>
                      Ai tạo bao nhiêu ({palletHistoryStats.byCreator.length} NV)
                    </Text>
                  </View>
                  {palletHistoryStats.byCreator.map((c) => {
                    const pct = Math.round((c.pallets / Math.max(1, palletHistoryStats.totalPallets)) * 100);
                    const isMine =
                      (currentUserId && c.userId === currentUserId) ||
                      (currentUserName && c.name === currentUserName);
                    return (
                      <TouchableOpacity
                        key={c.name}
                        activeOpacity={0.75}
                        onPress={() => {
                          setHistoryCreatorFilter(c.name);
                          setShowHistoryStats(false);
                        }}
                        style={{
                          paddingVertical: 8,
                          borderTopWidth: 1,
                          borderTopColor: '#1e293b',
                        }}
                      >
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                            <Ionicons name="person-circle-outline" size={15} color={isMine ? '#34d399' : '#38bdf8'} />
                            <Text style={{ color: '#f8fafc', fontSize: 12, fontWeight: '800' }} numberOfLines={1}>
                              {c.name}
                            </Text>
                            {isMine && (
                              <View style={{ backgroundColor: '#064e3b', paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4 }}>
                                <Text style={{ color: '#34d399', fontSize: 9, fontWeight: '800' }}>Tôi</Text>
                              </View>
                            )}
                          </View>
                          <Text style={{ color: '#38bdf8', fontSize: 12, fontWeight: '900' }}>
                            {c.pallets} Pallet ({pct}%)
                          </Text>
                        </View>
                        <View style={{ height: 5, backgroundColor: '#1e293b', borderRadius: 99, overflow: 'hidden', marginBottom: 4 }}>
                          <View style={{ width: `${pct}%`, height: '100%', backgroundColor: isMine ? '#10b981' : '#6366f1', borderRadius: 99 }} />
                        </View>
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                          <Text style={{ color: '#94a3b8', fontSize: 10 }}>
                            {c.boxes.toLocaleString('vi-VN')} thùng · {c.weight.toLocaleString('vi-VN')} Kg
                          </Text>
                          <Text style={{ color: '#94a3b8', fontSize: 10 }}>
                            <Text style={{ color: '#34d399' }}>{c.approved} duyệt</Text>
                            {' / '}
                            <Text style={{ color: '#f59e0b' }}>{c.pending} chờ</Text>
                          </Text>
                        </View>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                {/* Thống kê theo Sản phẩm */}
                <View style={{ backgroundColor: '#0f172a', borderWidth: 1, borderColor: '#1e293b', borderRadius: 12, padding: 12, marginBottom: 12 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                    <Ionicons name="cube" size={15} color="#fbbf24" />
                    <Text style={{ color: '#f8fafc', fontSize: 13, fontWeight: '800' }}>
                      Theo sản phẩm ({palletHistoryStats.byProduct.length} loại)
                    </Text>
                  </View>
                  {palletHistoryStats.byProduct.map((p) => {
                    const pct = Math.round((p.pallets / Math.max(1, palletHistoryStats.totalPallets)) * 100);
                    return (
                      <View
                        key={p.name}
                        style={{
                          paddingVertical: 8,
                          borderTopWidth: 1,
                          borderTopColor: '#1e293b',
                        }}
                      >
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 4 }}>
                          <Text style={{ color: '#e2e8f0', fontSize: 12, fontWeight: '700', flex: 1 }}>
                            {p.name}
                          </Text>
                          <Text style={{ color: '#fbbf24', fontSize: 12, fontWeight: '900' }}>
                            {p.pallets} PL ({pct}%)
                          </Text>
                        </View>
                        <View style={{ height: 5, backgroundColor: '#1e293b', borderRadius: 99, overflow: 'hidden', marginBottom: 4 }}>
                          <View style={{ width: `${pct}%`, height: '100%', backgroundColor: '#f59e0b', borderRadius: 99 }} />
                        </View>
                        <Text style={{ color: '#94a3b8', fontSize: 10 }}>
                          {p.boxes.toLocaleString('vi-VN')} thùng · {p.weight.toLocaleString('vi-VN')} Kg
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {/* Thống kê theo Thiết bị gửi */}
                {palletHistoryStats.byDevice.length > 0 && (
                  <View style={{ backgroundColor: '#0f172a', borderWidth: 1, borderColor: '#1e293b', borderRadius: 12, padding: 12, marginBottom: 8 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                      <Ionicons name="phone-portrait-outline" size={14} color="#38bdf8" />
                      <Text style={{ color: '#f8fafc', fontSize: 12, fontWeight: '800' }}>
                        Theo nguồn / thiết bị
                      </Text>
                    </View>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                      {palletHistoryStats.byDevice.map((d) => (
                        <View
                          key={d.name}
                          style={{
                            backgroundColor: '#1e293b',
                            borderRadius: 8,
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                          }}
                        >
                          <Text style={{ color: '#e2e8f0', fontSize: 11, fontWeight: '800' }}>{d.name}</Text>
                          <Text style={{ color: '#94a3b8', fontSize: 10 }}>
                            {d.pallets} PL · {d.boxes} thùng
                          </Text>
                        </View>
                      ))}
                    </View>
                  </View>
                )}
              </ScrollView>
            ) : (
              /* ── DANH SÁCH CHI TIẾT PALLET ── */
              <ScrollView showsVerticalScrollIndicator={false} style={{ flex: 1 }}>
                {filteredPalletHistory.map((item) => {
                  const isApproved = !!item.lot_id;
                  const isMine =
                    (currentUserId && item.created_by === currentUserId) ||
                    (currentUserName && item.created_by_name === currentUserName);

                  return (
                    <View key={`${item.pallet_stt}-${item.created_at}`} style={styles.queueItemCard}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <Text style={styles.queueItemStt}>STT: {item.pallet_stt}</Text>
                            <Text style={{ color: '#94a3b8', fontSize: 11, fontWeight: '600' }}>
                              {item.box_count} thùng • {item.total_weight} Kg
                            </Text>
                          </View>

                          {item.pallet_tag ? (
                            <View style={{ flexDirection: 'row', marginTop: 4 }}>
                              <View style={styles.queueTagBadge}>
                                <Text style={styles.queueTagText}>{item.pallet_tag}</Text>
                              </View>
                            </View>
                          ) : null}

                          {item.product_name ? (
                            <Text style={[styles.queueItemProd, { marginTop: 4 }]} numberOfLines={2}>
                              {item.product_name}
                            </Text>
                          ) : null}

                          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                              <Ionicons name="person-circle-outline" size={13} color={isMine ? '#34d399' : '#38bdf8'} />
                              <Text style={{ color: isMine ? '#6ee7b7' : '#bae6fd', fontSize: 11, fontWeight: '700' }}>
                                {item.created_by_name}
                              </Text>
                            </View>
                            {isMine && (
                              <View style={{ backgroundColor: '#064e3b', paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4 }}>
                                <Text style={{ color: '#34d399', fontSize: 9, fontWeight: '800' }}>Tôi</Text>
                              </View>
                            )}
                            {item.device_platform ? (
                              <View style={{ backgroundColor: '#1e293b', paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4 }}>
                                <Text style={{ color: '#94a3b8', fontSize: 9, fontWeight: '600' }}>{item.device_platform}</Text>
                              </View>
                            ) : null}
                            <Text style={{ color: '#64748b', fontSize: 10 }}>
                              • {new Date(item.created_at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}{' '}
                              {new Date(item.created_at).toLocaleDateString('vi-VN')}
                            </Text>
                          </View>
                        </View>

                        <View style={{ alignItems: 'flex-end', gap: 3 }}>
                          {isApproved ? (
                            <View style={[styles.queueStatusBadge, { backgroundColor: '#064e3b' }]}>
                              <Ionicons name="checkmark-circle" size={12} color="#34d399" />
                              <Text style={[styles.queueStatusText, { color: '#34d399' }]}>Đã duyệt</Text>
                            </View>
                          ) : (
                            <View style={[styles.queueStatusBadge, { backgroundColor: '#451a03' }]}>
                              <Ionicons name="time" size={12} color="#f59e0b" />
                              <Text style={[styles.queueStatusText, { color: '#f59e0b' }]}>Chờ duyệt</Text>
                            </View>
                          )}
                          {item.lot_code ? (
                            <Text style={{ color: '#64748b', fontSize: 9, fontWeight: '700' }}>
                              {item.lot_code}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                    </View>
                  );
                })}
              </ScrollView>
            )}

            <View style={[styles.modalActions, { justifyContent: 'flex-end', marginTop: 10 }]}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                onPress={() => setIsQueueHistoryModal(false)}
              >
                <Text style={styles.modalCancelText}>Đóng</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <CalendarPickerModal
        visible={isHistoryCalendarOpen}
        onClose={() => setIsHistoryCalendarOpen(false)}
        selectedDates={historySelectedDates}
        availableDateKeys={historyAvailableDateKeys}
        title="Chọn ngày xem Lịch Sử Tạo Pallet"
        isMultiSelect={true}
        onConfirm={(dates) => {
          setIsHistoryCalendarOpen(false);
          setHistorySelectedDates(dates);
          if (dates.length > 0) {
            setHistoryDaysFilter(0);
            loadPalletHistory(0);
          } else {
            loadPalletHistory(historyDaysFilter);
          }
        }}
      />
    </View>
  );
}

const getStampStyles = (isDark: boolean) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: isDark ? '#0f172a' : '#ffffff',
  },
  centerContainer: {
    flex: 1,
    backgroundColor: isDark ? '#0f172a' : '#ffffff',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  permissionTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: isDark ? '#f8fafc' : '#0f172a',
    marginTop: 16,
    marginBottom: 8,
  },
  permissionText: {
    fontSize: 14,
    color: isDark ? '#94a3b8' : '#64748b',
    textAlign: 'center',
    marginBottom: 20,
  },
  primaryBtn: {
    backgroundColor: '#059669',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 12,
  },
  primaryBtnText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 14,
  },

  // Top Bar
  topBar: {
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.95)' : '#ffffff',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: isDark ? '#1e293b' : '#e2e8f0',
    ...(isDark ? {} : {
      shadowColor: '#059669',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.06,
      shadowRadius: 4,
      elevation: 2,
    }),
  },
  palletInfoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  palletBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: isDark ? '#1e293b' : '#f0fdf4',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#a7f3d0',
  },
  palletBadgeLabel: {
    fontSize: 10,
    fontWeight: '800',
    color: isDark ? '#fbbf24' : '#15803d',
    marginLeft: 4,
    marginRight: 6,
  },
  palletCodeText: {
    fontSize: 13,
    fontWeight: '700',
    color: isDark ? '#f8fafc' : '#0f172a',
  },
  topActionBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconButton: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: isDark ? '#1e293b' : '#f0fdf4',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#bbf7d0',
  },
  iconButtonActive: {
    backgroundColor: isDark ? '#854d0e' : '#dcfce7',
    borderColor: isDark ? '#fbbf24' : '#10b981',
  },

  // Progress Bar
  progressContainer: {
    marginTop: 8,
  },
  progressHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  resetButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: isDark ? 'rgba(239, 68, 68, 0.15)' : '#fee2e2',
    borderWidth: 1,
    borderColor: isDark ? '#ef4444' : '#fca5a5',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    marginLeft: 8,
    gap: 3,
  },
  resetButtonText: {
    color: '#ef4444',
    fontSize: 11,
    fontWeight: '700',
  },
  progressText: {
    fontSize: 12,
    color: isDark ? '#94a3b8' : '#475569',
  },
  progressHighlight: {
    color: isDark ? '#fbbf24' : '#059669',
    fontWeight: '700',
  },
  weightText: {
    fontSize: 12,
    color: isDark ? '#94a3b8' : '#475569',
  },
  progressBarBg: {
    height: 6,
    backgroundColor: isDark ? '#1e293b' : '#e2e8f0',
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressBarFill: {
    height: '100%',
    backgroundColor: isDark ? '#fbbf24' : '#10b981',
  },
  progressBarFull: {
    backgroundColor: '#059669',
  },

  // Camera Wrapper & Reticle
  cameraWrapper: {
    flex: 1,
    position: 'relative',
    overflow: 'hidden',
  },
  reticleContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  reticleHeaderBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 255, 255, 0.92)',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 20,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: isDark ? 'rgba(251, 191, 36, 0.4)' : '#86efac',
  },
  reticleGuideText: {
    color: isDark ? '#f8fafc' : '#065f46',
    fontSize: 12,
    fontWeight: '700',
  },
  stampTargetFrame: {
    width: '90%',
    height: 140,
    borderRadius: 16,
    borderWidth: 1.5,
    borderColor: isDark ? 'rgba(251, 191, 36, 0.6)' : '#10b981',
    backgroundColor: isDark ? 'rgba(251, 191, 36, 0.04)' : 'rgba(16, 185, 129, 0.05)',
    justifyContent: 'center',
    paddingHorizontal: 16,
    position: 'relative',
  },
  stampTargetFrameScanning: {
    borderColor: '#10b981',
    backgroundColor: 'rgba(16, 185, 129, 0.12)',
  },
  corner: {
    position: 'absolute',
    width: 20,
    height: 20,
    borderColor: isDark ? '#fbbf24' : '#10b981',
  },
  tl: { top: -2, left: -2, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 12 },
  tr: { top: -2, right: -2, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 12 },
  bl: { bottom: -2, left: -2, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 12 },
  br: { bottom: -2, right: -2, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 12 },

  lineGuideRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  lineGuideTag: {
    fontSize: 10,
    fontWeight: '800',
    color: isDark ? '#fbbf24' : '#059669',
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.8)' : '#ffffff',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    marginRight: 8,
  },
  lineGuideDash: {
    flex: 1,
    height: 1,
    backgroundColor: isDark ? 'rgba(251, 191, 36, 0.3)' : 'rgba(16, 185, 129, 0.4)',
    marginRight: 8,
  },
  lineGuideExample: {
    fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    color: '#ffffff',
    fontWeight: '600',
    textShadowColor: 'rgba(0, 0, 0, 0.75)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 2,
  },
  reticleHintSub: {
    color: '#ffffff',
    fontSize: 11,
    marginTop: 14,
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.75)' : 'rgba(5, 150, 105, 0.85)',
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
  },

  // Banner
  bannerContainer: {
    position: 'absolute',
    top: 20,
    left: 20,
    right: 20,
    backgroundColor: '#059669',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 6,
    elevation: 6,
  },
  bannerText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 13,
  },

  // Scanning Overlay
  scanningOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.7)' : 'rgba(255, 255, 255, 0.85)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  scanningText: {
    color: isDark ? '#fbbf24' : '#059669',
    fontSize: 14,
    fontWeight: '700',
    marginTop: 12,
  },

  // Bottom Controls
  bottomControls: {
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.95)' : '#ffffff',
    paddingVertical: 16,
    paddingHorizontal: 24,
    borderTopWidth: 1,
    borderTopColor: isDark ? '#1e293b' : '#e2e8f0',
  },
  triggerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
  },
  btnManualInput: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 70,
  },
  btnHistory: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 70,
  },
  btnManualText: {
    fontSize: 11,
    fontWeight: '600',
    color: isDark ? '#94a3b8' : '#059669',
    marginTop: 4,
  },
  shutterBtn: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: isDark ? 'rgba(251, 191, 36, 0.3)' : 'rgba(16, 185, 129, 0.2)',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 2,
    borderColor: isDark ? '#fbbf24' : '#10b981',
  },
  shutterBtnDisabled: {
    opacity: 0.5,
  },
  shutterInner: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: isDark ? '#fbbf24' : '#059669',
    justifyContent: 'center',
    alignItems: 'center',
  },

  // Modals
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  confirmStampCard: {
    width: '100%',
    backgroundColor: isDark ? '#1e293b' : '#ffffff',
    borderRadius: 20,
    padding: 20,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#e2e8f0',
  },
  confirmHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: isDark ? '#334155' : '#e2e8f0',
  },
  confirmTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  confirmTitle: {
    color: '#059669',
    fontWeight: '800',
    fontSize: 14,
    letterSpacing: 0.5,
  },
  stampResultBox: {
    marginVertical: 14,
    backgroundColor: isDark ? '#0f172a' : '#f8fafc',
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#e2e8f0',
  },
  stampResultLine: {},
  stampLineLabel: {
    color: isDark ? '#94a3b8' : '#475569',
    fontSize: 10,
    fontWeight: '800',
    marginBottom: 4,
  },
  stampLineInput: {
    backgroundColor: isDark ? '#1e293b' : '#ffffff',
    color: isDark ? '#fbbf24' : '#047857',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 16,
    fontWeight: '800',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: isDark ? '#475569' : '#cbd5e1',
  },
  stampCharCount: {
    color: '#64748b',
    fontSize: 10,
    textAlign: 'right',
    marginTop: 2,
  },
  weightInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
    backgroundColor: isDark ? '#0f172a' : '#f8fafc',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#e2e8f0',
  },
  weightLabel: {
    color: isDark ? '#e2e8f0' : '#334155',
    fontSize: 13,
    fontWeight: '600',
  },
  weightInput: {
    backgroundColor: isDark ? '#1e293b' : '#ffffff',
    color: isDark ? '#f8fafc' : '#0f172a',
    fontSize: 15,
    fontWeight: '700',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
    width: 80,
    textAlign: 'center',
    borderWidth: 1,
    borderColor: isDark ? '#475569' : '#cbd5e1',
  },
  confirmActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  btnRescan: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 12,
    backgroundColor: isDark ? '#334155' : '#f1f5f9',
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#cbd5e1',
  },
  btnRescanText: {
    color: isDark ? '#e2e8f0' : '#475569',
    fontWeight: '700',
    fontSize: 13,
  },
  btnConfirmSave: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: '#059669',
  },
  btnConfirmSaveText: {
    color: '#ffffff',
    fontWeight: '800',
    fontSize: 13,
  },

  modalCard: {
    width: '100%',
    backgroundColor: isDark ? '#1e293b' : '#ffffff',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#e2e8f0',
    ...(isDark ? {} : {
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.12,
      shadowRadius: 12,
      elevation: 5,
    }),
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  modalTitle: {
    color: isDark ? '#f8fafc' : '#0f172a',
    fontWeight: '800',
    fontSize: 16,
  },
  inputLabel: {
    color: isDark ? '#94a3b8' : '#334155',
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 3,
    marginTop: 4,
  },
  textInput: {
    backgroundColor: isDark ? '#0f172a' : '#ffffff',
    color: isDark ? '#f8fafc' : '#0f172a',
    fontSize: 14,
    fontWeight: '600',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#cbd5e1',
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 12,
    marginTop: 20,
  },
  modalCancelBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: isDark ? '#334155' : '#f1f5f9',
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#cbd5e1',
  },
  modalCancelText: {
    color: isDark ? '#94a3b8' : '#475569',
    fontWeight: '600',
    fontSize: 13,
  },
  modalSaveBtn: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: isDark ? '#fbbf24' : '#059669',
  },
  modalSaveText: {
    color: isDark ? '#0f172a' : '#ffffff',
    fontWeight: '800',
    fontSize: 13,
  },

  // Clone & Bulk styles
  quickStampCloneBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: isDark ? 'rgba(251, 191, 36, 0.15)' : '#f0fdf4',
    borderWidth: 1,
    borderColor: isDark ? 'rgba(251, 191, 36, 0.5)' : '#86efac',
    borderRadius: 10,
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  quickStampCloneText: {
    flex: 1,
    color: isDark ? '#fbbf24' : '#047857',
    fontSize: 12,
    fontWeight: '700',
  },
  countInputRow: {
    marginBottom: 14,
  },
  countInput: {
    backgroundColor: isDark ? '#0f172a' : '#ffffff',
    color: isDark ? '#f8fafc' : '#0f172a',
    fontSize: 16,
    fontWeight: '700',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#cbd5e1',
  },
  countInputBulk: {
    borderColor: isDark ? '#fbbf24' : '#059669',
    color: isDark ? '#fbbf24' : '#059669',
  },
  bulkNoticeTag: {
    fontSize: 11,
    color: isDark ? '#fbbf24' : '#059669',
    fontWeight: '700',
  },
  quickChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 8,
  },
  quickChip: {
    backgroundColor: isDark ? '#1e293b' : '#f8fafc',
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#e2e8f0',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
  },
  quickChipActive: {
    backgroundColor: isDark ? '#854d0e' : '#dcfce7',
    borderColor: isDark ? '#fbbf24' : '#10b981',
  },
  quickChipText: {
    color: isDark ? '#94a3b8' : '#64748b',
    fontSize: 11,
    fontWeight: '700',
  },
  quickChipActiveText: {
    color: isDark ? '#fbbf24' : '#047857',
    fontWeight: '800',
  },
  sampleBoxCard: {
    backgroundColor: isDark ? '#0f172a' : '#f8fafc',
    borderRadius: 10,
    padding: 10,
    marginBottom: 12,
    borderLeftWidth: 3,
    borderLeftColor: isDark ? '#fbbf24' : '#059669',
    borderWidth: 1,
    borderColor: isDark ? '#1e293b' : '#e2e8f0',
  },
  sampleBoxTitle: {
    color: isDark ? '#f8fafc' : '#0f172a',
    fontSize: 13,
    fontWeight: '700',
  },
  sampleBoxSub: {
    color: isDark ? '#94a3b8' : '#64748b',
    fontSize: 11,
    marginTop: 2,
  },
  sampleBoxMeta: {
    color: isDark ? '#cbd5e1' : '#475569',
    fontSize: 10,
    marginTop: 4,
  },
  cameraTogglePill: {
    position: 'absolute',
    top: 12,
    right: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.85)' : '#ffffff',
    borderWidth: 1,
    borderColor: isDark ? 'rgba(248, 113, 113, 0.45)' : '#fca5a5',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
  },
  cameraTogglePillText: {
    color: isDark ? '#fecaca' : '#dc2626',
    fontSize: 11,
    fontWeight: '700',
  },
  cameraPausedContainer: {
    flex: 1,
    backgroundColor: isDark ? '#0b1220' : '#ffffff',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 28,
  },
  cameraPausedIconCircle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: isDark ? '#1e293b' : '#f0fdf4',
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#bbf7d0',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 14,
  },
  cameraPausedTitle: {
    color: isDark ? '#f8fafc' : '#0f172a',
    fontSize: 16,
    fontWeight: '800',
    marginBottom: 6,
  },
  cameraPausedSub: {
    color: isDark ? '#94a3b8' : '#64748b',
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 18,
    marginBottom: 18,
  },
  cameraEnableBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: isDark ? '#fbbf24' : '#059669',
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: 12,
  },
  cameraEnableBtnText: {
    color: isDark ? '#0f172a' : '#ffffff',
    fontSize: 14,
    fontWeight: '800',
  },
  noPalletTipBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: isDark ? 'rgba(56, 189, 248, 0.1)' : '#f0fdf4',
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: isDark ? 'rgba(56, 189, 248, 0.25)' : '#86efac',
  },
  noPalletTipText: {
    color: isDark ? '#38bdf8' : '#166534',
    fontSize: 12,
    fontWeight: '600',
    flex: 1,
  },
  volumeBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    marginTop: 8,
    marginBottom: 6,
    gap: 8,
  },
  volumeKeyHintBadge: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: isDark ? 'rgba(56, 189, 248, 0.12)' : '#ecfdf5',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: isDark ? 'rgba(56, 189, 248, 0.3)' : '#a7f3d0',
    gap: 6,
  },
  volumeKeyHintText: {
    color: isDark ? '#38bdf8' : '#047857',
    fontSize: 11,
    fontWeight: '700',
  },
  torchBtn: {
    padding: 7,
    borderRadius: 8,
    backgroundColor: isDark ? '#1e293b' : '#ffffff',
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#a7f3d0',
  },
  compactCameraBox: {
    height: 220,
    marginHorizontal: 16,
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: '#000',
    position: 'relative',
    borderWidth: 1.5,
    borderColor: isDark ? '#334155' : '#86efac',
    ...(isDark ? {} : {
      shadowColor: '#059669',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.1,
      shadowRadius: 6,
      elevation: 3,
    }),
  },
  noPalletOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: isDark ? 'rgba(9, 13, 22, 0.92)' : '#ffffff',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  noPalletOverlayTitle: {
    color: isDark ? '#ffffff' : '#0f172a',
    fontSize: 16,
    fontWeight: '800',
    marginTop: 8,
  },
  noPalletOverlaySub: {
    color: isDark ? '#94a3b8' : '#64748b',
    fontSize: 12,
    textAlign: 'center',
    marginTop: 4,
    marginBottom: 14,
    paddingHorizontal: 10,
  },
  selectPalletOverlayBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: isDark ? '#10b981' : '#059669',
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: 8,
    shadowColor: '#059669',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
    elevation: 3,
  },
  selectPalletOverlayBtnText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 13,
  },
  compactReticleContainer: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 14,
  },
  compactStampFrame: {
    width: '92%',
    height: 110,
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.35)' : 'rgba(255, 255, 255, 0.25)',
    borderRadius: 10,
    justifyContent: 'center',
    paddingHorizontal: 14,
    position: 'relative',
  },
  compactHintText: {
    marginTop: 8,
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '700',
    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.75)' : 'rgba(5, 150, 105, 0.85)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  actionRow: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 12,
    marginTop: 8,
    marginBottom: 8,
  },
  captureActionBtn: {
    flex: 1.15,
    backgroundColor: '#059669',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 10,
    paddingHorizontal: 4,
    borderRadius: 8,
    shadowColor: '#059669',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 3,
    elevation: 2,
  },
  captureActionText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 12,
  },
  manualActionBtn: {
    flex: 1,
    backgroundColor: isDark ? '#0f2942' : '#059669',
    borderWidth: isDark ? 1.5 : 0,
    borderColor: isDark ? '#0284c7' : '#059669',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingVertical: 10,
    paddingHorizontal: 3,
    borderRadius: 8,
  },
  manualActionText: {
    color: isDark ? '#38bdf8' : '#ffffff',
    fontWeight: '700',
    fontSize: 11,
  },
  completeActionBtn: {
    flex: 1,
    backgroundColor: isDark ? '#7c3aed' : '#047857',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingVertical: 10,
    paddingHorizontal: 2,
    borderRadius: 8,
  },
  completeActionText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 11,
  },
  listHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  listHeaderTitle: {
    color: isDark ? '#94a3b8' : '#065f46',
    fontSize: 12,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  seeAllText: {
    color: isDark ? '#38bdf8' : '#059669',
    fontSize: 12,
    fontWeight: '700',
  },
  boxList: {
    flex: 1,
    paddingHorizontal: 16,
    backgroundColor: isDark ? 'transparent' : '#ffffff',
  },
  emptyBox: {
    alignItems: 'center',
    paddingVertical: 24,
  },
  emptyText: {
    color: isDark ? '#e2e8f0' : '#0f172a',
    fontSize: 14,
    fontWeight: '700',
    marginTop: 8,
  },
  emptySubText: {
    color: isDark ? '#64748b' : '#64748b',
    fontSize: 12,
    marginTop: 4,
    textAlign: 'center',
  },
  stampBoxCard: {
    backgroundColor: isDark ? '#131b2e' : '#ffffff',
    borderRadius: 10,
    padding: 10,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: isDark ? '#1e293b' : '#e2e8f0',
    ...(isDark ? {} : {
      shadowColor: '#059669',
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.05,
      shadowRadius: 3,
      elevation: 1,
    }),
  },
  stampBoxHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stampBoxIndexBadge: {
    backgroundColor: isDark ? '#854d0e' : '#dcfce7',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  stampBoxIndexText: {
    color: isDark ? '#fbbf24' : '#15803d',
    fontSize: 11,
    fontWeight: '800',
  },
  stampBoxCodeText: {
    flex: 1,
    color: isDark ? '#e2e8f0' : '#0f172a',
    fontSize: 12,
    fontWeight: '700',
  },
  stampBoxWeightBadge: {
    backgroundColor: isDark ? '#064e3b' : '#ecfdf5',
    borderWidth: 1,
    borderColor: isDark ? '#064e3b' : '#a7f3d0',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  stampBoxWeightText: {
    color: isDark ? '#34d399' : '#047857',
    fontSize: 11,
    fontWeight: '700',
  },
  stampBoxTitle: {
    color: isDark ? '#f8fafc' : '#0f172a',
    fontSize: 13,
    fontWeight: '600',
    marginTop: 5,
  },
  stampBoxSub: {
    color: isDark ? '#94a3b8' : '#64748b',
    fontSize: 11,
    marginTop: 2,
  },
  uploadActionBtn: {
    flex: 1,
    backgroundColor: isDark ? '#3b0764' : '#059669',
    borderWidth: isDark ? 1.5 : 0,
    borderColor: isDark ? '#9333ea' : '#059669',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingVertical: 10,
    paddingHorizontal: 3,
    borderRadius: 8,
  },
  uploadActionText: {
    color: isDark ? '#f3e8ff' : '#ffffff',
    fontWeight: '700',
    fontSize: 11,
  },
  aiSendActionBtn: {
    flex: 1,
    backgroundColor: isDark ? '#4338ca' : '#059669',
    borderWidth: isDark ? 1.5 : 0,
    borderColor: isDark ? '#6366f1' : '#059669',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingVertical: 10,
    paddingHorizontal: 3,
    borderRadius: 8,
  },
  aiSendActionText: {
    color: '#ffffff',
    fontWeight: '800',
    fontSize: 11,
  },
  sendPreviewContainer: {
    width: '100%',
    height: 180,
    backgroundColor: isDark ? '#020617' : '#f8fafc',
    borderRadius: 12,
    overflow: 'hidden',
    position: 'relative',
    marginBottom: 12,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#e2e8f0',
  },
  sendPreviewImage: {
    width: '100%',
    height: '100%',
  },
  driveBadgeOverlay: {
    position: 'absolute',
    bottom: 8,
    left: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(5, 150, 105, 0.9)',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  driveBadgeText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '700',
  },
  sendPalletInfoBox: {
    backgroundColor: isDark ? '#1e293b' : '#f0fdf4',
    padding: 10,
    borderRadius: 10,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#bbf7d0',
  },
  sendPalletLabel: {
    color: isDark ? '#94a3b8' : '#15803d',
    fontSize: 11,
    fontWeight: '600',
  },
  sendPalletCode: {
    color: isDark ? '#38bdf8' : '#059669',
    fontSize: 16,
    fontWeight: '900',
    marginTop: 2,
  },
  sendPalletSub: {
    color: isDark ? '#fbbf24' : '#047857',
    fontSize: 11,
    marginTop: 2,
    fontWeight: '700',
  },
  sendExplainBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    backgroundColor: isDark ? 'rgba(56, 189, 248, 0.1)' : '#ecfdf5',
    padding: 10,
    borderRadius: 10,
    marginTop: 10,
    borderWidth: 1,
    borderColor: isDark ? 'rgba(56, 189, 248, 0.25)' : '#a7f3d0',
  },
  sendExplainText: {
    flex: 1,
    color: isDark ? '#bae6fd' : '#065f46',
    fontSize: 11,
    lineHeight: 16,
  },
  modalSendWebBtn: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#059669',
  },
  modalSendWebText: {
    color: '#ffffff',
    fontWeight: '800',
    fontSize: 13,
  },
  queueItemCard: {
    backgroundColor: isDark ? '#1e293b' : '#ffffff',
    padding: 10,
    borderRadius: 10,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: isDark ? '#334155' : '#e2e8f0',
  },
  queueItemStt: {
    color: isDark ? '#f8fafc' : '#0f172a',
    fontSize: 13,
    fontWeight: '800',
  },
  queueTagBadge: {
    backgroundColor: '#ea580c',
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
  },
  queueTagText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '800',
  },
  queueItemProd: {
    color: isDark ? '#cbd5e1' : '#334155',
    fontSize: 11,
    marginTop: 2,
    fontWeight: '600',
  },
  queueStatusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
  },
  queueStatusText: {
    fontSize: 10,
    fontWeight: '800',
  },
});
const baseStyles = getStampStyles(true);
const styles = StyleSheet.create(baseStyles as any);
