import React, { useState, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  TouchableWithoutFeedback,
  TextInput,
  ScrollView,
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ModalNavBarSpacer } from '../common/ModalNavBarSpacer';
import { JournalRecord, ShiftProductItem, SubShift, extractLotCodeFromNotes } from '../../services/operationsService';
import { matchSearch, calculateSearchScore } from '../../utils/searchUtils';

const pad2 = (n: number) => String(n).padStart(2, '0');

function toMs(iso?: string | null): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return isNaN(t) ? 0 : t;
}

export function formatVnDate(d: Date): string {
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function formatVnTime(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function parseVnDateTime(dateStr: string, timeStr: string): Date | null {
  const dParts = dateStr.trim().split(/[/\-.]/);
  if (dParts.length !== 3) return null;
  let day: number;
  let month: number;
  let year: number;
  if (dParts[0].length === 4) {
    year = Number(dParts[0]);
    month = Number(dParts[1]);
    day = Number(dParts[2]);
  } else {
    day = Number(dParts[0]);
    month = Number(dParts[1]);
    year = Number(dParts[2]);
  }
  const tParts = timeStr.trim().split(':');
  const hh = Number(tParts[0] ?? 0);
  const mm = Number(tParts[1] ?? 0);
  const ss = Number(tParts[2] ?? 0);
  if ([day, month, year, hh, mm, ss].some(x => isNaN(x))) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
    return null;
  }
  const d = new Date(year, month - 1, day, hh, mm, ss);
  return isNaN(d.getTime()) ? null : d;
}

function computeTargetDateForSubShift(subShifts: SubShift[], targetId: string | 'current'): Date {
  if (!subShifts || subShifts.length === 0 || targetId === 'current') {
    const latest = subShifts && subShifts.length > 0 ? subShifts[subShifts.length - 1] : null;
    const nowMs = Date.now();
    const latestMs = toMs(latest?.to_time);
    if (latestMs > 0 && nowMs <= latestMs) {
      return new Date(latestMs + 60_000);
    }
    return new Date(nowMs);
  }
  const idx = subShifts.findIndex(s => s.id === targetId);
  if (idx < 0) return new Date();
  const ss = subShifts[idx];
  const lowerMs = toMs(idx > 0 ? subShifts[idx - 1]?.to_time : ss.from_time);
  const upperMs = toMs(ss.to_time);
  if (!upperMs) return new Date();
  if (!lowerMs || upperMs <= lowerMs) return new Date(upperMs);
  return new Date(upperMs - lowerMs >= 2000 ? upperMs - 1000 : upperMs);
}

function resolveSubShiftForDate(
  subShifts: SubShift[],
  d: Date | null
): { kind: 'none' | 'current' | 'sub' | 'before_first'; subShift?: SubShift } {
  if (!subShifts || subShifts.length === 0) return { kind: 'none' };
  if (!d) return { kind: 'current' };
  const ms = d.getTime();
  for (let i = 0; i < subShifts.length; i++) {
    const ss = subShifts[i];
    const toTime = toMs(ss.to_time);
    const inRange =
      i === 0
        ? ms >= toMs(ss.from_time) && ms <= toTime
        : ms > toMs(subShifts[i - 1]?.to_time) && ms <= toTime;
    if (inRange) return { kind: 'sub', subShift: ss };
  }
  const latest = subShifts[subShifts.length - 1];
  if (ms > toMs(latest.to_time)) return { kind: 'current' };
  return { kind: 'before_first', subShift: subShifts[0] };
}

interface Props {
  visible: boolean;
  mode?: 'edit' | 'add';
  record: JournalRecord | null;
  initialSubShiftId?: string | 'current' | null;
  initialLotCode?: string;
  enableLotTracking?: boolean;
  suggestedLotCodes?: string[];
  subShifts?: SubShift[];
  pinnedProducts?: ShiftProductItem[];
  allProducts?: ShiftProductItem[];
  onClose: () => void;
  onSubmit: (params: {
    mode: 'edit' | 'add';
    id?: string;
    itemName: string;
    productId?: string;
    productSku?: string;
    lotCode?: string;
    sentAt: string;
    quantity: number;
    unit: string;
    type: 'in' | 'out';
    notes?: string;
  }) => Promise<void>;
}

export default function EditJournalModal({
  visible,
  mode = 'edit',
  record,
  initialSubShiftId,
  initialLotCode,
  enableLotTracking = false,
  suggestedLotCodes = [],
  subShifts = [],
  pinnedProducts = [],
  allProducts = [],
  onClose,
  onSubmit,
}: Props) {
  const [itemName, setItemName] = useState('');
  const [selectedProd, setSelectedProd] = useState<ShiftProductItem | null>(null);
  const [productSearch, setProductSearch] = useState('');
  const [showPicker, setShowPicker] = useState(false);
  const [dateStr, setDateStr] = useState('');
  const [timeStr, setTimeStr] = useState('');
  const [quantity, setQuantity] = useState('');
  const [unit, setUnit] = useState('Thùng (20kg)');
  const [type, setType] = useState<'in' | 'out'>('in');
  const [lotCode, setLotCode] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  useEffect(() => {
    const showSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      e => setKeyboardHeight(e.endCoordinates?.height || 0)
    );
    const hideSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setKeyboardHeight(0)
    );
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    setSubmitting(false);
    setProductSearch('');
    if (mode === 'add') {
      const targetDate = computeTargetDateForSubShift(subShifts, initialSubShiftId || 'current');
      setItemName('');
      setSelectedProd(null);
      setShowPicker(true);
      setDateStr(formatVnDate(targetDate));
      setTimeStr(formatVnTime(targetDate));
      setQuantity('1');
      setUnit('Thùng (20kg)');
      setType('in');
      setLotCode(initialLotCode || '');
      setNotes('');
      return;
    }
    if (!record) return;
    const matched =
      pinnedProducts.find(p => p.name === record.item_name) ||
      allProducts.find(p => p.name === record.item_name) ||
      null;
    setItemName(record.item_name || '');
    setSelectedProd(matched);
    setShowPicker(false);
    const d = record.sent_at ? new Date(record.sent_at) : new Date();
    const safeD = isNaN(d.getTime()) ? new Date() : d;
    setDateStr(formatVnDate(safeD));
    setTimeStr(formatVnTime(safeD));
    setQuantity(String(record.quantity_sent || (record as any).result_quantity || ''));
    setUnit(record.unit || 'Thùng (20kg)');
    const isImport = record.to_department === 'Kho' || (record.notes && record.notes.includes('Nhập kho'));
    setType(isImport ? 'in' : 'out');
    setLotCode(extractLotCodeFromNotes(record.notes));
    const cleanNote = (record.notes || '')
      .replace(/\[CV_ID:\s*[^\]]+\]/gi, '')
      .replace(/\[PID:\s*[^\]]+\]/gi, '')
      .replace(/\[SKU:\s*[^\]]*\]/gi, '')
      .replace(/\[LOT:\s*[^\]]*\]/gi, '')
      .replace(/\[CV:\s*[^\]]+\]/gi, '')
      .replace(/Nhập kho|Xuất kho/gi, '')
      .replace(/^[\s-]+/, '')
      .trim();
    setNotes(cleanNote);
  }, [visible, mode, record?.id, initialSubShiftId, initialLotCode]);

  const searchSuggestions = useMemo(() => {
    const q = productSearch.trim();
    if (!q) {
      const seen = new Set<string>();
      const list: Array<ShiftProductItem & { _isPinned?: boolean }> = [];
      for (const p of pinnedProducts) {
        if (!seen.has(p.name)) {
          seen.add(p.name);
          list.push({ ...p, _isPinned: true });
        }
      }
      for (const p of allProducts) {
        if (list.length >= 12) break;
        if (!seen.has(p.name)) {
          seen.add(p.name);
          list.push({ ...p, _isPinned: false });
        }
      }
      return list;
    }
    const poolMap = new Map<string, ShiftProductItem & { _isPinned?: boolean }>();
    for (const p of allProducts) poolMap.set(p.id || p.name, { ...p, _isPinned: false });
    for (const p of pinnedProducts) poolMap.set(p.id || p.name, { ...p, _isPinned: true });
    return Array.from(poolMap.values())
      .filter(p => matchSearch(p, q))
      .sort((a, b) => {
        const diff = calculateSearchScore(b, q) - calculateSearchScore(a, q);
        if (diff !== 0) return diff;
        return (b._isPinned ? 1 : 0) - (a._isPinned ? 1 : 0);
      })
      .slice(0, 15);
  }, [productSearch, pinnedProducts, allProducts]);

  if (!visible || (mode === 'edit' && !record)) return null;

  const parsedDate = parseVnDateTime(dateStr, timeStr);
  const resolvedBatch = resolveSubShiftForDate(subShifts, parsedDate);

  const shiftDateByDays = (deltaDays: number) => {
    const base = parsedDate || new Date();
    const next = new Date(base.getTime() + deltaDays * 86_400_000);
    setDateStr(formatVnDate(next));
  };

  const handleSelectBatch = (targetId: string | 'current') => {
    const d = computeTargetDateForSubShift(subShifts, targetId);
    setDateStr(formatVnDate(d));
    setTimeStr(formatVnTime(d));
  };

  const handleSelectProduct = (p: ShiftProductItem) => {
    setSelectedProd(p);
    setItemName(p.name);
    const pUnits = p.available_units || [];
    const thung = pUnits.find(u => u.toLowerCase().includes('thùng') || u.toLowerCase().startsWith('thung'));
    const preferred = thung || p.unit || pUnits[0];
    if (preferred) setUnit(preferred);
    setProductSearch('');
    setShowPicker(false);
  };

  const handleSave = async () => {
    const cleanName = itemName.trim();
    if (!cleanName) {
      Alert.alert('Thiếu sản phẩm', 'Vui lòng chọn hoặc nhập tên sản phẩm.');
      return;
    }
    const qtyNum = parseFloat(quantity);
    if (!qtyNum || qtyNum <= 0) {
      Alert.alert('Sai số lượng', 'Vui lòng nhập số lượng hợp lệ lớn hơn 0.');
      return;
    }
    if (!parsedDate) {
      Alert.alert('Sai định dạng ngày giờ', 'Vui lòng nhập ngày theo dạng DD/MM/YYYY và giờ HH:mm:ss.');
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({
        mode,
        id: record?.id,
        itemName: cleanName,
        productId: selectedProd?.id,
        productSku: selectedProd?.sku || undefined,
        lotCode: lotCode.trim(),
        sentAt: parsedDate.toISOString(),
        quantity: qtyNum,
        unit,
        type,
        notes: notes.trim() || undefined,
      });
      onClose();
    } catch (e: any) {
      Alert.alert('Lỗi lưu số liệu', e?.message || String(e));
    } finally {
      setSubmitting(false);
    }
  };

  const prodUnits = selectedProd?.available_units || (selectedProd?.unit ? [selectedProd.unit] : []);
  const commonUnits = Array.from(
    new Set([unit, ...prodUnits, 'Thùng (20kg)', 'Kg', 'Thùng', 'Bao', 'Hộp', 'Túi'].filter(Boolean))
  );
  const isAdd = mode === 'add';

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={[styles.overlay, { paddingBottom: keyboardHeight }]}>
          <TouchableWithoutFeedback>
            <View style={[styles.sheetContainer, { paddingBottom: 16, maxHeight: '92%' }]}>
              <View style={styles.handle} />

              <View style={styles.header}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.title}>
                    {isAdd ? 'Thêm Sản Phẩm Vào Đợt' : 'Chỉnh Sửa Lượt Ghi Nhận'}
                  </Text>
                  <Text style={styles.productName} numberOfLines={1}>
                    {isAdd ? 'Bổ sung dòng số liệu vào lịch sử đợt' : (record?.delivery_code || 'Ghi nhận đợt')}
                  </Text>
                </View>
                <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
                  <Ionicons name="close" size={20} color="#94a3b8" />
                </TouchableOpacity>
              </View>

              <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ paddingBottom: 8 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
                {/* 1. Sản phẩm + Tìm kiếm theo tên viết tắt (aliases) */}
                <View style={styles.formGroup}>
                  <View style={styles.labelRow}>
                    <Text style={styles.label}>Sản phẩm</Text>
                    {!!itemName && !showPicker && (
                      <TouchableOpacity onPress={() => setShowPicker(true)}>
                        <Text style={styles.changeProdLink}>Đổi sản phẩm</Text>
                      </TouchableOpacity>
                    )}
                  </View>

                  {!!itemName && !showPicker ? (
                    <View style={styles.selectedProdBox}>
                      <Text style={styles.selectedProdName}>{itemName}</Text>
                      {(selectedProd?.aliases || selectedProd?.sku) && (
                        <View style={styles.prodMetaRow}>
                          {!!selectedProd?.aliases && (
                            <View style={styles.aliasBadge}>
                              <Text style={styles.aliasBadgeText}>{selectedProd.aliases}</Text>
                            </View>
                          )}
                          {!!selectedProd?.sku && (
                            <Text style={styles.skuText}>SKU: {selectedProd.sku}</Text>
                          )}
                        </View>
                      )}
                    </View>
                  ) : (
                    <View style={{ gap: 6 }}>
                      <View style={styles.searchWrap}>
                        <Ionicons name="search" size={15} color="#94a3b8" />
                        <TextInput
                          style={styles.searchInput}
                          value={productSearch}
                          onChangeText={setProductSearch}
                          placeholder="Gõ tên viết tắt, mã SKU hoặc tên SP..."
                          placeholderTextColor="#64748b"
                        />
                        {(!!productSearch || !!itemName) && (
                          <TouchableOpacity
                            onPress={() => {
                              if (productSearch) setProductSearch('');
                              else setShowPicker(false);
                            }}
                          >
                            <Ionicons name="close-circle" size={16} color="#64748b" />
                          </TouchableOpacity>
                        )}
                      </View>

                      <View style={styles.suggestBox}>
                        {searchSuggestions.length === 0 ? (
                          <Text style={styles.emptySuggestText}>Không tìm thấy sản phẩm khớp từ khóa.</Text>
                        ) : (
                          searchSuggestions.map(p => (
                            <TouchableOpacity
                              key={p.id || p.name}
                              onPress={() => handleSelectProduct(p)}
                              style={styles.suggestRow}
                            >
                              <View style={{ flex: 1 }}>
                                <View style={styles.prodMetaRow}>
                                  {!!p.aliases && (
                                    <View style={styles.aliasBadge}>
                                      <Text style={styles.aliasBadgeText}>{p.aliases}</Text>
                                    </View>
                                  )}
                                  {p._isPinned && (
                                    <View style={styles.pinnedBadge}>
                                      <Text style={styles.pinnedBadgeText}>Đã ghim</Text>
                                    </View>
                                  )}
                                </View>
                                <Text style={styles.suggestName} numberOfLines={2}>{p.name}</Text>
                                {!!p.sku && <Text style={styles.skuText}>SKU: {p.sku}</Text>}
                              </View>
                              {itemName === p.name && <Ionicons name="checkmark" size={16} color="#818cf8" />}
                            </TouchableOpacity>
                          ))
                        )}
                        {!!productSearch.trim() && (
                          <TouchableOpacity
                            onPress={() => {
                              setSelectedProd({
                                id: `custom_${Date.now()}`,
                                name: productSearch.trim(),
                                sku: 'TỰ DO',
                                unit,
                              });
                              setItemName(productSearch.trim());
                              setProductSearch('');
                              setShowPicker(false);
                            }}
                            style={styles.customProdBtn}
                          >
                            <Ionicons name="add-circle-outline" size={15} color="#818cf8" />
                            <Text style={styles.customProdText}>
                              Dùng tên tự do &quot;{productSearch.trim()}&quot;
                            </Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    </View>
                  )}
                </View>

                {/* 2. Thuộc đợt chốt ca & Ngày giờ ghi nhận */}
                <View style={styles.timeCard}>
                  {subShifts.length > 0 && (
                    <View style={{ marginBottom: 10 }}>
                      <Text style={[styles.label, { color: '#fcd34d' }]}>Thuộc đợt chốt ca (chạm để chuyển nhanh)</Text>
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                        <TouchableOpacity
                          onPress={() => handleSelectBatch('current')}
                          style={[
                            styles.batchChip,
                            resolvedBatch.kind === 'current' && styles.batchChipActiveGreen,
                          ]}
                        >
                          <Text
                            style={[
                              styles.batchChipText,
                              resolvedBatch.kind === 'current' && styles.batchChipTextActive,
                            ]}
                          >
                            Đợt #{subShifts.length + 1} (Đang nhập)
                          </Text>
                        </TouchableOpacity>
                        {[...subShifts].reverse().map(ss => {
                          const isSel = resolvedBatch.kind === 'sub' && resolvedBatch.subShift?.id === ss.id;
                          return (
                            <TouchableOpacity
                              key={ss.id}
                              onPress={() => handleSelectBatch(ss.id)}
                              style={[styles.batchChip, isSel && styles.batchChipActiveAmber]}
                            >
                              <Text style={[styles.batchChipText, isSel && styles.batchChipTextActive]}>
                                Đợt #{ss.sub_shift_number}
                              </Text>
                            </TouchableOpacity>
                          );
                        })}
                      </ScrollView>
                    </View>
                  )}

                  <View style={styles.labelRow}>
                    <Text style={styles.label}>Ngày & Giờ ghi nhận</Text>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <TouchableOpacity onPress={() => shiftDateByDays(-1)} style={styles.quickDayBtn}>
                        <Text style={styles.quickDayText}>-1 ngày</Text>
                      </TouchableOpacity>
                      <TouchableOpacity onPress={() => shiftDateByDays(1)} style={styles.quickDayBtn}>
                        <Text style={styles.quickDayText}>+1 ngày</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => setDateStr(formatVnDate(new Date()))}
                        style={styles.quickDayBtn}
                      >
                        <Text style={styles.quickDayText}>Hôm nay</Text>
                      </TouchableOpacity>
                    </View>
                  </View>

                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <TextInput
                      style={[styles.input, { flex: 1.2, fontSize: 13 }]}
                      value={dateStr}
                      onChangeText={setDateStr}
                      placeholder="DD/MM/YYYY"
                      placeholderTextColor="#64748b"
                    />
                    <TextInput
                      style={[styles.input, { flex: 1, fontSize: 13 }]}
                      value={timeStr}
                      onChangeText={setTimeStr}
                      placeholder="HH:mm:ss"
                      placeholderTextColor="#64748b"
                    />
                  </View>

                  {!parsedDate ? (
                    <Text style={styles.warnText}>Định dạng hợp lệ: DD/MM/YYYY và HH:mm:ss</Text>
                  ) : subShifts.length > 0 ? (
                    <Text style={styles.batchHintText}>
                      {resolvedBatch.kind === 'sub' && resolvedBatch.subShift
                        ? `→ Sẽ nằm trong Lần chốt ca tạm #${resolvedBatch.subShift.sub_shift_number}`
                        : resolvedBatch.kind === 'current'
                          ? `→ Sẽ nằm trong Đợt đang nhập (#${subShifts.length + 1})`
                          : '⚠ Thời điểm này sớm hơn mốc bắt đầu của Đợt #1'}
                    </Text>
                  ) : null}
                </View>

                {/* 3. Loại thao tác (Nhập / Xuất) */}
                <View style={styles.formGroup}>
                  <Text style={styles.label}>Loại giao nhận</Text>
                  <View style={styles.typeRow}>
                    <TouchableOpacity
                      onPress={() => setType('in')}
                      style={[styles.typeBtn, type === 'in' && styles.typeBtnInActive]}
                    >
                      <Ionicons name="arrow-down" size={15} color={type === 'in' ? '#fff' : '#22c55e'} />
                      <Text style={[styles.typeBtnText, type === 'in' && styles.typeBtnTextActive]}>
                        Nhập kho (+)
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      onPress={() => setType('out')}
                      style={[styles.typeBtn, type === 'out' && styles.typeBtnOutActive]}
                    >
                      <Ionicons name="arrow-up" size={15} color={type === 'out' ? '#fff' : '#ef4444'} />
                      <Text style={[styles.typeBtnText, type === 'out' && styles.typeBtnTextActive]}>
                        Xuất kho (-)
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>

                {/* 4. Số lượng */}
                <View style={styles.formGroup}>
                  <Text style={styles.label}>Số lượng *</Text>
                  <TextInput
                    style={styles.input}
                    value={quantity}
                    onChangeText={setQuantity}
                    keyboardType="numeric"
                    placeholder="Nhập số lượng..."
                    placeholderTextColor="#64748b"
                    selectTextOnFocus
                  />
                </View>

                {/* 5. Đơn vị tính */}
                <View style={styles.formGroup}>
                  <Text style={styles.label}>Đơn vị tính</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                    {commonUnits.map(u => {
                      const isSel = unit === u;
                      return (
                        <TouchableOpacity
                          key={u}
                          onPress={() => setUnit(u)}
                          style={[styles.unitChip, isSel && styles.unitChipActive]}
                        >
                          <Text style={[styles.unitChipText, isSel && styles.unitChipTextActive]}>
                            {u}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                </View>

                {/* 5b. Số lô sản xuất */}
                {(enableLotTracking || !!lotCode) && (
                  <View style={styles.formGroup}>
                    <Text style={[styles.label, { color: '#c4b5fd' }]}>Số lô sản xuất</Text>
                    <TextInput
                      style={[styles.input, { borderColor: '#6d28d9', fontSize: 13 }]}
                      value={lotCode}
                      onChangeText={setLotCode}
                      placeholder="Nhập số lô (ví dụ: L015DD260-TN)..."
                      placeholderTextColor="#64748b"
                    />
                    {suggestedLotCodes.length > 0 && (
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, marginTop: 6 }}>
                        {suggestedLotCodes.slice(0, 8).map(c => (
                          <TouchableOpacity
                            key={c}
                            onPress={() => setLotCode(c)}
                            style={[
                              styles.unitChip,
                              lotCode.trim() === c && { backgroundColor: '#6d28d9', borderColor: '#8b5cf6' },
                            ]}
                          >
                            <Text style={[styles.unitChipText, lotCode.trim() === c && styles.unitChipTextActive]}>
                              {c}
                            </Text>
                          </TouchableOpacity>
                        ))}
                      </ScrollView>
                    )}
                  </View>
                )}

                {/* 6. Ghi chú */}
                <View style={styles.formGroup}>
                  <Text style={styles.label}>Ghi chú thêm</Text>
                  <TextInput
                    style={[styles.input, { height: 56, textAlignVertical: 'top' }]}
                    value={notes}
                    onChangeText={setNotes}
                    placeholder="Ghi chú đợt, lý do điều chỉnh..."
                    placeholderTextColor="#64748b"
                    multiline
                  />
                </View>
              </ScrollView>

              <View style={styles.btnRow}>
                <TouchableOpacity onPress={onClose} style={styles.cancelBtn}>
                  <Text style={styles.cancelBtnText}>Hủy</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={handleSave}
                  disabled={submitting || !itemName.trim()}
                  style={[
                    styles.submitBtn,
                    isAdd && { backgroundColor: '#16a34a' },
                    (!itemName.trim() || submitting) && { opacity: 0.5 },
                  ]}
                >
                  {submitting ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={styles.submitBtnText}>
                      {isAdd ? 'Thêm Vào Đợt' : 'Lưu Thay Đổi'}
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          </TouchableWithoutFeedback>
          {keyboardHeight === 0 && <ModalNavBarSpacer />}
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end',
  },
  sheetContainer: {
    backgroundColor: '#1e293b',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
    paddingBottom: 24,
    paddingTop: 8,
  },
  handle: {
    width: 36,
    height: 4,
    backgroundColor: '#475569',
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
    marginBottom: 12,
  },
  title: {
    fontSize: 15,
    fontWeight: '800',
    color: '#f8fafc',
  },
  productName: {
    fontSize: 12,
    color: '#818cf8',
    fontWeight: '600',
    marginTop: 2,
  },
  closeBtn: {
    padding: 6,
    backgroundColor: '#0f172a',
    borderRadius: 8,
  },
  formGroup: {
    marginBottom: 14,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  label: {
    fontSize: 11,
    fontWeight: '700',
    color: '#94a3b8',
    textTransform: 'uppercase',
    marginBottom: 6,
  },
  changeProdLink: {
    fontSize: 11,
    fontWeight: '700',
    color: '#818cf8',
  },
  selectedProdBox: {
    backgroundColor: '#0f172a',
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: '#334155',
  },
  selectedProdName: {
    fontSize: 13,
    fontWeight: '700',
    color: '#f8fafc',
  },
  prodMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 4,
  },
  aliasBadge: {
    backgroundColor: 'rgba(245,158,11,0.2)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  aliasBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#fcd34d',
  },
  pinnedBadge: {
    backgroundColor: 'rgba(16,185,129,0.2)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  pinnedBadgeText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#6ee7b7',
  },
  skuText: {
    fontSize: 10,
    color: '#94a3b8',
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#6366f1',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  searchInput: {
    flex: 1,
    fontSize: 12,
    color: '#f8fafc',
    paddingVertical: 2,
  },
  suggestBox: {
    backgroundColor: '#0b1220',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
    maxHeight: 170,
    overflow: 'hidden',
  },
  suggestRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#1e293b',
    gap: 8,
  },
  suggestName: {
    fontSize: 12,
    fontWeight: '700',
    color: '#f1f5f9',
    marginTop: 2,
  },
  emptySuggestText: {
    fontSize: 11,
    color: '#94a3b8',
    textAlign: 'center',
    padding: 10,
  },
  customProdBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  customProdText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#818cf8',
  },
  timeCard: {
    backgroundColor: 'rgba(15,23,42,0.75)',
    borderRadius: 12,
    padding: 10,
    borderWidth: 1,
    borderColor: '#334155',
    marginBottom: 14,
  },
  batchChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#334155',
  },
  batchChipActiveGreen: {
    backgroundColor: '#16a34a',
    borderColor: '#22c55e',
  },
  batchChipActiveAmber: {
    backgroundColor: '#d97706',
    borderColor: '#f59e0b',
  },
  batchChipText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#cbd5e1',
  },
  batchChipTextActive: {
    color: '#fff',
  },
  quickDayBtn: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#475569',
  },
  quickDayText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#cbd5e1',
  },
  batchHintText: {
    fontSize: 10.5,
    color: '#94a3b8',
    marginTop: 6,
    fontWeight: '600',
  },
  warnText: {
    fontSize: 10.5,
    color: '#f87171',
    marginTop: 6,
    fontWeight: '600',
  },
  typeRow: {
    flexDirection: 'row',
    gap: 10,
  },
  typeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#334155',
  },
  typeBtnInActive: {
    backgroundColor: '#16a34a',
    borderColor: '#22c55e',
  },
  typeBtnOutActive: {
    backgroundColor: '#dc2626',
    borderColor: '#ef4444',
  },
  typeBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#cbd5e1',
  },
  typeBtnTextActive: {
    color: '#fff',
  },
  input: {
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: '#f8fafc',
    fontSize: 15,
    fontWeight: '700',
  },
  unitChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#334155',
  },
  unitChipActive: {
    backgroundColor: '#4f46e5',
    borderColor: '#6366f1',
  },
  unitChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#94a3b8',
  },
  unitChipTextActive: {
    color: '#fff',
    fontWeight: '700',
  },
  btnRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 8,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#334155',
  },
  cancelBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: '#0f172a',
    alignItems: 'center',
  },
  cancelBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#94a3b8',
  },
  submitBtn: {
    flex: 2,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: '#4f46e5',
    alignItems: 'center',
  },
  submitBtnText: {
    fontSize: 14,
    fontWeight: '800',
    color: '#fff',
  },
});
