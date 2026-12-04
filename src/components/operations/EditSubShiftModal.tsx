import React, { useEffect, useMemo, useState } from 'react';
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
import { JournalRecord, SubShift } from '../../services/operationsService';
import { formatVnDate, formatVnTime, parseVnDateTime } from './EditJournalModal';

function toMs(iso?: string | null): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return isNaN(t) ? 0 : t;
}

interface Props {
  visible: boolean;
  subShift: SubShift | null;
  subShifts: SubShift[];
  allJournals: JournalRecord[];
  onClose: () => void;
  onSubmit: (data: {
    fromIso: string;
    toIso: string;
    notes: string | null;
    shiftLinesWithSubShift: boolean;
  }) => Promise<void>;
}

export default function EditSubShiftModal({
  visible,
  subShift,
  subShifts,
  allJournals,
  onClose,
  onSubmit,
}: Props) {
  const [fromDateStr, setFromDateStr] = useState('');
  const [fromTimeStr, setFromTimeStr] = useState('');
  const [toDateStr, setToDateStr] = useState('');
  const [toTimeStr, setToTimeStr] = useState('');
  const [notes, setNotes] = useState('');
  const [shiftLines, setShiftLines] = useState(true);
  const [saving, setSaving] = useState(false);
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
    if (!visible || !subShift) return;
    const f = subShift.from_time ? new Date(subShift.from_time) : new Date();
    const t = subShift.to_time ? new Date(subShift.to_time) : new Date();
    setFromDateStr(formatVnDate(isNaN(f.getTime()) ? new Date() : f));
    setFromTimeStr(formatVnTime(isNaN(f.getTime()) ? new Date() : f));
    setToDateStr(formatVnDate(isNaN(t.getTime()) ? new Date() : t));
    setToTimeStr(formatVnTime(isNaN(t.getTime()) ? new Date() : t));
    setNotes(subShift.notes || '');
    setShiftLines(true);
    setSaving(false);
  }, [visible, subShift?.id]);

  const subIdx = useMemo(
    () => (subShift ? subShifts.findIndex(s => s.id === subShift.id) : -1),
    [subShift, subShifts]
  );

  const currentLines = useMemo(() => {
    if (!subShift || subIdx < 0) return [];
    const fromMs = toMs(subShift.from_time);
    const toMsVal = toMs(subShift.to_time);
    const prevTo = subIdx > 0 ? toMs(subShifts[subIdx - 1]?.to_time) : fromMs;
    return allJournals.filter(l => {
      const jt = toMs(l.sent_at);
      return subIdx === 0 ? jt >= fromMs && jt <= toMsVal : jt > prevTo && jt <= toMsVal;
    });
  }, [subShift, subIdx, subShifts, allJournals]);

  if (!visible || !subShift) return null;

  const parsedFrom = parseVnDateTime(fromDateStr, fromTimeStr);
  const parsedTo = parseVnDateTime(toDateStr, toTimeStr);
  const invalid = !parsedFrom || !parsedTo || parsedTo.getTime() < parsedFrom.getTime();
  const prevSub = subIdx > 0 ? subShifts[subIdx - 1] : null;
  const beforePrev = !invalid && subIdx > 0 && parsedTo!.getTime() <= toMs(prevSub?.to_time);

  const shiftBothDatesByDays = (deltaDays: number) => {
    if (parsedFrom) {
      setFromDateStr(formatVnDate(new Date(parsedFrom.getTime() + deltaDays * 86_400_000)));
    }
    if (parsedTo) {
      setToDateStr(formatVnDate(new Date(parsedTo.getTime() + deltaDays * 86_400_000)));
    }
  };

  const setBothDatesToday = () => {
    const today = formatVnDate(new Date());
    setFromDateStr(today);
    setToDateStr(today);
  };

  const handleSave = async () => {
    if (invalid || !parsedFrom || !parsedTo) {
      Alert.alert('Ngày giờ không hợp lệ', 'Vui lòng kiểm tra định dạng DD/MM/YYYY, HH:mm:ss và đảm bảo mốc Đến >= mốc Từ.');
      return;
    }
    setSaving(true);
    try {
      await onSubmit({
        fromIso: parsedFrom.toISOString(),
        toIso: parsedTo.toISOString(),
        notes: notes.trim() || null,
        shiftLinesWithSubShift: shiftLines,
      });
      onClose();
    } catch (e: any) {
      Alert.alert('Lỗi cập nhật đợt', e?.message || String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={[styles.overlay, { paddingBottom: keyboardHeight }]}>
          <TouchableWithoutFeedback>
            <View style={[styles.sheet, { paddingBottom: 16, maxHeight: '92%' }]}>
              <View style={styles.handle} />

              <View style={styles.header}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.title}>Chỉnh Ngày Đợt #{subShift.sub_shift_number}</Text>
                  <Text style={styles.subtitle}>Hiện có {currentLines.length} dòng số liệu trong đợt này</Text>
                </View>
                <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
                  <Ionicons name="close" size={20} color="#94a3b8" />
                </TouchableOpacity>
              </View>

              <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ paddingBottom: 8 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
                {/* Đổi nhanh ngày của cả đợt */}
                <View style={styles.quickBox}>
                  <Text style={styles.quickTitle}>Đổi nhanh ngày của đợt (giữ nguyên giờ)</Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <TouchableOpacity onPress={() => shiftBothDatesByDays(-1)} style={styles.quickBtn}>
                      <Text style={styles.quickBtnText}>-1 ngày</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => shiftBothDatesByDays(1)} style={styles.quickBtn}>
                      <Text style={styles.quickBtnText}>+1 ngày</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={setBothDatesToday} style={styles.quickBtn}>
                      <Text style={styles.quickBtnText}>Hôm nay</Text>
                    </TouchableOpacity>
                  </View>
                </View>

                <View style={styles.formGroup}>
                  <Text style={styles.label}>Từ ngày giờ</Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <TextInput
                      style={[styles.input, { flex: 1.2 }]}
                      value={fromDateStr}
                      onChangeText={setFromDateStr}
                      placeholder="DD/MM/YYYY"
                      placeholderTextColor="#64748b"
                    />
                    <TextInput
                      style={[styles.input, { flex: 1 }]}
                      value={fromTimeStr}
                      onChangeText={setFromTimeStr}
                      placeholder="HH:mm:ss"
                      placeholderTextColor="#64748b"
                    />
                  </View>
                </View>

                <View style={styles.formGroup}>
                  <Text style={styles.label}>Đến ngày giờ (mốc chốt đợt)</Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <TextInput
                      style={[styles.input, { flex: 1.2 }]}
                      value={toDateStr}
                      onChangeText={setToDateStr}
                      placeholder="DD/MM/YYYY"
                      placeholderTextColor="#64748b"
                    />
                    <TextInput
                      style={[styles.input, { flex: 1 }]}
                      value={toTimeStr}
                      onChangeText={setToTimeStr}
                      placeholder="HH:mm:ss"
                      placeholderTextColor="#64748b"
                    />
                  </View>
                </View>

                {currentLines.length > 0 && (
                  <TouchableOpacity
                    onPress={() => setShiftLines(v => !v)}
                    activeOpacity={0.8}
                    style={styles.toggleBox}
                  >
                    <Ionicons
                      name={shiftLines ? 'checkbox' : 'square-outline'}
                      size={20}
                      color={shiftLines ? '#34d399' : '#64748b'}
                    />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.toggleTitle}>
                        Dời ngày giờ cho cả {currentLines.length} dòng bên trong đợt
                      </Text>
                      <Text style={styles.toggleSub}>
                        Giữ nguyên toàn bộ sản phẩm thuộc đợt #{subShift.sub_shift_number}, không bị nhảy sang đợt khác.
                      </Text>
                    </View>
                  </TouchableOpacity>
                )}

                {invalid && (
                  <View style={styles.warnBox}>
                    <Text style={styles.warnText}>
                      Mốc &quot;Đến ngày giờ&quot; phải hợp lệ và lớn hơn hoặc bằng &quot;Từ ngày giờ&quot;.
                    </Text>
                  </View>
                )}

                {beforePrev && (
                  <View style={styles.warnBox}>
                    <Text style={styles.warnText}>
                      ⚠ Mốc chốt đợt #{subShift.sub_shift_number} đang sớm hơn đợt #{prevSub?.sub_shift_number}. Nên chỉnh lùi từ Đợt #1 trước!
                    </Text>
                  </View>
                )}

                <View style={styles.formGroup}>
                  <Text style={styles.label}>Ghi chú đợt chốt tạm</Text>
                  <TextInput
                    style={styles.input}
                    value={notes}
                    onChangeText={setNotes}
                    placeholder="Ghi chú lần chốt ca tạm..."
                    placeholderTextColor="#64748b"
                  />
                </View>
              </ScrollView>

              <View style={styles.btnRow}>
                <TouchableOpacity onPress={onClose} style={styles.cancelBtn}>
                  <Text style={styles.cancelText}>Hủy</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={handleSave}
                  disabled={saving || invalid}
                  style={[styles.saveBtn, (saving || invalid) && { opacity: 0.5 }]}
                >
                  {saving ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={styles.saveText}>Lưu Mốc Đợt</Text>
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
  sheet: {
    backgroundColor: '#1e293b',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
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
    color: '#fcd34d',
  },
  subtitle: {
    fontSize: 11,
    color: '#94a3b8',
    marginTop: 2,
  },
  closeBtn: {
    padding: 6,
    backgroundColor: '#0f172a',
    borderRadius: 8,
  },
  quickBox: {
    backgroundColor: 'rgba(99,102,241,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(99,102,241,0.35)',
    borderRadius: 12,
    padding: 10,
    marginBottom: 14,
  },
  quickTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#a5b4fc',
    marginBottom: 8,
  },
  quickBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#4f46e5',
    alignItems: 'center',
  },
  quickBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#e0e7ff',
  },
  formGroup: {
    marginBottom: 14,
  },
  label: {
    fontSize: 11,
    fontWeight: '700',
    color: '#94a3b8',
    textTransform: 'uppercase',
    marginBottom: 6,
  },
  input: {
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 10,
    color: '#f8fafc',
    fontSize: 13,
    fontWeight: '700',
  },
  toggleBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: 'rgba(16,185,129,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.35)',
    borderRadius: 12,
    padding: 10,
    marginBottom: 14,
  },
  toggleTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#6ee7b7',
  },
  toggleSub: {
    fontSize: 10.5,
    color: '#94a3b8',
    marginTop: 2,
  },
  warnBox: {
    backgroundColor: 'rgba(244,63,94,0.15)',
    borderWidth: 1,
    borderColor: 'rgba(244,63,94,0.4)',
    borderRadius: 10,
    padding: 10,
    marginBottom: 12,
  },
  warnText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#fda4af',
  },
  btnRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 6,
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
  cancelText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#94a3b8',
  },
  saveBtn: {
    flex: 2,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: '#d97706',
    alignItems: 'center',
  },
  saveText: {
    fontSize: 14,
    fontWeight: '800',
    color: '#fff',
  },
});
