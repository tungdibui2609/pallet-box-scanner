import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Linking,
  Modal,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  Vibration,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { ModalNavBarSpacer } from '../components/common/ModalNavBarSpacer';
import {
  DEFAULT_DOCUMENT_TYPES,
  DEFAULT_NAPS2_PAGE_SIZES,
  DEFAULT_WEB_APP_URL,
  DocumentScanSettings,
  Naps2Page,
  Naps2StatusResponse,
  ScanSystemOption,
  getDocumentScanSettings,
  getDocumentScanWebUrl,
  listAvailableScanSystems,
  loadAutoSendToInbox,
  loadScanOptionPrefs,
  saveAutoSendToInbox,
  saveScanOptionPrefs,
  setDocumentScanWebUrl,
} from '../services/documentScanService';

interface DocumentScanScreenProps {
  isActive?: boolean;
}

// Thông số NAPS2 tối ưu mặc định giống /document-scanner
const OPTIMAL_SCAN_DEFAULTS = {
  source: 'profile' as const,
  pageSize: 'profile',
  dpi: '200' as const,
  bitDepth: 'color' as const,
  deskew: true,
};

const QUALITY_PRESETS = [
  {
    id: 'standard',
    label: 'Chuẩn nét (Khuyên dùng)',
    desc: '200 DPI · Màu · Tự căn thẳng',
    dpi: '200' as const,
    bitDepth: 'color' as const,
    deskew: true,
  },
  {
    id: 'high',
    label: 'Siêu nét (Chữ nhỏ)',
    desc: '300 DPI · Màu · Tự căn thẳng',
    dpi: '300' as const,
    bitDepth: 'color' as const,
    deskew: true,
  },
  {
    id: 'fast',
    label: 'Quét nhanh (Nhẹ)',
    desc: '150 DPI · Thang xám · Tự căn thẳng',
    dpi: '150' as const,
    bitDepth: 'gray' as const,
    deskew: true,
  },
];

export default function DocumentScanScreen({ isActive = true }: DocumentScanScreenProps) {
  const { user } = useAuth();
  const { colors } = useTheme();

  const [systemCode, setSystemCode] = useState<string>('KHO_DONG_LANH');
  const [availableSystems, setAvailableSystems] = useState<ScanSystemOption[]>([]);
  const [webUrl, setWebUrl] = useState<string>(DEFAULT_WEB_APP_URL);
  const [showSettings, setShowSettings] = useState(false);

  const [settings, setSettings] = useState<DocumentScanSettings>({
    system_code: 'KHO_DONG_LANH',
    naps2_server_url: 'http://127.0.0.1:3456',
    webhook_url: '',
    root_folder_name: 'WMS_TaiLieu_Scan',
    auto_upload_drive: true,
    document_types: [...DEFAULT_DOCUMENT_TYPES],
  });

  // NAPS2 state
  const [naps2Status, setNaps2Status] = useState<Naps2StatusResponse | null>(null);
  const [naps2Online, setNaps2Online] = useState(false);
  const [pages, setPages] = useState<Naps2Page[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [scanSeconds, setScanSeconds] = useState(0);
  const scanTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Phòng chờ ảnh
  const [inboxImageCount, setInboxImageCount] = useState<number>(0);
  const [sendingToInbox, setSendingToInbox] = useState(false);
  const [autoSendToInbox, setAutoSendToInbox] = useState<boolean>(false);

  // Thông số NAPS2 cài sẵn tối ưu
  const [selectedProfile, setSelectedProfile] = useState('');
  const [source, setSource] = useState<'profile' | 'glass' | 'feeder' | 'duplex'>(
    OPTIMAL_SCAN_DEFAULTS.source
  );
  const [pageSize, setPageSize] = useState<string>(OPTIMAL_SCAN_DEFAULTS.pageSize);
  const [dpi, setDpi] = useState<'profile' | '150' | '200' | '300'>(OPTIMAL_SCAN_DEFAULTS.dpi);
  const [bitDepth, setBitDepth] = useState<'profile' | 'color' | 'gray' | 'bw'>(
    OPTIMAL_SCAN_DEFAULTS.bitDepth
  );
  const [deskew, setDeskew] = useState<boolean>(OPTIMAL_SCAN_DEFAULTS.deskew);
  const [prefsSavedFlash, setPrefsSavedFlash] = useState(false);

  // Banner thông báo
  const [banner, setBanner] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
    linkUrl?: string;
    linkLabel?: string;
  } | null>(null);

  // Lightbox phóng to ảnh vừa quét
  const [lightboxPage, setLightboxPage] = useState<{
    id: string;
    pageNum: number;
    version?: number;
  } | null>(null);

  // Web URL quick config modal
  const [urlModalOpen, setUrlModalOpen] = useState(false);
  const [urlInput, setUrlInput] = useState(DEFAULT_WEB_APP_URL);

  const getPageImageUrl = useCallback(
    (pageId: string, version = 1) =>
      `${webUrl}/api/document-scanner/naps2?endpoint=page-image&systemCode=${encodeURIComponent(
        systemCode
      )}&pageId=${encodeURIComponent(pageId)}&v=${version}`,
    [webUrl, systemCode]
  );

  const fetchInboxCount = useCallback(
    async (baseUrl = webUrl, sys = systemCode) => {
      try {
        const res = await fetch(
          `${baseUrl}/api/document-scanner/inbox-images?systemCode=${encodeURIComponent(sys)}`
        );
        const data = await res.json();
        if (res.ok && Array.isArray(data?.images)) {
          setInboxImageCount(data.images.length);
        }
      } catch {
        // ignore
      }
    },
    [webUrl, systemCode]
  );

  const fetchNaps2Status = useCallback(
    async (baseUrl = webUrl, sys = systemCode) => {
      try {
        const res = await fetch(
          `${baseUrl}/api/document-scanner/naps2?endpoint=status&systemCode=${encodeURIComponent(sys)}`
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || 'Không kết nối được NAPS2');
        setNaps2Status(data);
        setNaps2Online(true);
        setPages(data.pages || []);
        setIsScanning(Boolean(data.scanState?.isScanning));
        if (data.defaultProfile && !selectedProfile) {
          setSelectedProfile(data.defaultProfile);
        } else if (!selectedProfile && data.profiles?.length > 0) {
          setSelectedProfile(data.profiles[0].name);
        }
      } catch {
        setNaps2Online(false);
        setNaps2Status(null);
      }
    },
    [webUrl, systemCode, selectedProfile]
  );

  const applySavedPrefsForSystem = useCallback(async (sys: string) => {
    const [savedPrefs, savedAuto] = await Promise.all([
      loadScanOptionPrefs(sys),
      loadAutoSendToInbox(sys),
    ]);
    setAutoSendToInbox(savedAuto);
    if (savedPrefs) {
      if (savedPrefs.profile !== undefined) setSelectedProfile(savedPrefs.profile);
      setSource(savedPrefs.source || OPTIMAL_SCAN_DEFAULTS.source);
      setPageSize(savedPrefs.pageSize || OPTIMAL_SCAN_DEFAULTS.pageSize);
      setDpi(savedPrefs.dpi && savedPrefs.dpi !== 'profile' ? savedPrefs.dpi : OPTIMAL_SCAN_DEFAULTS.dpi);
      setBitDepth(
        savedPrefs.bitDepth && savedPrefs.bitDepth !== 'profile'
          ? savedPrefs.bitDepth
          : OPTIMAL_SCAN_DEFAULTS.bitDepth
      );
      setDeskew(savedPrefs.deskew !== undefined ? Boolean(savedPrefs.deskew) : OPTIMAL_SCAN_DEFAULTS.deskew);
    } else {
      setSource(OPTIMAL_SCAN_DEFAULTS.source);
      setPageSize(OPTIMAL_SCAN_DEFAULTS.pageSize);
      setDpi(OPTIMAL_SCAN_DEFAULTS.dpi);
      setBitDepth(OPTIMAL_SCAN_DEFAULTS.bitDepth);
      setDeskew(OPTIMAL_SCAN_DEFAULTS.deskew);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    (async () => {
      try {
        const [savedSys, savedWeb, sysList] = await Promise.all([
          AsyncStorage.getItem('config_system_code'),
          getDocumentScanWebUrl(),
          listAvailableScanSystems(user?.company_id || null),
        ]);
        const sys = (savedSys || 'KHO_DONG_LANH').replace(/__solieu$/i, '').trim();
        if (cancelled) return;
        setAvailableSystems(sysList);
        setSystemCode(sys);
        setWebUrl(savedWeb);
        setUrlInput(savedWeb);

        const cfg = await getDocumentScanSettings(sys);
        if (cancelled) return;
        setSettings(cfg);
        await applySavedPrefsForSystem(sys);
        await Promise.all([fetchNaps2Status(savedWeb, sys), fetchInboxCount(savedWeb, sys)]);
      } catch {
        // ignore
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isActive]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    return () => {
      if (scanTimerRef.current) clearInterval(scanTimerRef.current);
    };
  }, []);

  const handleSwitchSystem = async (nextSys: string) => {
    if (!nextSys || nextSys === systemCode) return;
    setSystemCode(nextSys);
    setBanner(null);
    try {
      const cfg = await getDocumentScanSettings(nextSys);
      setSettings(cfg);
      await applySavedPrefsForSystem(nextSys);
      await Promise.all([fetchNaps2Status(webUrl, nextSys), fetchInboxCount(webUrl, nextSys)]);
    } catch {
      // ignore
    }
  };

  const handleToggleAutoSend = async (checked: boolean) => {
    setAutoSendToInbox(checked);
    await saveAutoSendToInbox(systemCode, checked);
  };

  const applyQualityPreset = async (preset: (typeof QUALITY_PRESETS)[number]) => {
    setDpi(preset.dpi);
    setBitDepth(preset.bitDepth);
    setDeskew(preset.deskew);
    await saveScanOptionPrefs(systemCode, {
      profile: selectedProfile,
      source,
      pageSize,
      dpi: preset.dpi,
      bitDepth: preset.bitDepth,
      deskew: preset.deskew,
    });
    Vibration.vibrate(50);
    setBanner({
      type: 'success',
      text: `Đã áp dụng chế độ "${preset.label}" (${preset.desc}).`,
    });
  };

  const handleSaveScanPrefs = async () => {
    await saveScanOptionPrefs(systemCode, {
      profile: selectedProfile,
      source,
      pageSize,
      dpi,
      bitDepth,
      deskew,
    });
    setPrefsSavedFlash(true);
    Vibration.vibrate(60);
    setTimeout(() => setPrefsSavedFlash(false), 2000);
    setBanner({
      type: 'success',
      text: `Đã lưu thông số ảnh scan mặc định cho kho ${systemCode}.`,
    });
  };

  // --- Chuyển ảnh từ NAPS2 sang Phòng chờ ảnh trên Server ---
  const sendPagesToRawImagesInbox = useCallback(
    async (silentIfEmpty = false) => {
      setSendingToInbox(true);
      try {
        const res = await fetch(`${webUrl}/api/document-scanner/inbox-images`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'import_from_naps2',
            systemCode,
            userId: user?.id || null,
            userName: user?.full_name || user?.email || null,
            clearAfterImport: true,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          if (silentIfEmpty) return;
          throw new Error(data?.error || 'Không chuyển được ảnh sang Phòng chờ ảnh');
        }
        const count = Array.isArray(data.added) ? data.added.length : 0;
        setPages(Array.isArray(data.pages) ? data.pages : []);
        if (typeof data.total === 'number') {
          setInboxImageCount(data.total);
        } else {
          await fetchInboxCount(webUrl, systemCode);
        }
        Vibration.vibrate(140);
        setBanner({
          type: 'success',
          text: `Đã gửi ${count} ảnh sang Phòng chờ ảnh! Đặt tờ tiếp theo hoặc mở Phòng chờ trên Web để chỉnh sửa & xuất PDF.`,
          linkUrl: `${webUrl}/document-scanner/library?section=raw_images`,
          linkLabel: 'Mở Phòng chờ ảnh ↗',
        });
      } catch (err: any) {
        Vibration.vibrate([0, 120, 80, 120]);
        setBanner({
          type: 'error',
          text: err?.message || 'Lỗi chuyển ảnh sang Phòng chờ ảnh',
        });
      } finally {
        setSendingToInbox(false);
      }
    },
    [webUrl, systemCode, user?.id, user?.full_name, user?.email, fetchInboxCount]
  );

  // --- Quét trang mới ---
  const handleTriggerScan = async () => {
    if (isScanning || sendingToInbox) return;
    setBanner(null);
    setIsScanning(true);
    setScanSeconds(0);
    scanTimerRef.current = setInterval(() => setScanSeconds((s) => s + 1), 1000);

    try {
      const res = await fetch(`${webUrl}/api/document-scanner/naps2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'scan',
          systemCode,
          payload: {
            profile: selectedProfile,
            source,
            pagesize: pageSize,
            dpi,
            bitdepth: bitDepth,
            deskew,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Quét tài liệu thất bại');

      const nextPages: Naps2Page[] = data.pages || [];
      setPages(nextPages);
      setNaps2Online(true);
      Vibration.vibrate(120);

      if (autoSendToInbox && nextPages.length > 0) {
        await sendPagesToRawImagesInbox(true);
      } else {
        setBanner({
          type: 'success',
          text: `Đã quét xong (${nextPages.length} ảnh). Đặt tờ tiếp theo hoặc bấm "GỬI PHÒNG CHỜ".`,
        });
      }
    } catch (err: any) {
      Vibration.vibrate([0, 120, 80, 120]);
      setBanner({ type: 'error', text: err?.message || 'Lỗi kết nối máy scan NAPS2' });
    } finally {
      if (scanTimerRef.current) clearInterval(scanTimerRef.current);
      setIsScanning(false);
    }
  };

  const handleRotatePage = async (pageId: string) => {
    try {
      const res = await fetch(`${webUrl}/api/document-scanner/naps2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'rotate',
          systemCode,
          payload: { pageId, degrees: 90 },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Lỗi xoay ảnh');
      setPages(data.pages || []);
      if (lightboxPage?.id === pageId) {
        const updated = (data.pages || []).find((x: Naps2Page) => x.id === pageId);
        if (updated) setLightboxPage({ ...lightboxPage, version: updated.version || 1 });
      }
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Lỗi xoay ảnh' });
    }
  };

  const handleReorderPage = async (id: string, direction: 'up' | 'down') => {
    try {
      const res = await fetch(`${webUrl}/api/document-scanner/naps2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'reorder',
          systemCode,
          payload: { id, direction },
        }),
      });
      const data = await res.json();
      if (res.ok && data.pages) setPages(data.pages);
    } catch {
      // ignore
    }
  };

  const handleDeletePage = (pageId: string) => {
    Alert.alert('Xóa ảnh', 'Xóa ảnh này khỏi phiên quét?', [
      { text: 'Hủy', style: 'cancel' },
      {
        text: 'Xóa',
        style: 'destructive',
        onPress: async () => {
          const res = await fetch(`${webUrl}/api/document-scanner/naps2`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'delete-page',
              systemCode,
              payload: { pageId },
            }),
          });
          const data = await res.json();
          if (res.ok && data.pages) {
            setPages(data.pages);
            if (lightboxPage?.id === pageId) setLightboxPage(null);
          }
        },
      },
    ]);
  };

  const handleClearAllPages = () => {
    Alert.alert('Xóa tất cả', 'Xóa toàn bộ các ảnh tạm đang quét?', [
      { text: 'Hủy', style: 'cancel' },
      {
        text: 'Xóa hết',
        style: 'destructive',
        onPress: async () => {
          const res = await fetch(`${webUrl}/api/document-scanner/naps2`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'clear-pages', systemCode }),
          });
          const data = await res.json();
          if (res.ok) {
            setPages(data.pages || []);
            setBanner(null);
          }
        },
      },
    ]);
  };

  const handleSaveWebUrl = async () => {
    const saved = await setDocumentScanWebUrl(urlInput);
    setWebUrl(saved);
    setUrlModalOpen(false);
    await Promise.all([fetchNaps2Status(saved, systemCode), fetchInboxCount(saved, systemCode)]);
  };

  const bitDepthLabel =
    bitDepth === 'color'
      ? 'Màu'
      : bitDepth === 'gray'
        ? 'Thang xám'
        : bitDepth === 'bw'
          ? 'Đen trắng'
          : 'Theo máy';

  const qualitySummary = `${dpi === 'profile' ? 'DPI mặc định' : `${dpi} DPI`} · ${bitDepthLabel}${
    deskew ? ' · Tự căn thẳng' : ''
  }`;

  return (
    <View style={[styles.container, { backgroundColor: colors.bg }]}>
      {/* Header tối giản giống /document-scanner */}
      <View
        style={[
          styles.header,
          { backgroundColor: colors.surface, borderBottomColor: colors.border },
        ]}
      >
        <View style={styles.headerLeft}>
          <View
            style={[
              styles.statusDot,
              {
                backgroundColor: isScanning
                  ? '#f59e0b'
                  : naps2Online
                    ? '#22c55e'
                    : '#ef4444',
              },
            ]}
          />
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text style={[styles.headerTitle, { color: colors.text }]} numberOfLines={1}>
                Quét ảnh tài liệu
              </Text>
              <View style={styles.sysBadge}>
                <Text style={styles.sysBadgeText}>{systemCode}</Text>
              </View>
            </View>
            <Text style={[styles.headerSub, { color: colors.textMuted }]} numberOfLines={1}>
              {isScanning
                ? 'Đang quét...'
                : naps2Online
                  ? 'Sẵn sàng'
                  : 'Chưa nối máy scan'}{' '}
              • {qualitySummary}
            </Text>
          </View>
        </View>

        <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
          <TouchableOpacity
            onPress={() =>
              Linking.openURL(`${webUrl}/document-scanner/library?section=raw_images`)
            }
            style={styles.inboxBadgeBtn}
          >
            <Ionicons name="images-outline" size={14} color="#ffffff" />
            {inboxImageCount > 0 && (
              <Text style={styles.inboxBadgeCount}>{inboxImageCount}</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setUrlModalOpen(true)}
            style={[
              styles.iconBtn,
              { backgroundColor: colors.surfaceAlt, borderColor: colors.border },
            ]}
          >
            <Ionicons name="server-outline" size={15} color={colors.text} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              fetchNaps2Status();
              fetchInboxCount();
            }}
            style={[
              styles.iconBtn,
              { backgroundColor: colors.surfaceAlt, borderColor: colors.border },
            ]}
          >
            <Ionicons name="refresh" size={15} color={colors.text} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setShowSettings((v) => !v)}
            style={[
              styles.iconBtn,
              showSettings
                ? { backgroundColor: '#2563eb', borderColor: '#2563eb' }
                : { backgroundColor: colors.surfaceAlt, borderColor: colors.border },
            ]}
          >
            <Ionicons
              name="settings-outline"
              size={15}
              color={showSettings ? '#ffffff' : colors.text}
            />
          </TouchableOpacity>
        </View>
      </View>

      {/* Scroll Body */}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 12, paddingBottom: 24, gap: 10 }}
        showsVerticalScrollIndicator={false}
      >
        {banner && (
          <View
            style={[
              styles.banner,
              {
                backgroundColor:
                  banner.type === 'success'
                    ? 'rgba(16, 185, 129, 0.14)'
                    : banner.type === 'error'
                      ? 'rgba(239, 68, 68, 0.14)'
                      : 'rgba(59, 130, 246, 0.14)',
                borderColor:
                  banner.type === 'success'
                    ? '#10b981'
                    : banner.type === 'error'
                      ? '#ef4444'
                      : '#3b82f6',
              },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color:
                    banner.type === 'success'
                      ? '#10b981'
                      : banner.type === 'error'
                        ? '#ef4444'
                        : '#3b82f6',
                }}
              >
                {banner.text}
              </Text>
              {banner.linkUrl && (
                <TouchableOpacity
                  onPress={() => Linking.openURL(banner.linkUrl!)}
                  style={{ marginTop: 4 }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '800',
                      color: '#6366f1',
                      textDecorationLine: 'underline',
                    }}
                  >
                    {banner.linkLabel || 'Mở Phòng chờ ảnh ↗'}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
            <TouchableOpacity onPress={() => setBanner(null)} style={{ padding: 4 }}>
              <Ionicons name="close" size={16} color={colors.textMuted} />
            </TouchableOpacity>
          </View>
        )}

        {showSettings ? (
          /* ==================== CÀI ĐẶT THÔNG SỐ ẢNH SCAN (NAPS2) ==================== */
          <View
            style={[
              styles.card,
              { backgroundColor: colors.surface, borderColor: colors.border, gap: 10 },
            ]}
          >
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <View style={{ flex: 1, paddingRight: 8 }}>
                <Text style={{ fontSize: 13, fontWeight: '800', color: colors.text }}>
                  Thông số chất lượng ảnh scan (NAPS2)
                </Text>
                <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                  Mặc định Chuẩn nét (200 DPI · Màu · Tự căn thẳng) tối ưu cho xử lý ảnh & OCR.
                </Text>
              </View>
              <TouchableOpacity
                onPress={() => setShowSettings(false)}
                style={[styles.miniChip, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}
              >
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.text }}>Đóng</Text>
              </TouchableOpacity>
            </View>

            {/* 3 Preset 1 chạm */}
            <View style={{ gap: 8 }}>
              {QUALITY_PRESETS.map((preset) => {
                const active =
                  dpi === preset.dpi &&
                  bitDepth === preset.bitDepth &&
                  deskew === preset.deskew;
                return (
                  <TouchableOpacity
                    key={preset.id}
                    onPress={() => applyQualityPreset(preset)}
                    style={[
                      styles.presetBtn,
                      {
                        backgroundColor: active ? 'rgba(37, 99, 235, 0.14)' : colors.surfaceAlt,
                        borderColor: active ? '#2563eb' : colors.border,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '800', color: colors.text }}>
                      {preset.label}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                      {preset.desc}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 2 }} />

            {/* Profile NAPS2 */}
            <View>
              <Text style={[styles.label, { color: colors.textMuted }]}>Profile máy scan NAPS2</Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 6, paddingVertical: 4 }}
              >
                {(!naps2Status?.profiles?.length ? [{ name: '' }] : naps2Status.profiles).map((p) => {
                  const active = selectedProfile === p.name;
                  return (
                    <TouchableOpacity
                      key={p.name || 'default'}
                      onPress={() => setSelectedProfile(p.name)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: active ? '#2563eb' : colors.surfaceAlt,
                          borderColor: active ? '#2563eb' : colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '700',
                          color: active ? '#ffffff' : colors.text,
                        }}
                      >
                        {p.name || 'Mặc định NAPS2'}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            </View>

            {/* Nguồn giấy */}
            <View>
              <Text style={[styles.label, { color: colors.textMuted }]}>Nguồn giấy</Text>
              <View style={styles.chipRow}>
                {(
                  [
                    { v: 'profile', l: 'Theo Profile' },
                    { v: 'glass', l: 'Mặt kính' },
                    { v: 'feeder', l: 'Khay ADF' },
                    { v: 'duplex', l: '2 mặt' },
                  ] as const
                ).map((opt) => (
                  <TouchableOpacity
                    key={opt.v}
                    onPress={() => setSource(opt.v)}
                    style={[
                      styles.miniChip,
                      {
                        backgroundColor: source === opt.v ? '#2563eb' : colors.surfaceAlt,
                        borderColor: source === opt.v ? '#2563eb' : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: '700',
                        color: source === opt.v ? '#fff' : colors.text,
                      }}
                    >
                      {opt.l}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {/* Khổ giấy */}
            <View>
              <Text style={[styles.label, { color: colors.textMuted }]}>Khổ giấy</Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 6, paddingVertical: 2 }}
              >
                {[
                  { value: 'profile', label: 'Theo Profile', isCustom: false },
                  ...(naps2Status?.pageSizes?.length
                    ? naps2Status.pageSizes
                    : DEFAULT_NAPS2_PAGE_SIZES),
                ].map((opt) => (
                  <TouchableOpacity
                    key={`${opt.value}-${opt.label}`}
                    onPress={() => setPageSize(opt.value)}
                    style={[
                      styles.miniChip,
                      {
                        backgroundColor: pageSize === opt.value ? '#2563eb' : colors.surfaceAlt,
                        borderColor: pageSize === opt.value ? '#2563eb' : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: '700',
                        color: pageSize === opt.value ? '#fff' : colors.text,
                      }}
                    >
                      {opt.isCustom ? `★ ${opt.label}` : opt.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>

            {/* Độ phân giải */}
            <View>
              <Text style={[styles.label, { color: colors.textMuted }]}>Độ phân giải</Text>
              <View style={styles.chipRow}>
                {(
                  [
                    { v: '150', l: '150 DPI' },
                    { v: '200', l: '200 DPI' },
                    { v: '300', l: '300 DPI' },
                    { v: 'profile', l: 'Theo Profile' },
                  ] as const
                ).map((opt) => (
                  <TouchableOpacity
                    key={opt.v}
                    onPress={() => setDpi(opt.v)}
                    style={[
                      styles.miniChip,
                      {
                        backgroundColor: dpi === opt.v ? '#2563eb' : colors.surfaceAlt,
                        borderColor: dpi === opt.v ? '#2563eb' : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: '700',
                        color: dpi === opt.v ? '#fff' : colors.text,
                      }}
                    >
                      {opt.l}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {/* Chế độ màu */}
            <View>
              <Text style={[styles.label, { color: colors.textMuted }]}>Chế độ màu</Text>
              <View style={styles.chipRow}>
                {(
                  [
                    { v: 'color', l: 'Màu' },
                    { v: 'gray', l: 'Thang xám' },
                    { v: 'bw', l: 'Đen trắng' },
                    { v: 'profile', l: 'Theo Profile' },
                  ] as const
                ).map((opt) => (
                  <TouchableOpacity
                    key={opt.v}
                    onPress={() => setBitDepth(opt.v)}
                    style={[
                      styles.miniChip,
                      {
                        backgroundColor: bitDepth === opt.v ? '#2563eb' : colors.surfaceAlt,
                        borderColor: bitDepth === opt.v ? '#2563eb' : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: '700',
                        color: bitDepth === opt.v ? '#fff' : colors.text,
                      }}
                    >
                      {opt.l}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {/* Tự căn thẳng Deskew */}
            <View style={styles.switchRow}>
              <Text style={{ flex: 1, fontSize: 12, fontWeight: '700', color: colors.text }}>
                Tự động căn thẳng trang nghiêng (Deskew)
              </Text>
              <Switch
                value={deskew}
                onValueChange={setDeskew}
                trackColor={{ false: colors.border, true: '#2563eb' }}
                thumbColor="#ffffff"
              />
            </View>

            <TouchableOpacity
              onPress={handleSaveScanPrefs}
              style={{
                paddingVertical: 10,
                borderRadius: 12,
                backgroundColor: prefsSavedFlash ? '#059669' : '#2563eb',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
              }}
            >
              <Ionicons
                name={prefsSavedFlash ? 'checkmark-circle' : 'save-outline'}
                size={15}
                color="#ffffff"
              />
              <Text style={{ fontSize: 12, fontWeight: '800', color: '#ffffff' }}>
                {prefsSavedFlash ? 'Đã lưu mặc định' : 'Lưu thông số mặc định'}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          /* ==================== MÀN HÌNH CHÍNH: QUÉT ẢNH -> PHÒNG CHỜ ẢNH ==================== */
          <>
            {!naps2Online && (
              <View
                style={[
                  styles.warnBox,
                  {
                    borderColor: 'rgba(245, 158, 11, 0.5)',
                    backgroundColor: 'rgba(245, 158, 11, 0.1)',
                  },
                ]}
              >
                <Text style={{ fontSize: 12, color: '#d97706', lineHeight: 18 }}>
                  Chưa kết nối được máy scan ({settings.naps2_server_url}) qua {webUrl}. Kiểm tra{' '}
                  <Text style={{ fontWeight: '800' }}>start.bat</Text> trên PC gắn máy scan.
                </Text>
              </View>
            )}

            {/* Chọn Kho nhận + Công tắc Tự gửi Phòng chờ ảnh */}
            <View
              style={[
                styles.card,
                { backgroundColor: colors.surface, borderColor: colors.border, gap: 8 },
              ]}
            >
              {availableSystems.length > 0 && (
                <View>
                  <Text style={[styles.label, { color: colors.textMuted }]}>Kho nhận tài liệu</Text>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ gap: 6, paddingVertical: 4 }}
                  >
                    {availableSystems.map((sys) => {
                      const active = systemCode === sys.code;
                      return (
                        <TouchableOpacity
                          key={sys.code}
                          onPress={() => handleSwitchSystem(sys.code)}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: active ? '#2563eb' : colors.surfaceAlt,
                              borderColor: active ? '#2563eb' : colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '700',
                              color: active ? '#ffffff' : colors.text,
                            }}
                          >
                            {sys.name}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                </View>
              )}

              <View style={styles.switchRow}>
                <Text style={{ flex: 1, fontSize: 12, fontWeight: '700', color: colors.text }}>
                  Tự gửi thẳng sang Phòng chờ ảnh sau mỗi lần quét
                </Text>
                <Switch
                  value={autoSendToInbox}
                  onValueChange={handleToggleAutoSend}
                  trackColor={{ false: colors.border, true: '#4f46e5' }}
                  thumbColor="#ffffff"
                />
              </View>
            </View>

            {/* Header danh sách ảnh vừa quét */}
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <Text style={{ fontSize: 13, fontWeight: '800', color: colors.text }}>
                Ảnh vừa quét ({pages.length})
              </Text>
              {pages.length > 0 && (
                <TouchableOpacity onPress={handleClearAllPages}>
                  <Text style={{ fontSize: 12, fontWeight: '700', color: '#ef4444' }}>
                    Xóa tất cả
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            {pages.length === 0 ? (
              <View
                style={[
                  styles.emptyBox,
                  { borderColor: colors.border, backgroundColor: colors.surface },
                ]}
              >
                <Ionicons name="scan-outline" size={38} color="#3b82f6" />
                <Text style={{ fontSize: 13, fontWeight: '800', color: colors.text, marginTop: 8 }}>
                  Sẵn sàng quét tài liệu
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    color: colors.textMuted,
                    textAlign: 'center',
                    marginTop: 4,
                    lineHeight: 18,
                  }}
                >
                  Đặt giấy lên máy scan và bấm + QUÉT ẢNH bên dưới. Ảnh được quét ở chế độ{' '}
                  {qualitySummary} rồi chuyển sang Phòng chờ ảnh để xử lý & xuất PDF.
                </Text>
                {inboxImageCount > 0 && (
                  <TouchableOpacity
                    onPress={() =>
                      Linking.openURL(`${webUrl}/document-scanner/library?section=raw_images`)
                    }
                    style={styles.emptyInboxBtn}
                  >
                    <Ionicons name="images-outline" size={14} color="#4f46e5" />
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#4f46e5' }}>
                      Đang có {inboxImageCount} ảnh trong Phòng chờ — Mở ngay ↗
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            ) : (
              <View style={styles.pagesGrid}>
                {pages.map((p, idx) => (
                  <View
                    key={p.id}
                    style={[
                      styles.pageCard,
                      { backgroundColor: colors.surface, borderColor: colors.border },
                    ]}
                  >
                    <TouchableOpacity
                      onPress={() =>
                        setLightboxPage({ id: p.id, pageNum: idx + 1, version: p.version || 1 })
                      }
                      style={styles.pageThumbWrap}
                    >
                      <Image
                        source={{ uri: getPageImageUrl(p.id, p.version || 1) }}
                        style={styles.pageThumb}
                        resizeMode="contain"
                      />
                      <View style={styles.pageBadge}>
                        <Text style={styles.pageBadgeText}>Ảnh {idx + 1}</Text>
                      </View>
                    </TouchableOpacity>
                    <View style={[styles.pageActions, { borderTopColor: colors.border }]}>
                      <TouchableOpacity
                        onPress={() => handleRotatePage(p.id)}
                        style={[styles.pageActBtn, { backgroundColor: colors.surfaceAlt }]}
                      >
                        <Ionicons name="refresh" size={14} color={colors.text} />
                      </TouchableOpacity>
                      <TouchableOpacity
                        disabled={idx === 0}
                        onPress={() => handleReorderPage(p.id, 'up')}
                        style={[
                          styles.pageActBtn,
                          { backgroundColor: colors.surfaceAlt, opacity: idx === 0 ? 0.3 : 1 },
                        ]}
                      >
                        <Ionicons name="arrow-back" size={14} color={colors.text} />
                      </TouchableOpacity>
                      <TouchableOpacity
                        disabled={idx === pages.length - 1}
                        onPress={() => handleReorderPage(p.id, 'down')}
                        style={[
                          styles.pageActBtn,
                          {
                            backgroundColor: colors.surfaceAlt,
                            opacity: idx === pages.length - 1 ? 0.3 : 1,
                          },
                        ]}
                      >
                        <Ionicons name="arrow-forward" size={14} color={colors.text} />
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => handleDeletePage(p.id)}
                        style={[styles.pageActBtn, { backgroundColor: 'rgba(239, 68, 68, 0.16)' }]}
                      >
                        <Ionicons name="trash" size={14} color="#ef4444" />
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </>
        )}
      </ScrollView>

      {/* Thanh hành động cố định dưới cùng: CHỈ 2 NÚT CHÍNH RÕ RÀNG */}
      {!showSettings && (
        <View
          style={[
            styles.bottomActionBar,
            { backgroundColor: colors.surface, borderTopColor: colors.border },
          ]}
        >
          <TouchableOpacity
            disabled={isScanning || sendingToInbox}
            onPress={handleTriggerScan}
            activeOpacity={0.85}
            style={[
              styles.mainScanBtn,
              { opacity: isScanning || sendingToInbox ? 0.65 : 1 },
            ]}
          >
            {isScanning ? (
              <>
                <ActivityIndicator size="small" color="#fff" />
                <Text style={styles.mainBtnText}>ĐANG QUÉT ({scanSeconds}s)</Text>
              </>
            ) : (
              <>
                <Ionicons name="scan" size={18} color="#fff" />
                <Text style={styles.mainBtnText}>+ QUÉT ẢNH</Text>
              </>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            disabled={isScanning || sendingToInbox || pages.length === 0}
            onPress={() => sendPagesToRawImagesInbox(false)}
            activeOpacity={0.85}
            style={[
              styles.mainInboxBtn,
              { opacity: isScanning || sendingToInbox || pages.length === 0 ? 0.45 : 1 },
            ]}
          >
            {sendingToInbox ? (
              <>
                <ActivityIndicator size="small" color="#fff" />
                <Text style={styles.mainBtnText}>ĐANG CHUYỂN...</Text>
              </>
            ) : (
              <>
                <Ionicons name="images-outline" size={17} color="#fff" />
                <Text style={styles.mainBtnText}>
                  GỬI PHÒNG CHỜ{pages.length > 0 ? ` (${pages.length})` : ''}
                </Text>
              </>
            )}
          </TouchableOpacity>
        </View>
      )}

      {/* Modal cấu hình địa chỉ Web Server */}
      <Modal
        visible={urlModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setUrlModalOpen(false)}
      >
        <View style={styles.modalOverlay}>
          <View
            style={[
              styles.modalBox,
              { backgroundColor: colors.surface, borderColor: colors.border },
            ]}
          >
            <Text style={{ fontSize: 15, fontWeight: '800', color: colors.text }}>
              Địa chỉ Web Server (WMS)
            </Text>
            <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 4 }}>
              Mặc định dùng tên miền chính (https://www.chanhthu.click). Đổi sang IP LAN nếu chạy nội bộ.
            </Text>
            <TextInput
              value={urlInput}
              onChangeText={setUrlInput}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="https://www.chanhthu.click"
              placeholderTextColor={colors.inputPlaceholder}
              style={[
                styles.input,
                {
                  marginTop: 10,
                  backgroundColor: colors.surfaceAlt,
                  borderColor: colors.border,
                  color: colors.text,
                },
              ]}
            />
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
              <TouchableOpacity
                onPress={() => setUrlModalOpen(false)}
                style={[styles.modalBtn, { backgroundColor: colors.surfaceAlt }]}
              >
                <Text style={{ fontWeight: '700', color: colors.text }}>Hủy</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={handleSaveWebUrl}
                style={[styles.modalBtn, { backgroundColor: '#2563eb' }]}
              >
                <Text style={{ fontWeight: '800', color: '#fff' }}>Lưu & Kết nối</Text>
              </TouchableOpacity>
            </View>
            <ModalNavBarSpacer />
          </View>
        </View>
      </Modal>

      {/* Lightbox phóng to ảnh */}
      <Modal
        visible={Boolean(lightboxPage)}
        transparent={false}
        animationType="fade"
        onRequestClose={() => setLightboxPage(null)}
      >
        <View style={{ flex: 1, backgroundColor: '#000' }}>
          <View style={styles.lightboxHeader}>
            <Text style={{ color: '#fff', fontWeight: '800', fontSize: 14 }}>
              Ảnh {lightboxPage?.pageNum}
            </Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TouchableOpacity
                onPress={() => lightboxPage && handleRotatePage(lightboxPage.id)}
                style={styles.lightboxBtn}
              >
                <Text style={styles.lightboxBtnText}>Xoay 90°</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => lightboxPage && handleDeletePage(lightboxPage.id)}
                style={[styles.lightboxBtn, { backgroundColor: '#dc2626' }]}
              >
                <Text style={styles.lightboxBtnText}>Xóa</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => setLightboxPage(null)}
                style={[styles.lightboxBtn, { backgroundColor: '#334155' }]}
              >
                <Text style={styles.lightboxBtnText}>Đóng</Text>
              </TouchableOpacity>
            </View>
          </View>
          {lightboxPage && (
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 12 }}>
              <Image
                source={{ uri: getPageImageUrl(lightboxPage.id, lightboxPage.version || 1) }}
                style={{ width: '100%', height: '100%' }}
                resizeMode="contain"
              />
            </View>
          )}
          <ModalNavBarSpacer />
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 },
  statusDot: { width: 10, height: 10, borderRadius: 5 },
  headerTitle: { fontSize: 14, fontWeight: '800' },
  headerSub: { fontSize: 11, marginTop: 1 },
  sysBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    backgroundColor: 'rgba(37, 99, 235, 0.14)',
  },
  sysBadgeText: { fontSize: 10, fontWeight: '800', color: '#2563eb' },
  inboxBadgeBtn: {
    height: 34,
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: '#4f46e5',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  inboxBadgeCount: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '900',
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 10,
    borderRadius: 12,
    borderWidth: 1,
    gap: 8,
  },
  warnBox: { padding: 12, borderRadius: 12, borderWidth: 1 },
  card: { padding: 12, borderRadius: 14, borderWidth: 1 },
  label: { fontSize: 11, fontWeight: '700', marginBottom: 4 },
  presetBtn: {
    padding: 11,
    borderRadius: 12,
    borderWidth: 1,
  },
  chip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10, borderWidth: 1 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  miniChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 2,
  },
  emptyBox: {
    paddingVertical: 32,
    paddingHorizontal: 16,
    borderRadius: 16,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
  },
  emptyInboxBtn: {
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 12,
    backgroundColor: 'rgba(79, 70, 229, 0.12)',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pagesGrid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 10 },
  pageCard: { width: '48.3%', borderRadius: 14, borderWidth: 1, overflow: 'hidden' },
  pageThumbWrap: { aspectRatio: 0.75, backgroundColor: '#000', position: 'relative' },
  pageThumb: { width: '100%', height: '100%' },
  pageBadge: {
    position: 'absolute',
    top: 6,
    left: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 99,
    backgroundColor: 'rgba(0,0,0,0.75)',
  },
  pageBadgeText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  pageActions: { flexDirection: 'row', gap: 4, padding: 6, borderTopWidth: 1 },
  pageActBtn: { flex: 1, paddingVertical: 7, borderRadius: 8, alignItems: 'center' },
  bottomActionBar: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
  },
  mainScanBtn: {
    flex: 1.15,
    height: 46,
    borderRadius: 14,
    backgroundColor: '#2563eb',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  mainInboxBtn: {
    flex: 1,
    height: 46,
    borderRadius: 14,
    backgroundColor: '#4f46e5',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  mainBtnText: { color: '#fff', fontSize: 13, fontWeight: '900' },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.7)',
    justifyContent: 'flex-end',
    padding: 12,
  },
  modalBox: { borderRadius: 18, borderWidth: 1, padding: 16 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 13 },
  modalBtn: { flex: 1, paddingVertical: 12, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  lightboxHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingTop: 42,
    paddingBottom: 12,
    backgroundColor: '#0f172a',
  },
  lightboxBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#1e293b',
  },
  lightboxBtnText: { color: '#fff', fontSize: 12, fontWeight: '700' },
});
