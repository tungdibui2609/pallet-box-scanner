import React, { useState, useMemo, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Alert,
  Image,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  DeliveryShift,
  JournalRecord,
  SubShift,
  reopenShift,
  deleteShift,
  extractLotCodeFromNotes,
} from '../../services/operationsService';
import OperationImagesModal, { JournalImageTarget } from './OperationImagesModal';
import {
  getShiftOperationImages,
  getOperationImageDisplayUrl,
  OperationImageRecord,
} from '../../services/operationImagesService';

interface Props {
  visible: boolean;
  shift: DeliveryShift | null;
  journals: JournalRecord[];
  subShifts: SubShift[];
  loading: boolean;
  user?: any;
  onClose: () => void;
  onRefreshAll: () => Promise<void>;
}

// Helper chuẩn hóa nhãn đơn vị
function standardizeUnitLabel(u?: string | null): string {
  if (!u) return '';
  const norm = u.trim().toLowerCase();
  if (norm === 'thùng' || norm === 'thung') return 'Thùng (20kg)';
  return u.trim();
}

// Helper chuyển chuỗi thời gian thành timestamp
function toTimestamp(dateStr?: string | null): number {
  if (!dateStr) return 0;
  let s = String(dateStr).trim();
  if (s.includes(' ')) s = s.replace(' ', 'T');
  if (/[+-]\d{2}$/.test(s)) s = `${s}:00`;
  const t = new Date(s).getTime();
  if (!isNaN(t)) return t;
  const fallback = new Date(dateStr).getTime();
  return isNaN(fallback) ? 0 : fallback;
}

// Helper định dạng ngày giờ chuẩn Việt Nam
function formatDateTime(isoString?: string | null): string {
  if (!isoString) return '-';
  try {
    const ts = toTimestamp(isoString);
    if (!ts) return isoString;
    const d = new Date(ts);
    const time = d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    const date = d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
    return `${time} ${date}`;
  } catch {
    return isoString;
  }
}

// Helper khoảng thời gian
function formatCompactRange(fromIso?: string | null, toIso?: string | null): string {
  if (!fromIso || !toIso) return '-';
  try {
    const fTs = toTimestamp(fromIso);
    const tTs = toTimestamp(toIso);
    const f = new Date(fTs || fromIso);
    const t = new Date(tTs || toIso);
    const fStr = f.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const tStr = t.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const dStr = t.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
    return `${fStr} - ${tStr} (${dStr})`;
  } catch {
    return `${fromIso} - ${toIso}`;
  }
}

// Helper làm sạch ghi chú
function cleanUserNotes(notes?: string | null): string {
  if (!notes) return '';
  return notes
    .replace(/\[CV_ID:\s*[^\]]+\]/gi, '')
    .replace(/\[PID:\s*[^\]]+\]/gi, '')
    .replace(/\[SKU:\s*[^\]]*\]/gi, '')
    .replace(/\[LOT:\s*[^\]]*\]/gi, '')
    .replace(/\[CV:\s*[^\]]+\]/gi, '')
    .replace(/Nhập kho|Xuất kho/gi, '')
    .replace(/^[\s-]+/, '')
    .trim();
}

export default function PastShiftDetailModal({
  visible,
  shift,
  journals,
  subShifts,
  loading,
  user,
  onClose,
  onRefreshAll,
}: Props) {
  const insets = useSafeAreaInsets();
  // Tab: 'summary' (Báo cáo tổng hợp) | 'feed' (Lịch sử các đợt phát sinh)
  const [activeTab, setActiveTab] = useState<'summary' | 'feed'>('summary');
  const [journalFilter, setJournalFilter] = useState<'all' | 'in' | 'out'>('all');

  // Trạng thái thu / mở rộng (mặc định là thu)
  const [expandUnitSummary, setExpandUnitSummary] = useState(false);
  const [expandProductSummary, setExpandProductSummary] = useState(false);
  const [expandSubShiftsSummary, setExpandSubShiftsSummary] = useState(false);
  const [expandedSubShiftIds, setExpandedSubShiftIds] = useState<Record<string, boolean>>({});

  const toggleSubShiftItem = (id: string) => {
    setExpandedSubShiftIds(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const effectiveSubShifts = useMemo(() => {
    if (!shift || !subShifts || subShifts.length === 0) return [];
    const sortedSubs = [...subShifts].sort((a, b) => a.sub_shift_number - b.sub_shift_number);
    const sortedJournals = [...(journals || [])].sort((a, b) => (a.sent_at || '').localeCompare(b.sent_at || ''));
    const result = sortedSubs.map((ss, idx) => {
      const prevToTime = idx > 0 ? sortedSubs[idx - 1].to_time : ss.from_time;
      const subLines = sortedJournals.filter(l =>
        idx === 0
          ? l.sent_at >= ss.from_time && l.sent_at <= ss.to_time
          : l.sent_at > prevToTime && l.sent_at <= ss.to_time
      );
      return { ...ss, _subLines: subLines, is_auto_final: false };
    });

    const lastSS = sortedSubs[sortedSubs.length - 1];
    const remainingLines = sortedJournals.filter(l => l.sent_at > lastSS.to_time);
    if (remainingLines.length > 0) {
      const lastLine = remainingLines[remainingLines.length - 1];
      result.push({
        id: `auto_final_${shift.id}`,
        shift_id: shift.id,
        sub_shift_number: sortedSubs.length + 1,
        from_time: lastSS.to_time,
        to_time: shift.closed_at || lastLine.sent_at,
        closed_by_name: shift.closed_by_name || lastLine.sent_by_name || 'Nhân viên',
        notes:
          shift.status === 'closed'
            ? 'Đợt cuối ca (tự động tính khi bấm Hoàn thành CV)'
            : 'Đợt đang nhập (chưa bấm Chốt tạm)',
        summary_data: {
          total_records: remainingLines.length,
        },
        _subLines: remainingLines,
        is_auto_final: true,
      } as any);
    }
    return result;
  }, [shift, subShifts, journals]);

  const [actionLoading, setActionLoading] = useState(false);
  const [isImagesVisible, setIsImagesVisible] = useState(false);
  const [journalTarget, setJournalTarget] = useState<JournalImageTarget | null>(null);
  const [imageCount, setImageCount] = useState(0);
  const [shiftImages, setShiftImages] = useState<OperationImageRecord[]>([]);
  const [previewContext, setPreviewContext] = useState<{
    uris: string[];
    items?: { uri: string; direction?: 'in' | 'out' | null }[];
    index: number;
    title?: string;
    showDirectionFilter?: boolean;
    directionFilter?: 'all' | 'in' | 'out';
  } | null>(null);

  const getProductImages = (productName: string) => {
    const target = (productName || '').trim().toLowerCase();
    if (!target) return [];
    const matchingJournalIds = new Set(
      (journals || [])
        .filter(j => (j.item_name || '').trim().toLowerCase() === target)
        .map(j => j.id)
    );
    return shiftImages.filter(img => {
      const imgItem = (img.item_name || '').trim().toLowerCase();
      return imgItem === target || (img.journal_id && matchingJournalIds.has(img.journal_id));
    });
  };

  const getSubShiftProductImages = (
    productName: string,
    subLines: JournalRecord[],
    fromTime: string,
    toTime: string
  ) => {
    const target = (productName || '').trim().toLowerCase();
    if (!target) return [];
    const matchingSubIds = new Set(
      (subLines || [])
        .filter(l => (l.item_name || '').trim().toLowerCase() === target)
        .map(l => l.id)
    );
    return shiftImages.filter(img => {
      if (img.journal_id && subLines.length > 0) {
        return matchingSubIds.has(img.journal_id);
      }
      const imgItem = (img.item_name || '').trim().toLowerCase();
      if (imgItem !== target) return false;
      const cap = img.captured_at || '';
      return (!fromTime || cap >= fromTime) && (!toTime || cap <= toTime);
    });
  };

  useEffect(() => {
    if (visible && shift?.id) {
      getShiftOperationImages(shift.id)
        .then((list) => {
          setShiftImages(list);
          setImageCount(list.length);
        })
        .catch(() => {});
      return;
    }
    const timer = setTimeout(() => {
      setImageCount(0);
      setShiftImages([]);
    }, 0);
    return () => clearTimeout(timer);
  }, [visible, shift?.id]);

  // Tổng hợp theo ĐVT (Hook phải gọi trước bất kỳ return điều kiện nào)
  const unitSummaryList = useMemo(() => {
    const unitMap: Record<string, { unit: string; inQty: number; outQty: number }> = {};
    (journals || []).forEach(j => {
      const rawUnit = (j.unit || 'Thùng (20kg)').trim();
      const u = standardizeUnitLabel(rawUnit);
      if (!unitMap[u]) unitMap[u] = { unit: u, inQty: 0, outQty: 0 };
      const isImport = j.to_department === 'Kho' || (j.notes && j.notes.includes('Nhập kho'));
      const qty = Number(j.quantity_sent || (j as any).result_quantity || 0);
      if (isImport) unitMap[u].inQty += qty;
      else unitMap[u].outQty += qty;
    });
    return Object.values(unitMap);
  }, [journals]);

  // Tổng hợp theo Mặt hàng (1 dòng tổng/SP + phân rã theo Số Lô & Ghi chú, kể cả dòng vừa có Lô vừa có Ghi chú)
  const productSummaryList = useMemo(() => {
    type NoteBucket = { note: string; inQty: number; outQty: number };
    type LotBucket = {
      lotCode: string;
      inQty: number;
      outQty: number;
      notesMap: Record<string, NoteBucket>;
    };
    const prodMap: Record<
      string,
      {
        name: string;
        unit: string;
        inQty: number;
        outQty: number;
        lotsMap: Record<string, LotBucket>;
        unassignedNotesMap: Record<string, NoteBucket>;
      }
    > = {};
    (journals || []).forEach(j => {
      const name = (j.item_name || '').trim();
      if (!name) return;
      const rawUnit = (j.unit || 'Thùng (20kg)').trim();
      const u = standardizeUnitLabel(rawUnit);
      const key = `${name}___${u}`;
      if (!prodMap[key]) {
        prodMap[key] = { name, unit: u, inQty: 0, outQty: 0, lotsMap: {}, unassignedNotesMap: {} };
      }
      const isImport = j.to_department === 'Kho' || (j.notes && j.notes.includes('Nhập kho'));
      const qty = Number(j.quantity_sent || (j as any).result_quantity || 0);
      if (isImport) prodMap[key].inQty += qty;
      else prodMap[key].outQty += qty;

      const lotCode = extractLotCodeFromNotes(j.notes);
      const userNote = cleanUserNotes(j.notes);

      if (lotCode) {
        const lKey = lotCode.toLowerCase();
        if (!prodMap[key].lotsMap[lKey]) {
          prodMap[key].lotsMap[lKey] = { lotCode, inQty: 0, outQty: 0, notesMap: {} };
        }
        if (isImport) prodMap[key].lotsMap[lKey].inQty += qty;
        else prodMap[key].lotsMap[lKey].outQty += qty;

        if (userNote) {
          const nKey = userNote.toLowerCase();
          if (!prodMap[key].lotsMap[lKey].notesMap[nKey]) {
            prodMap[key].lotsMap[lKey].notesMap[nKey] = { note: userNote, inQty: 0, outQty: 0 };
          }
          if (isImport) prodMap[key].lotsMap[lKey].notesMap[nKey].inQty += qty;
          else prodMap[key].lotsMap[lKey].notesMap[nKey].outQty += qty;
        }
      } else if (userNote) {
        const nKey = userNote.toLowerCase();
        if (!prodMap[key].unassignedNotesMap[nKey]) {
          prodMap[key].unassignedNotesMap[nKey] = { note: userNote, inQty: 0, outQty: 0 };
        }
        if (isImport) prodMap[key].unassignedNotesMap[nKey].inQty += qty;
        else prodMap[key].unassignedNotesMap[nKey].outQty += qty;
      }
    });
    return Object.values(prodMap).map(item => ({
      name: item.name,
      unit: item.unit,
      inQty: item.inQty,
      outQty: item.outQty,
      lotBreakdown: Object.values(item.lotsMap).map(lb => ({
        lotCode: lb.lotCode,
        inQty: lb.inQty,
        outQty: lb.outQty,
        notedList: Object.values(lb.notesMap),
      })),
      unassignedNotes: Object.values(item.unassignedNotesMap),
    }));
  }, [journals]);

  // Lọc nhật ký (Hook)
  const filteredJournals = useMemo(() => {
    if (!journals) return [];
    if (journalFilter === 'in') {
      return journals.filter(l => l.to_department === 'Kho' || (l.notes && l.notes.includes('Nhập kho')));
    }
    if (journalFilter === 'out') {
      return journals.filter(l => l.to_department !== 'Kho' && (!l.notes || !l.notes.includes('Nhập kho')));
    }
    return journals;
  }, [journals, journalFilter]);

  if (!shift) return null;

  const jobName = shift.summary_data?.job_name || shift.notes || 'Công việc';
  const openTime = formatDateTime(shift.opened_at);
  const closeTime = formatDateTime(shift.closed_at);
  const orderType = shift.summary_data?.order_type_name;
  const orderCode = shift.summary_data?.order_type_code;

  // Xử lý gửi yêu cầu mở lại ca đã hoàn thành (bắt buộc duyệt)
  const handleReopen = () => {
    Alert.alert(
      'Yêu cầu mở lại công việc',
      `Công việc "${jobName}" đã hoàn thành và bị khóa.\n\nBạn muốn gửi yêu cầu Mở lại công việc lên quản lý duyệt để có thể thêm/sửa số liệu và hình ảnh không?`,
      [
        { text: 'Hủy', style: 'cancel' },
        {
          text: 'Gửi Yêu Cầu Duyệt',
          onPress: async () => {
            setActionLoading(true);
            try {
              await reopenShift(shift.id);
              onClose();
              Alert.alert(
                'Đã gửi yêu cầu duyệt',
                `Đã gửi yêu cầu mở lại công việc "${jobName}".\n\nSau khi quản lý duyệt tại mục Duyệt thao tác, công việc sẽ tự động chuyển về tab Đang làm để bạn chỉnh sửa.`
              );
            } catch (e: any) {
              Alert.alert('Thông báo', e?.message || 'Không thể gửi yêu cầu mở lại công việc.');
            } finally {
              setActionLoading(false);
            }
          },
        },
      ]
    );
  };

  // Xử lý xóa ca
  const handleDelete = () => {
    Alert.alert(
      'Xóa công việc',
      `Bạn có chắc chắn muốn xóa vĩnh viễn công việc "${jobName}" và toàn bộ ${journals.length} lượt ghi nhận liên quan không?`,
      [
        { text: 'Hủy', style: 'cancel' },
        {
          text: 'Xóa Vĩnh Viễn',
          style: 'destructive',
          onPress: async () => {
            setActionLoading(true);
            try {
              await deleteShift(shift.id);
              await onRefreshAll();
              onClose();
              Alert.alert('Thành công', 'Đã xóa công việc.');
            } catch (e: any) {
              Alert.alert('Lỗi', e?.message || 'Không thể xóa công việc.');
            } finally {
              setActionLoading(false);
            }
          },
        },
      ]
    );
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.container}>
        {/* ── TOP HEADER ── */}
        <View style={[styles.header, { paddingTop: Math.max(insets.top, 14) }]}>
          <TouchableOpacity onPress={onClose} style={styles.backBtn}>
            <Ionicons name="arrow-back" size={22} color="#f8fafc" />
          </TouchableOpacity>
          <View style={{ flex: 1 }}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {jobName}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 }}>
              <View style={styles.badgeDone}>
                <Text style={styles.badgeDoneText}>ĐÃ HOÀN THÀNH</Text>
              </View>
              <Text style={styles.headerSubtitle}>
                {journals.length} lượt phát sinh
              </Text>
            </View>
          </View>
          <TouchableOpacity
            onPress={() => {
              setJournalTarget(null);
              setIsImagesVisible(true);
            }}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 4,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 10,
              backgroundColor: 'rgba(56, 189, 248, 0.16)',
              borderWidth: 1,
              borderColor: 'rgba(56, 189, 248, 0.4)',
            }}
          >
            <Ionicons name="camera-outline" size={16} color="#38bdf8" />
            <Text style={{ color: '#38bdf8', fontSize: 12, fontWeight: '800' }}>
              {imageCount > 0 ? imageCount : 'Ảnh'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
            <Ionicons name="close" size={20} color="#94a3b8" />
          </TouchableOpacity>
        </View>

        {/* ── THẺ THÔNG TIN CHUNG ── */}
        <View style={styles.infoCard}>
          <View style={styles.infoRow}>
            <Ionicons name="calendar-outline" size={13} color="#94a3b8" />
            <Text style={styles.infoText}>
              Mở: <Text style={{ color: '#cbd5e1' }}>{openTime}</Text>
            </Text>
          </View>
          <View style={styles.infoRow}>
            <Ionicons name="checkmark-done-circle-outline" size={13} color="#4ade80" />
            <Text style={styles.infoText}>
              Đóng: <Text style={{ color: '#cbd5e1' }}>{closeTime}</Text> • Bởi: <Text style={{ color: '#cbd5e1' }}>{shift.closed_by_name || 'Nhân viên'}</Text>
            </Text>
          </View>
          {shift.opened_at && shift.closed_at && new Date(shift.opened_at).toDateString() !== new Date(shift.closed_at).toDateString() && (
            <View style={styles.overnightNoticeRow}>
              <Ionicons name="moon" size={13} color="#fbbf24" />
              <Text style={styles.overnightNoticeText}>
                Chú ý: Mở ca ngày {formatDateTime(shift.opened_at).split(' ')[1] || ''} và đóng ca vào ngày hôm sau ({closeTime}).
              </Text>
            </View>
          )}
          {orderType && (
            <View style={styles.infoRow}>
              <Ionicons name="document-text-outline" size={13} color="#818cf8" />
              <Text style={[styles.infoText, { color: '#818cf8', fontWeight: '700' }]}>
                Loại phiếu: {orderCode ? `${orderCode} - ` : ''}{orderType}
              </Text>
            </View>
          )}
          {shift.notes ? (
            <View style={styles.infoRow}>
              <Ionicons name="chatbubble-ellipses-outline" size={13} color="#94a3b8" />
              <Text style={styles.infoText}>
                Ghi chú: <Text style={{ color: '#cbd5e1', fontStyle: 'italic' }}>{shift.notes}</Text>
              </Text>
            </View>
          ) : null}
        </View>

        {/* ── 2 TAB NỘI DUNG: BÁO CÁO TỔNG HỢP / LỊCH SỬ PHÁT SINH ── */}
        <View style={styles.tabBar}>
          <TouchableOpacity
            onPress={() => setActiveTab('summary')}
            style={[styles.tabBtn, activeTab === 'summary' && styles.tabBtnActive]}
          >
            <Ionicons
              name="bar-chart"
              size={15}
              color={activeTab === 'summary' ? '#6366f1' : '#94a3b8'}
            />
            <Text style={[styles.tabBtnText, activeTab === 'summary' && styles.tabBtnTextActive]}>
              Báo cáo tổng hợp
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => setActiveTab('feed')}
            style={[styles.tabBtn, activeTab === 'feed' && styles.tabBtnActive]}
          >
            <Ionicons
              name="time"
              size={15}
              color={activeTab === 'feed' ? '#6366f1' : '#94a3b8'}
            />
            <Text style={[styles.tabBtnText, activeTab === 'feed' && styles.tabBtnTextActive]}>
              Lịch sử các đợt ({journals.length})
            </Text>
          </TouchableOpacity>
        </View>

        {/* ── BODY NỘI DUNG CUỘN ── */}
        {loading ? (
          <View style={styles.centerBox}>
            <ActivityIndicator size="large" color="#6366f1" />
            <Text style={styles.loadingText}>Đang tải chi tiết báo cáo...</Text>
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, paddingBottom: 90 }}>
            {/* ── TAB 1: BÁO CÁO TỔNG HỢP ── */}
            {activeTab === 'summary' && (
              <View style={{ gap: 10 }}>
                {/* 1. Chi tiết theo Mặt hàng */}
                <View style={styles.accordionCard}>
                  <TouchableOpacity
                    onPress={() => setExpandProductSummary(prev => !prev)}
                    style={styles.accordionHeader}
                    activeOpacity={0.7}
                  >
                    <View style={styles.accordionHeaderLeft}>
                      <Ionicons name="cube-outline" size={16} color="#38bdf8" />
                      <Text style={styles.accordionTitle}>1. Chi tiết theo Mặt Hàng</Text>
                      <View style={styles.accordionBadge}>
                        <Text style={styles.accordionBadgeText}>{productSummaryList.length} SP</Text>
                      </View>
                    </View>
                    <Ionicons
                      name={expandProductSummary ? 'chevron-up' : 'chevron-down'}
                      size={18}
                      color="#94a3b8"
                    />
                  </TouchableOpacity>

                  {expandProductSummary && (
                    <View style={styles.accordionBody}>
                      {productSummaryList.length === 0 ? (
                        <Text style={styles.emptyText}>Chưa có phát sinh số liệu trong ca này.</Text>
                      ) : (
                        <View style={styles.summaryTable}>
                          <View style={styles.summaryTableHeader}>
                            <Text style={[styles.summaryTh, { flex: 3 }]}>Sản phẩm / ĐVT</Text>
                            <Text style={[styles.summaryTh, { flex: 1, textAlign: 'right', color: '#4ade80' }]}>Nhập (+)</Text>
                            <Text style={[styles.summaryTh, { flex: 1, textAlign: 'right', color: '#f87171' }]}>Xuất (-)</Text>
                          </View>
                          {productSummaryList.map(row => {
                            const prodItems = getProductImages(row.name)
                              .map(img => ({
                                uri: getOperationImageDisplayUrl(img),
                                direction: (img.direction === 'in' || img.direction === 'out' ? img.direction : null) as 'in' | 'out' | null,
                              }))
                              .filter(x => Boolean(x.uri));
                            return (
                            <View key={`${row.name}_${row.unit}`} style={styles.summaryTableRow}>
                              <View style={{ flex: 3, paddingRight: 4 }}>
                                <Text style={[styles.summaryTd, { fontWeight: '700', color: '#f8fafc' }]} numberOfLines={2}>
                                  {row.name}
                                </Text>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 }}>
                                  <Text style={{ fontSize: 10, color: '#a5b4fc', fontWeight: '800' }}>
                                    {row.unit}
                                  </Text>
                                  {prodItems.length > 0 && (
                                    <TouchableOpacity
                                      onPress={() =>
                                        setPreviewContext({
                                          uris: prodItems.map(x => x.uri),
                                          items: prodItems,
                                          index: 0,
                                          title: row.name,
                                          showDirectionFilter: true,
                                          directionFilter: 'all',
                                        })
                                      }
                                      style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        gap: 3,
                                        paddingHorizontal: 6,
                                        paddingVertical: 2,
                                        borderRadius: 6,
                                        backgroundColor: 'rgba(56, 189, 248, 0.16)',
                                        borderWidth: 1,
                                        borderColor: 'rgba(56, 189, 248, 0.35)',
                                      }}
                                    >
                                      <Ionicons name="camera-outline" size={11} color="#38bdf8" />
                                      <Text style={{ fontSize: 10, color: '#38bdf8', fontWeight: '800' }}>
                                        {prodItems.length} ảnh
                                      </Text>
                                    </TouchableOpacity>
                                  )}
                                </View>
                                {(row.lotBreakdown.length > 0 || row.unassignedNotes.length > 0) && (
                                  <View style={{ marginTop: 5, gap: 4 }}>
                                    {row.lotBreakdown.map((lb, lIdx) => (
                                      <View
                                        key={`${lb.lotCode}_${lIdx}`}
                                        style={{
                                          paddingHorizontal: 7,
                                          paddingVertical: 4,
                                          borderRadius: 7,
                                          backgroundColor: 'rgba(139, 92, 246, 0.14)',
                                          borderLeftWidth: 2.5,
                                          borderLeftColor: '#8b5cf6',
                                          gap: 3,
                                        }}
                                      >
                                        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 5 }}>
                                          <Text style={{ fontSize: 10.5, color: '#a78bfa', fontWeight: '800' }}>
                                            Lô: {lb.lotCode}
                                          </Text>
                                          {lb.inQty > 0 && (
                                            <Text style={{ fontSize: 10.5, color: '#4ade80', fontWeight: '800' }}>
                                              +{lb.inQty}
                                            </Text>
                                          )}
                                          {lb.outQty > 0 && (
                                            <Text style={{ fontSize: 10.5, color: '#f87171', fontWeight: '800' }}>
                                              -{lb.outQty}
                                            </Text>
                                          )}
                                        </View>
                                        {lb.notedList.map((nItem, nIdx) => (
                                          <View
                                            key={`${nItem.note}_${nIdx}`}
                                            style={{
                                              flexDirection: 'row',
                                              alignItems: 'center',
                                              flexWrap: 'wrap',
                                              gap: 4,
                                              paddingLeft: 8,
                                            }}
                                          >
                                            <Text style={{ fontSize: 10, color: '#fbbf24', fontWeight: '700' }}>
                                              ↳ 💬 {nItem.note}:
                                            </Text>
                                            {nItem.inQty > 0 && (
                                              <Text style={{ fontSize: 10, color: '#4ade80', fontWeight: '800' }}>
                                                +{nItem.inQty}
                                              </Text>
                                            )}
                                            {nItem.outQty > 0 && (
                                              <Text style={{ fontSize: 10, color: '#f87171', fontWeight: '800' }}>
                                                -{nItem.outQty}
                                              </Text>
                                            )}
                                          </View>
                                        ))}
                                      </View>
                                    ))}
                                    {row.unassignedNotes.map((nItem, nIdx) => (
                                      <View
                                        key={`${nItem.note}_${nIdx}`}
                                        style={{
                                          flexDirection: 'row',
                                          alignItems: 'center',
                                          flexWrap: 'wrap',
                                          gap: 4,
                                          paddingHorizontal: 7,
                                          paddingVertical: 3,
                                          borderRadius: 6,
                                          backgroundColor: 'rgba(245, 158, 11, 0.14)',
                                          alignSelf: 'flex-start',
                                        }}
                                      >
                                        <Text style={{ fontSize: 10, color: '#fbbf24', fontWeight: '700' }}>
                                          💬 {nItem.note}:
                                        </Text>
                                        {nItem.inQty > 0 && (
                                          <Text style={{ fontSize: 10, color: '#4ade80', fontWeight: '800' }}>
                                            +{nItem.inQty}
                                          </Text>
                                        )}
                                        {nItem.outQty > 0 && (
                                          <Text style={{ fontSize: 10, color: '#f87171', fontWeight: '800' }}>
                                            -{nItem.outQty}
                                          </Text>
                                        )}
                                      </View>
                                    ))}
                                  </View>
                                )}
                              </View>
                              <Text style={[styles.summaryTd, { flex: 1, textAlign: 'right', color: '#4ade80', fontWeight: '800' }]}>+{row.inQty}</Text>
                              <Text style={[styles.summaryTd, { flex: 1, textAlign: 'right', color: '#f87171', fontWeight: '800' }]}>-{row.outQty}</Text>
                            </View>
                            );
                          })}
                        </View>
                      )}
                    </View>
                  )}
                </View>

                {/* 2. Tổng hợp theo Đơn vị tính */}
                <View style={styles.accordionCard}>
                  <TouchableOpacity
                    onPress={() => setExpandUnitSummary(prev => !prev)}
                    style={styles.accordionHeader}
                    activeOpacity={0.7}
                  >
                    <View style={styles.accordionHeaderLeft}>
                      <Ionicons name="layers-outline" size={16} color="#818cf8" />
                      <Text style={styles.accordionTitle}>2. Tổng hợp theo Đơn Vị Tính</Text>
                      <View style={styles.accordionBadge}>
                        <Text style={styles.accordionBadgeText}>{unitSummaryList.length} ĐVT</Text>
                      </View>
                    </View>
                    <Ionicons
                      name={expandUnitSummary ? 'chevron-up' : 'chevron-down'}
                      size={18}
                      color="#94a3b8"
                    />
                  </TouchableOpacity>

                  {expandUnitSummary && (
                    <View style={styles.accordionBody}>
                      {unitSummaryList.length === 0 ? (
                        <Text style={styles.emptyText}>Chưa có phát sinh số liệu trong ca này.</Text>
                      ) : (
                        <View style={styles.summaryTable}>
                          <View style={styles.summaryTableHeader}>
                            <Text style={[styles.summaryTh, { flex: 2 }]}>Đơn vị</Text>
                            <Text style={[styles.summaryTh, { flex: 1, textAlign: 'right', color: '#4ade80' }]}>Nhập (+)</Text>
                            <Text style={[styles.summaryTh, { flex: 1, textAlign: 'right', color: '#f87171' }]}>Xuất (-)</Text>
                          </View>
                          {unitSummaryList.map(row => (
                            <View key={row.unit} style={styles.summaryTableRow}>
                              <Text style={[styles.summaryTd, { flex: 2, fontWeight: '700', color: '#f8fafc' }]}>{row.unit}</Text>
                              <Text style={[styles.summaryTd, { flex: 1, textAlign: 'right', color: '#4ade80', fontWeight: '800' }]}>+{row.inQty}</Text>
                              <Text style={[styles.summaryTd, { flex: 1, textAlign: 'right', color: '#f87171', fontWeight: '800' }]}>-{row.outQty}</Text>
                            </View>
                          ))}
                        </View>
                      )}
                    </View>
                  )}
                </View>

                {/* 3. Các lần chốt ca tạm */}
                <View style={styles.accordionCard}>
                  <TouchableOpacity
                    onPress={() => setExpandSubShiftsSummary(prev => !prev)}
                    style={styles.accordionHeader}
                    activeOpacity={0.7}
                  >
                    <View style={styles.accordionHeaderLeft}>
                      <Ionicons name="time-outline" size={16} color="#f59e0b" />
                      <Text style={styles.accordionTitle}>3. Các Lần Chốt Ca Tạm</Text>
                      <View style={[styles.accordionBadge, { backgroundColor: 'rgba(245, 158, 11, 0.2)' }]}>
                        <Text style={[styles.accordionBadgeText, { color: '#fbbf24' }]}>{effectiveSubShifts.length} Đợt</Text>
                      </View>
                    </View>
                    <Ionicons
                      name={expandSubShiftsSummary ? 'chevron-up' : 'chevron-down'}
                      size={18}
                      color="#94a3b8"
                    />
                  </TouchableOpacity>

                  {expandSubShiftsSummary && (
                    <View style={styles.accordionBody}>
                      {effectiveSubShifts.length === 0 ? (
                        <Text style={styles.emptyText}>Công việc này không có đợt chốt ca tạm nào.</Text>
                      ) : (
                        <View style={{ gap: 8 }}>
                          {effectiveSubShifts.map((ss: any) => {
                            const isSubExpanded = !!expandedSubShiftIds[ss.id];
                            const subLines: JournalRecord[] = ss._subLines || [];
                            const subProdsMap: Record<string, { name: string; unit: string; inQty: number; outQty: number; count: number }> = {};
                            if (subLines.length > 0) {
                              subLines.forEach(j => {
                                const name = (j.item_name || '').trim() || 'Hàng hóa';
                                const u = standardizeUnitLabel((j.unit || 'Thùng (20kg)').trim());
                                const key = `${name}___${u}`;
                                if (!subProdsMap[key]) subProdsMap[key] = { name, unit: u, inQty: 0, outQty: 0, count: 0 };
                                const isImp = j.to_department === 'Kho' || (j.notes && j.notes.includes('Nhập kho'));
                                const q = Number(j.quantity_sent || (j as any).result_quantity || 0);
                                if (isImp) subProdsMap[key].inQty += q;
                                else subProdsMap[key].outQty += q;
                                subProdsMap[key].count += 1;
                              });
                            } else {
                              Object.values(ss.summary_data?.products_summary || {}).forEach((p: any) => {
                                const name = p.product_name || 'Hàng hóa';
                                const u = standardizeUnitLabel((p.unit || 'Thùng').trim());
                                const key = `${name}___${u}`;
                                subProdsMap[key] = {
                                  name,
                                  unit: u,
                                  inQty: Number(p.in_qty ?? p.received ?? 0),
                                  outQty: Number(p.out_qty ?? p.sent ?? 0),
                                  count: Number(p.count ?? (p.in_count || 0) + (p.out_count || 0)),
                                };
                              });
                            }
                            const subProds = Object.values(subProdsMap);
                            const totalIn = subProds.reduce((s, p) => s + p.inQty, 0);
                            const totalOut = subProds.reduce((s, p) => s + p.outQty, 0);
                            const totalCount = subLines.length > 0 ? subLines.length : (ss.summary_data?.total_records ?? subProds.reduce((s, p) => s + p.count, 0));

                            return (
                              <View
                                key={ss.id}
                                style={{
                                  borderRadius: 10,
                                  backgroundColor: '#0f172a',
                                  borderWidth: 1,
                                  borderColor: '#334155',
                                  overflow: 'hidden',
                                }}
                              >
                                <TouchableOpacity
                                  onPress={() => toggleSubShiftItem(ss.id)}
                                  activeOpacity={0.75}
                                  style={{ padding: 10, gap: 6 }}
                                >
                                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, flexWrap: 'wrap' }}>
                                      <Text style={[styles.subShiftSummaryTitle, { color: '#fbbf24' }]}>
                                        Lần chốt tạm #{ss.sub_shift_number}
                                      </Text>
                                      {ss.is_auto_final && (
                                        <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, backgroundColor: 'rgba(99,102,241,0.2)', borderWidth: 1, borderColor: 'rgba(99,102,241,0.4)' }}>
                                          <Text style={{ fontSize: 10, color: '#a5b4fc', fontWeight: '700' }}>
                                            {shift.status === 'closed' ? 'Đợt cuối ca' : 'Đợt đang nhập'}
                                          </Text>
                                        </View>
                                      )}
                                    </View>
                                    <Ionicons
                                      name={isSubExpanded ? 'chevron-up' : 'chevron-down'}
                                      size={16}
                                      color="#94a3b8"
                                    />
                                  </View>

                                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                                    <Text style={styles.subShiftSummaryTime}>
                                      {formatCompactRange(ss.from_time, ss.to_time)}
                                    </Text>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8, backgroundColor: '#1e293b' }}>
                                      <Text style={{ fontSize: 11, fontWeight: '800', color: '#4ade80' }}>+{totalIn}</Text>
                                      <Text style={{ fontSize: 11, color: '#475569' }}>|</Text>
                                      <Text style={{ fontSize: 11, fontWeight: '800', color: '#f87171' }}>-{totalOut}</Text>
                                      <Text style={{ fontSize: 11, color: '#475569' }}>|</Text>
                                      <Text style={{ fontSize: 11, fontWeight: '700', color: '#cbd5e1' }}>{totalCount} đợt</Text>
                                    </View>
                                  </View>
                                </TouchableOpacity>

                                {isSubExpanded && (
                                  <View style={{ padding: 10, paddingTop: 6, borderTopWidth: 1, borderTopColor: '#1e293b', gap: 8 }}>
                                    <Text style={{ fontSize: 10, fontWeight: '800', color: '#94a3b8', textTransform: 'uppercase' }}>
                                      Hàng hóa giao nhận trong đợt #{ss.sub_shift_number}
                                    </Text>
                                    {subProds.length === 0 ? (
                                      <Text style={styles.emptyText}>Không có phát sinh sản phẩm trong đợt này.</Text>
                                    ) : (
                                      <View style={{ borderRadius: 8, backgroundColor: '#1e293b', paddingHorizontal: 8 }}>
                                        {subProds.map((p, pIdx) => {
                                          const subProdItems = getSubShiftProductImages(p.name, subLines, ss.from_time, ss.to_time)
                                            .map(img => ({
                                              uri: getOperationImageDisplayUrl(img),
                                              direction: (img.direction === 'in' || img.direction === 'out' ? img.direction : null) as 'in' | 'out' | null,
                                            }))
                                            .filter(x => Boolean(x.uri));
                                          return (
                                          <View
                                            key={`${p.name}_${p.unit}_${pIdx}`}
                                            style={{
                                              flexDirection: 'row',
                                              alignItems: 'center',
                                              paddingVertical: 6,
                                              borderBottomWidth: pIdx < subProds.length - 1 ? 1 : 0,
                                              borderBottomColor: '#334155',
                                            }}
                                          >
                                            <View style={{ flex: 3, paddingRight: 6 }}>
                                              <Text style={{ fontSize: 12, fontWeight: '700', color: '#f8fafc' }} numberOfLines={2}>
                                                {p.name}
                                              </Text>
                                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 }}>
                                                <Text style={{ fontSize: 10, color: '#a5b4fc', fontWeight: '700' }}>{p.unit}</Text>
                                                {subProdItems.length > 0 && (
                                                  <TouchableOpacity
                                                    onPress={() =>
                                                      setPreviewContext({
                                                        uris: subProdItems.map(x => x.uri),
                                                        items: subProdItems,
                                                        index: 0,
                                                        title: `${p.name} (Đợt #${ss.sub_shift_number})`,
                                                        showDirectionFilter: true,
                                                        directionFilter: 'all',
                                                      })
                                                    }
                                                    style={{
                                                      flexDirection: 'row',
                                                      alignItems: 'center',
                                                      gap: 3,
                                                      paddingHorizontal: 6,
                                                      paddingVertical: 2,
                                                      borderRadius: 6,
                                                      backgroundColor: 'rgba(56, 189, 248, 0.16)',
                                                      borderWidth: 1,
                                                      borderColor: 'rgba(56, 189, 248, 0.35)',
                                                    }}
                                                  >
                                                    <Ionicons name="camera-outline" size={11} color="#38bdf8" />
                                                    <Text style={{ fontSize: 10, color: '#38bdf8', fontWeight: '800' }}>
                                                      {subProdItems.length} ảnh
                                                    </Text>
                                                  </TouchableOpacity>
                                                )}
                                              </View>
                                            </View>
                                            <Text style={{ flex: 1, textAlign: 'right', fontSize: 12, fontWeight: '800', color: '#4ade80' }}>
                                              +{p.inQty}
                                            </Text>
                                            <Text style={{ flex: 1, textAlign: 'right', fontSize: 12, fontWeight: '800', color: '#f87171' }}>
                                              -{p.outQty}
                                            </Text>
                                            <Text style={{ width: 42, textAlign: 'right', fontSize: 10, color: '#94a3b8' }}>
                                              {p.count} đợt
                                            </Text>
                                          </View>
                                          );
                                        })}
                                      </View>
                                    )}
                                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                                      <Text style={{ fontSize: 11, color: '#94a3b8' }}>
                                        Người bàn giao: <Text style={{ color: '#e2e8f0', fontWeight: '700' }}>{ss.closed_by_name || 'Nhân viên'}</Text>
                                      </Text>
                                      {!!ss.notes && (
                                        <Text style={{ fontSize: 11, color: '#94a3b8', fontStyle: 'italic' }}>
                                          &ldquo;{ss.notes}&rdquo;
                                        </Text>
                                      )}
                                    </View>
                                  </View>
                                )}
                              </View>
                            );
                          })}
                        </View>
                      )}
                    </View>
                  )}
                </View>
              </View>
            )}

            {/* ── TAB 2: LỊCH SỬ CÁC ĐỢT PHÁT SINH ── */}
            {activeTab === 'feed' && (
              <View style={{ gap: 8 }}>
                {/* 3 Nút lọc */}
                <View style={styles.filterPillsRow}>
                  <TouchableOpacity
                    onPress={() => setJournalFilter('all')}
                    style={[styles.filterPill, journalFilter === 'all' && styles.filterPillAllActive]}
                  >
                    <Text style={[styles.filterPillText, journalFilter === 'all' && styles.filterPillTextWhite]}>
                      Tất cả ({journals.length})
                    </Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    onPress={() => setJournalFilter('in')}
                    style={[styles.filterPill, journalFilter === 'in' && styles.filterPillInActive]}
                  >
                    <Text style={[styles.filterPillArrow, journalFilter === 'in' ? styles.filterPillTextWhite : { color: '#4ade80' }]}>↙</Text>
                    <Text style={[styles.filterPillText, journalFilter === 'in' ? styles.filterPillTextWhite : { color: '#4ade80' }]}>
                      Nhập ({journals.filter(l => l.to_department === 'Kho' || (l.notes && l.notes.includes('Nhập kho'))).length})
                    </Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    onPress={() => setJournalFilter('out')}
                    style={[styles.filterPill, journalFilter === 'out' && styles.filterPillOutActive]}
                  >
                    <Text style={[styles.filterPillArrow, journalFilter === 'out' ? styles.filterPillTextWhite : { color: '#f87171' }]}>↗</Text>
                    <Text style={[styles.filterPillText, journalFilter === 'out' ? styles.filterPillTextWhite : { color: '#f87171' }]}>
                      Xuất ({journals.filter(l => l.to_department !== 'Kho' && (!l.notes || !l.notes.includes('Nhập kho'))).length})
                    </Text>
                  </TouchableOpacity>
                </View>

                {filteredJournals.length === 0 ? (
                  <View style={styles.centerBox}>
                    <Text style={styles.emptyText}>Không có lượt ghi nhận nào khớp bộ lọc.</Text>
                  </View>
                ) : (
                  filteredJournals.map(record => {
                    const isImport = record.to_department === 'Kho' || (record.notes && record.notes.includes('Nhập kho'));
                    const userNote = cleanUserNotes(record.notes);
                    const rawUnit = record.unit || 'Thùng (20kg)';
                    const stdUnit = standardizeUnitLabel(rawUnit);

                    return (
                      <View key={record.id} style={styles.journalRow}>
                        <View style={[styles.arrowCircle, isImport ? styles.arrowCircleIn : styles.arrowCircleOut]}>
                          <Text style={[styles.arrowCircleText, isImport ? styles.arrowCircleTextIn : styles.arrowCircleTextOut]}>
                            {isImport ? '↙' : '↗'}
                          </Text>
                        </View>

                        <View style={{ flex: 1, minWidth: 0 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                            <Text style={[styles.journalItemName, { flex: 1 }]} numberOfLines={2}>
                              {record.item_name}
                            </Text>
                            <TouchableOpacity
                              onPress={() => {
                                setJournalTarget({
                                  id: record.id,
                                  itemName: record.item_name,
                                  quantity: record.quantity_sent,
                                  unit: stdUnit,
                                  direction: isImport ? 'in' : 'out',
                                });
                                setIsImagesVisible(true);
                              }}
                              style={{
                                padding: 5,
                                borderRadius: 8,
                                backgroundColor: 'rgba(56, 189, 248, 0.12)',
                                borderWidth: 1,
                                borderColor: 'rgba(56, 189, 248, 0.35)',
                              }}
                            >
                              <Ionicons name="camera-outline" size={14} color="#38bdf8" />
                            </TouchableOpacity>
                          </View>

                          <View style={styles.journalRowMid}>
                            <View style={[styles.qtyBadge, isImport ? styles.qtyBadgeIn : styles.qtyBadgeOut]}>
                              <Text style={[styles.qtyBadgeText, isImport ? styles.qtyBadgeTextIn : styles.qtyBadgeTextOut]}>
                                {isImport ? `+${record.quantity_sent}` : `-${record.quantity_sent}`} {stdUnit}
                              </Text>
                            </View>
                          </View>

                          <Text style={styles.journalMetaText}>
                            {formatDateTime(record.sent_at)} • {record.sent_by_name || 'Nhân viên'}
                            {userNote ? ` • 💬 ${userNote}` : ''}
                          </Text>

                          {(() => {
                            const rowUris = shiftImages
                              .filter(img => img.journal_id === record.id)
                              .map(img => getOperationImageDisplayUrl(img))
                              .filter(Boolean);
                            if (rowUris.length === 0) return null;
                            return (
                              <ScrollView
                                horizontal
                                showsHorizontalScrollIndicator={false}
                                style={{ marginTop: 8 }}
                                contentContainerStyle={{ gap: 6 }}
                              >
                                {rowUris.map((uri, imgIdx) => (
                                  <TouchableOpacity
                                    key={imgIdx}
                                    onPress={() =>
                                      setPreviewContext({
                                        uris: rowUris,
                                        index: imgIdx,
                                        title: record.item_name,
                                      })
                                    }
                                    style={{
                                      width: 54,
                                      height: 54,
                                      borderRadius: 8,
                                      overflow: 'hidden',
                                      borderWidth: 1,
                                      borderColor: '#334155',
                                      backgroundColor: '#0f172a',
                                    }}
                                  >
                                    <Image
                                      source={{ uri }}
                                      style={{ width: '100%', height: '100%' }}
                                      resizeMode="cover"
                                    />
                                  </TouchableOpacity>
                                ))}
                              </ScrollView>
                            );
                          })()}
                        </View>
                      </View>
                    );
                  })
                )}
              </View>
            )}
          </ScrollView>
        )}

        {/* ── FOOTER HÀNH ĐỘNG: MỞ LẠI CA / XÓA CA ── */}
        <View style={[styles.footerBar, { paddingBottom: Math.max(insets.bottom, 12) + 8 }]}>
          <TouchableOpacity
            onPress={handleReopen}
            style={styles.reopenBtn}
            disabled={actionLoading}
          >
            <Ionicons name="play-outline" size={16} color="#fff" />
            <Text style={styles.reopenBtnText}>Mở Lại Công Việc</Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={handleDelete}
            style={styles.deleteBtn}
            disabled={actionLoading}
          >
            <Ionicons name="trash-outline" size={16} color="#f43f5e" />
          </TouchableOpacity>
        </View>
      </View>

      <OperationImagesModal
        visible={isImagesVisible}
        shift={shift}
        user={user}
        journalTarget={journalTarget}
        onClose={() => {
          setIsImagesVisible(false);
          setJournalTarget(null);
        }}
        onChanged={(count) => {
          setImageCount(count);
          if (shift?.id) {
            getShiftOperationImages(shift.id)
              .then(setShiftImages)
              .catch(() => {});
          }
        }}
      />

      <Modal
        visible={!!previewContext}
        transparent
        animationType="fade"
        onRequestClose={() => setPreviewContext(null)}
      >
        {previewContext && (() => {
          const { uris, items, index: rawIdx, title, showDirectionFilter, directionFilter = 'all' } = previewContext;
          const allItems = items || uris.map(uri => ({ uri, direction: null as 'in' | 'out' | null }));
          const inCount = allItems.filter(x => x.direction === 'in').length;
          const outCount = allItems.filter(x => x.direction === 'out').length;
          const navItems =
            directionFilter === 'in'
              ? allItems.filter(x => x.direction === 'in')
              : directionFilter === 'out'
                ? allItems.filter(x => x.direction === 'out')
                : allItems;
          const curIdx = Math.min(rawIdx, Math.max(0, navItems.length - 1));
          const curItem = navItems[curIdx];
          const curUri = curItem?.uri;
          const hasPrev = curIdx > 0;
          const hasNext = curIdx < navItems.length - 1;
          return (
            <View
              style={{
                flex: 1,
                backgroundColor: 'rgba(0,0,0,0.94)',
                justifyContent: 'center',
                alignItems: 'center',
                padding: 16,
              }}
            >
              <View
                style={{
                  position: 'absolute',
                  top: Math.max(insets.top, 20) + 14,
                  left: 16,
                  right: 64,
                  zIndex: 10,
                  flexDirection: 'row',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 6,
                }}
              >
                <View
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 16,
                    backgroundColor: 'rgba(30,41,59,0.85)',
                  }}
                >
                  <Text style={{ color: '#fff', fontSize: 12, fontWeight: '800' }}>
                    {navItems.length > 0 ? `${curIdx + 1} / ${navItems.length}` : '0 / 0'}
                  </Text>
                </View>
                {curItem?.direction === 'in' && (
                  <View style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 10, backgroundColor: '#10b981' }}>
                    <Text style={{ color: '#fff', fontSize: 10, fontWeight: '800' }}>NHẬP</Text>
                  </View>
                )}
                {curItem?.direction === 'out' && (
                  <View style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 10, backgroundColor: '#f43f5e' }}>
                    <Text style={{ color: '#fff', fontSize: 10, fontWeight: '800' }}>XUẤT</Text>
                  </View>
                )}
                {!!title && (
                  <Text style={{ color: '#e2e8f0', fontSize: 12, fontWeight: '700', maxWidth: 160 }} numberOfLines={1}>
                    {title}
                  </Text>
                )}
              </View>

              <TouchableOpacity
                onPress={() => setPreviewContext(null)}
                style={{
                  position: 'absolute',
                  top: Math.max(insets.top, 20) + 10,
                  right: 16,
                  zIndex: 10,
                  width: 40,
                  height: 40,
                  borderRadius: 20,
                  backgroundColor: 'rgba(30,41,59,0.85)',
                  justifyContent: 'center',
                  alignItems: 'center',
                }}
              >
                <Ionicons name="close" size={24} color="#fff" />
              </TouchableOpacity>

              {showDirectionFilter && (
                <View
                  style={{
                    position: 'absolute',
                    top: Math.max(insets.top, 20) + 60,
                    zIndex: 10,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    padding: 4,
                    borderRadius: 20,
                    backgroundColor: 'rgba(15,23,42,0.9)',
                    borderWidth: 1,
                    borderColor: 'rgba(148,163,184,0.25)',
                  }}
                >
                  {[
                    { key: 'all', label: `Tất cả (${allItems.length})` },
                    { key: 'in', label: `Nhập (${inCount})` },
                    { key: 'out', label: `Xuất (${outCount})` },
                  ].map(tab => {
                    const active = directionFilter === tab.key;
                    const bgColor = active
                      ? tab.key === 'in'
                        ? '#10b981'
                        : tab.key === 'out'
                          ? '#f43f5e'
                          : '#0284c7'
                      : 'transparent';
                    return (
                      <TouchableOpacity
                        key={tab.key}
                        onPress={() =>
                          setPreviewContext(prev =>
                            prev ? { ...prev, directionFilter: tab.key as any, index: 0 } : null
                          )
                        }
                        style={{
                          paddingHorizontal: 12,
                          paddingVertical: 5,
                          borderRadius: 16,
                          backgroundColor: bgColor,
                        }}
                      >
                        <Text style={{ color: active ? '#fff' : '#cbd5e1', fontSize: 12, fontWeight: '800' }}>
                          {tab.label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}

              {hasPrev && (
                <TouchableOpacity
                  onPress={() => setPreviewContext(prev => (prev ? { ...prev, index: Math.max(0, curIdx - 1) } : null))}
                  style={{
                    position: 'absolute',
                    left: 12,
                    top: '50%',
                    marginTop: -22,
                    zIndex: 10,
                    width: 44,
                    height: 44,
                    borderRadius: 22,
                    backgroundColor: 'rgba(15,23,42,0.8)',
                    borderWidth: 1,
                    borderColor: 'rgba(255,255,255,0.25)',
                    justifyContent: 'center',
                    alignItems: 'center',
                  }}
                >
                  <Ionicons name="chevron-back" size={26} color="#fff" />
                </TouchableOpacity>
              )}

              {curUri ? (
                <Image
                  source={{ uri: curUri }}
                  style={{ width: '100%', height: '74%', marginTop: showDirectionFilter ? 36 : 0 }}
                  resizeMode="contain"
                />
              ) : (
                <View style={{ paddingHorizontal: 20, paddingVertical: 16, borderRadius: 12, backgroundColor: 'rgba(30,41,59,0.85)' }}>
                  <Text style={{ color: '#cbd5e1', fontSize: 13, fontWeight: '700' }}>
                    Không có ảnh {directionFilter === 'in' ? 'Nhập' : 'Xuất'} nào cho sản phẩm này.
                  </Text>
                </View>
              )}

              {hasNext && (
                <TouchableOpacity
                  onPress={() => setPreviewContext(prev => (prev ? { ...prev, index: curIdx + 1 } : null))}
                  style={{
                    position: 'absolute',
                    right: 12,
                    top: '50%',
                    marginTop: -22,
                    zIndex: 10,
                    width: 44,
                    height: 44,
                    borderRadius: 22,
                    backgroundColor: 'rgba(15,23,42,0.8)',
                    borderWidth: 1,
                    borderColor: 'rgba(255,255,255,0.25)',
                    justifyContent: 'center',
                    alignItems: 'center',
                  }}
                >
                  <Ionicons name="chevron-forward" size={26} color="#fff" />
                </TouchableOpacity>
              )}
            </View>
          );
        })()}
      </Modal>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0f172a',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingTop: 14,
    paddingBottom: 10,
    backgroundColor: '#1e293b',
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
    gap: 10,
  },
  backBtn: {
    padding: 6,
  },
  closeBtn: {
    padding: 6,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#f8fafc',
  },
  headerSubtitle: {
    fontSize: 11,
    color: '#94a3b8',
  },
  badgeDone: {
    backgroundColor: '#14532d',
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 4,
  },
  badgeDoneText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#4ade80',
  },
  infoCard: {
    backgroundColor: '#1e293b',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
    gap: 4,
  },
  overnightNoticeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    backgroundColor: 'rgba(245, 158, 11, 0.15)',
    borderRadius: 6,
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.35)',
    marginTop: 2,
  },
  overnightNoticeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#fbbf24',
    flexShrink: 1,
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  infoText: {
    fontSize: 11,
    color: '#94a3b8',
  },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: '#0f172a',
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
  },
  tabBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabBtnActive: {
    borderBottomColor: '#6366f1',
    backgroundColor: '#1e293b',
  },
  tabBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#94a3b8',
  },
  tabBtnTextActive: {
    color: '#f8fafc',
    fontWeight: '800',
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 40,
  },
  loadingText: {
    fontSize: 12,
    color: '#94a3b8',
    marginTop: 8,
  },
  emptyText: {
    fontSize: 12,
    color: '#64748b',
    textAlign: 'center',
    paddingVertical: 10,
    fontStyle: 'italic',
  },
  accordionCard: {
    backgroundColor: '#0f172a',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#334155',
    overflow: 'hidden',
  },
  accordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#1e293b',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  accordionHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
  },
  accordionTitle: {
    fontSize: 12,
    fontWeight: '800',
    color: '#f8fafc',
    letterSpacing: 0.3,
  },
  accordionBadge: {
    backgroundColor: 'rgba(99, 102, 241, 0.2)',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  accordionBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#a5b4fc',
  },
  accordionBody: {
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: '#334155',
  },
  summaryTable: {
    backgroundColor: '#0f172a',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
    overflow: 'hidden',
  },
  summaryTableHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1e293b',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
  },
  summaryTh: {
    fontSize: 11,
    fontWeight: '800',
    color: '#94a3b8',
  },
  summaryTableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#1e293b',
  },
  summaryTd: {
    fontSize: 11,
    color: '#cbd5e1',
  },
  subShiftSummaryBox: {
    backgroundColor: '#0f172a',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
    padding: 10,
    gap: 8,
  },
  subShiftSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#1e293b',
    paddingBottom: 6,
  },
  subShiftSummaryTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#f59e0b',
  },
  subShiftSummaryTime: {
    fontSize: 10,
    color: '#94a3b8',
    marginTop: 2,
  },
  filterPillsRow: {
    flexDirection: 'row',
    backgroundColor: '#1e293b',
    borderRadius: 10,
    padding: 4,
    gap: 4,
    marginBottom: 6,
  },
  filterPill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 6,
    borderRadius: 8,
  },
  filterPillAllActive: {
    backgroundColor: '#334155',
  },
  filterPillInActive: {
    backgroundColor: '#16a34a',
  },
  filterPillOutActive: {
    backgroundColor: '#dc2626',
  },
  filterPillText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#94a3b8',
  },
  filterPillTextWhite: {
    color: '#fff',
  },
  filterPillArrow: {
    fontSize: 12,
    fontWeight: '900',
  },
  journalRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: '#1e293b',
    borderRadius: 12,
    padding: 10,
    borderWidth: 1,
    borderColor: '#334155',
  },
  arrowCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  arrowCircleIn: {
    backgroundColor: 'rgba(34, 197, 94, 0.15)',
  },
  arrowCircleOut: {
    backgroundColor: 'rgba(239, 68, 68, 0.15)',
  },
  arrowCircleText: {
    fontSize: 14,
    fontWeight: '900',
    lineHeight: 16,
  },
  arrowCircleTextIn: {
    color: '#22c55e',
  },
  arrowCircleTextOut: {
    color: '#ef4444',
  },
  journalItemName: {
    fontSize: 13,
    fontWeight: '700',
    color: '#f8fafc',
    lineHeight: 18,
  },
  journalRowMid: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 4,
  },
  qtyBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  qtyBadgeIn: {
    backgroundColor: 'rgba(34, 197, 94, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(74, 222, 128, 0.3)',
  },
  qtyBadgeOut: {
    backgroundColor: 'rgba(239, 68, 68, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(248, 113, 113, 0.3)',
  },
  qtyBadgeText: {
    fontSize: 12,
    fontWeight: '900',
  },
  qtyBadgeTextIn: {
    color: '#4ade80',
  },
  qtyBadgeTextOut: {
    color: '#f87171',
  },
  journalMetaText: {
    fontSize: 10,
    color: '#94a3b8',
    marginTop: 2,
  },
  footerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: '#1e293b',
    borderTopWidth: 1,
    borderTopColor: '#334155',
    gap: 10,
  },
  reopenBtn: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    backgroundColor: '#16a34a',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  reopenBtnText: {
    fontSize: 13,
    fontWeight: '800',
    color: '#fff',
  },
  deleteBtn: {
    width: 42,
    height: 42,
    borderRadius: 10,
    backgroundColor: 'rgba(244, 63, 94, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(244, 63, 94, 0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});

