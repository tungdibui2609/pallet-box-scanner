import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as ImagePicker from 'expo-image-picker';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { ModalNavBarSpacer } from '../components/common/ModalNavBarSpacer';
import { DEFAULT_WEB_APP_URL, getDocumentScanWebUrl } from '../services/documentScanService';
import {
  AiAgentItem,
  AiChatMessageItem,
  AiChatSessionItem,
  fetchAiAgents,
  listAiChatSessions,
  loadAiChatMessages,
  sendAiChatMessage,
} from '../services/aiChatService';

interface AiChatScreenProps {
  isActive?: boolean;
}

const QUICK_PROMPTS = [
  { label: '📦 Tồn kho hôm nay', prompt: 'Tồn kho hôm nay theo nhóm sản phẩm', action: 'send' as const },
  { label: '📋 Nhập – Xuất tháng', prompt: 'Nhật ký nhập xuất từ đầu tháng đến hôm nay', action: 'send' as const },
  { label: '📊 Xuất Excel tồn kho', prompt: 'Xuất file excel tồn kho đến hôm nay', action: 'send' as const },
  { label: '📷 Đọc ảnh hóa đơn', prompt: '', action: 'image' as const },
];

export default function AiChatScreen({ isActive = true }: AiChatScreenProps) {
  const { user } = useAuth();
  const { colors } = useTheme();
  const scrollRef = useRef<any>(null);

  const [systemCode, setSystemCode] = useState<string>('KHO_DONG_LANH');
  const [webUrl, setWebUrl] = useState<string>(DEFAULT_WEB_APP_URL);
  const [agents, setAgents] = useState<AiAgentItem[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  const [sessions, setSessions] = useState<AiChatSessionItem[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);

  const [messages, setMessages] = useState<AiChatMessageItem[]>([]);
  const [inputText, setInputText] = useState('');
  const [attachedImage, setAttachedImage] = useState<{ uri: string; dataUrl: string } | null>(null);
  const [sending, setSending] = useState(false);

  const initData = useCallback(async () => {
    try {
      const [savedSys, savedWeb] = await Promise.all([
        AsyncStorage.getItem('config_system_code'),
        getDocumentScanWebUrl(),
      ]);
      const sys = (savedSys || 'KHO_DONG_LANH').replace(/__solieu$/i, '').trim();
      setSystemCode(sys);
      setWebUrl(savedWeb);

      const [agentList, sessionList] = await Promise.all([
        fetchAiAgents(sys),
        user?.id ? listAiChatSessions(user.id) : Promise.resolve([]),
      ]);
      setAgents(agentList);
      if (agentList.length > 0 && !selectedAgentId) {
        const def = agentList.find((a) => a.is_default) || agentList[0];
        setSelectedAgentId(def.id);
      }
      setSessions(sessionList);
    } catch {
      // ignore
    }
  }, [user?.id, selectedAgentId]);

  useEffect(() => {
    if (!isActive) return;
    void initData();
  }, [isActive]);

  const scrollToBottom = () => {
    setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 80);
  };

  const handleNewChat = () => {
    setActiveSessionId(null);
    setMessages([]);
    setAttachedImage(null);
    setHistoryModalOpen(false);
  };

  const handleOpenSession = async (session: AiChatSessionItem) => {
    setHistoryModalOpen(false);
    setActiveSessionId(session.id);
    const msgs = await loadAiChatMessages(session.id);
    setMessages(msgs);
    scrollToBottom();
  };

  const handlePickImage = async (useCamera: boolean) => {
    try {
      const perm = useCamera
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Cần quyền truy cập', 'Vui lòng cấp quyền Camera / Thư viện ảnh để gửi ảnh.');
        return;
      }

      const result = useCamera
        ? await ImagePicker.launchCameraAsync({
            mediaTypes: ['images'],
            quality: 0.7,
            base64: true,
          })
        : await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            quality: 0.7,
            base64: true,
          });

      if (!result.canceled && result.assets?.[0]?.base64) {
        const asset = result.assets[0];
        const mime = asset.mimeType || 'image/jpeg';
        setAttachedImage({
          uri: asset.uri,
          dataUrl: `data:${mime};base64,${asset.base64}`,
        });
      }
    } catch (err: any) {
      Alert.alert('Lỗi chọn ảnh', err?.message || 'Không thể lấy ảnh');
    }
  };

  const handleSend = async (overridePrompt?: string) => {
    const text = (overridePrompt !== undefined ? overridePrompt : inputText).trim();
    if ((!text && !attachedImage) || sending) return;

    const currentImg = attachedImage;
    const userMsg: AiChatMessageItem = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: text || '(Đã gửi 1 hình ảnh)',
      imageUri: currentImg?.uri,
    };

    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    setInputText('');
    setAttachedImage(null);
    setSending(true);
    scrollToBottom();

    try {
      const apiMessages = nextMessages.slice(-12).map((m, idx, arr) => ({
        role: m.role,
        content: m.content,
        ...(idx === arr.length - 1 && currentImg ? { images: [currentImg.dataUrl] } : {}),
      }));

      const res = await sendAiChatMessage({
        systemCode,
        sessionId: activeSessionId,
        agentId: selectedAgentId,
        messages: apiMessages,
      });

      if (res.sessionId && res.sessionId !== activeSessionId) {
        setActiveSessionId(res.sessionId);
        if (user?.id) {
          listAiChatSessions(user.id).then(setSessions).catch(() => {});
        }
      }

      const botMsg: AiChatMessageItem = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: res.reply || '(Không có phản hồi)',
        agentName: res.agent?.name,
        structuredBlocks: res.structuredBlocks,
        followUpSuggestions: res.followUpSuggestions,
      };
      setMessages((prev) => [...prev, botMsg]);
      scrollToBottom();
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: 'assistant',
          content: `⚠️ Không gọi được Trợ lý Kho: ${err?.message || 'Lỗi kết nối'}`,
        },
      ]);
      scrollToBottom();
    } finally {
      setSending(false);
    }
  };

  const activeAgent = agents.find((a) => a.id === selectedAgentId) || agents[0] || null;

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: colors.bg }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Header */}
      <View
        style={[
          styles.header,
          { backgroundColor: colors.surface, borderBottomColor: colors.border },
        ]}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
          <View style={styles.botBadge}>
            <Ionicons name="sparkles" size={16} color="#fff" />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.headerTitle, { color: colors.text }]} numberOfLines={1}>
              {activeAgent?.name || 'Trợ Lý Kho'}
            </Text>
            <Text style={[styles.headerSub, { color: colors.textMuted }]} numberOfLines={1}>
              Kho {systemCode} · {activeAgent?.title || 'Tra cứu tồn kho & nhập xuất'}
            </Text>
          </View>
        </View>

        <View style={{ flexDirection: 'row', gap: 6 }}>
          <TouchableOpacity
            onPress={() => setHistoryModalOpen(true)}
            style={[styles.iconBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}
          >
            <Ionicons name="time-outline" size={16} color={colors.text} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={handleNewChat}
            style={[styles.iconBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}
          >
            <Ionicons name="add" size={18} color={colors.text} />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => Linking.openURL(`${webUrl}/ai-chat`)}
            style={[styles.iconBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}
          >
            <Ionicons name="open-outline" size={15} color={colors.text} />
          </TouchableOpacity>
        </View>
      </View>

      {/* Thanh chọn Trợ lý AI */}
      {agents.length > 1 && (
        <View
          style={{
            backgroundColor: colors.surface,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            paddingVertical: 6,
          }}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: 12, gap: 6 }}
          >
            {agents.map((ag) => {
              const active = ag.id === selectedAgentId;
              return (
                <TouchableOpacity
                  key={ag.id}
                  onPress={() => setSelectedAgentId(ag.id)}
                  style={[
                    styles.agentChip,
                    {
                      backgroundColor: active ? '#7c3aed' : colors.surfaceAlt,
                      borderColor: active ? '#7c3aed' : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: '700',
                      color: active ? '#fff' : colors.text,
                    }}
                  >
                    {ag.name}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        </View>
      )}

      {/* Danh sách tin nhắn */}
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 12, paddingBottom: 20, gap: 10 }}
        showsVerticalScrollIndicator={false}
      >
        {messages.length === 0 ? (
          <View style={styles.welcomeWrap}>
            <View style={styles.welcomeIcon}>
              <Ionicons name="sparkles" size={22} color="#fff" />
            </View>
            <Text style={[styles.welcomeTitle, { color: colors.text }]}>
              {activeAgent?.name || 'Trợ lý Kho Modular WMS'}
            </Text>
            <Text style={[styles.welcomeDesc, { color: colors.textMuted }]} numberOfLines={3}>
              {activeAgent?.greeting ||
                'Tra tồn kho LOT & Kế toán, nhật ký nhập xuất, đọc ảnh hóa đơn/phiếu cân hoặc xuất Excel.'}
            </Text>

            <View style={styles.quickGrid}>
              {QUICK_PROMPTS.map((qp) => (
                <TouchableOpacity
                  key={qp.label}
                  onPress={() => {
                    if (qp.action === 'image') {
                      handlePickImage(false);
                    } else {
                      handleSend(qp.prompt);
                    }
                  }}
                  style={[
                    styles.quickCard,
                    { backgroundColor: colors.surface, borderColor: colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.text }} numberOfLines={2}>
                    {qp.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ) : (
          messages.map((m) => {
            const isUser = m.role === 'user';
            return (
              <View
                key={m.id}
                style={{
                  alignItems: isUser ? 'flex-end' : 'flex-start',
                  gap: 6,
                }}
              >
                <View
                  style={[
                    styles.bubble,
                    isUser
                      ? { backgroundColor: '#4f46e5', borderBottomRightRadius: 4 }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                          borderWidth: 1,
                          borderBottomLeftRadius: 4,
                        },
                  ]}
                >
                  {!isUser && m.agentName && (
                    <Text style={{ fontSize: 10, fontWeight: '800', color: '#7c3aed', marginBottom: 3 }}>
                      {m.agentName}
                    </Text>
                  )}
                  {m.imageUri && (
                    <Image
                      source={{ uri: m.imageUri }}
                      style={styles.msgImage}
                      resizeMode="cover"
                    />
                  )}
                  <Text
                    selectable
                    style={{
                      fontSize: 13,
                      lineHeight: 19,
                      color: isUser ? '#ffffff' : colors.text,
                    }}
                  >
                    {m.content}
                  </Text>

                  {/* Render các nút chọn kho / tải Excel từ structuredBlocks */}
                  {!isUser && Array.isArray(m.structuredBlocks) && m.structuredBlocks.length > 0 && (
                    <View style={{ marginTop: 8, gap: 6 }}>
                      {m.structuredBlocks.map((blk: any, bi: number) => {
                        if (blk?.type === 'warehouse_picker' && Array.isArray(blk.warehouses)) {
                          return (
                            <View key={bi} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                              {blk.warehouses.map((w: any, wi: number) => (
                                <TouchableOpacity
                                  key={wi}
                                  onPress={() => handleSend(`${wi + 1}`)}
                                  style={styles.structBtn}
                                >
                                  <Text style={styles.structBtnText}>
                                    {wi + 1}. {w.name || w.code}
                                  </Text>
                                </TouchableOpacity>
                              ))}
                            </View>
                          );
                        }
                        if (blk?.downloadUrl || blk?.url) {
                          const targetUrl = String(blk.downloadUrl || blk.url).startsWith('http')
                            ? String(blk.downloadUrl || blk.url)
                            : `${webUrl}${blk.downloadUrl || blk.url}`;
                          return (
                            <TouchableOpacity
                              key={bi}
                              onPress={() => Linking.openURL(targetUrl)}
                              style={[styles.structBtn, { backgroundColor: '#059669' }]}
                            >
                              <Ionicons name="download-outline" size={14} color="#fff" />
                              <Text style={[styles.structBtnText, { color: '#fff' }]}>
                                {blk.title || 'Tải file Excel báo cáo'}
                              </Text>
                            </TouchableOpacity>
                          );
                        }
                        return null;
                      })}
                    </View>
                  )}
                </View>

                {/* Gợi ý hỏi tiếp */}
                {!isUser && Array.isArray(m.followUpSuggestions) && m.followUpSuggestions.length > 0 && (
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, maxWidth: '92%' }}>
                    {m.followUpSuggestions.slice(0, 3).map((sug, si) => (
                      <TouchableOpacity
                        key={si}
                        onPress={() => handleSend(sug.prompt)}
                        style={[
                          styles.followChip,
                          { backgroundColor: colors.surfaceAlt, borderColor: colors.border },
                        ]}
                      >
                        <Text style={{ fontSize: 11, fontWeight: '700', color: '#4f46e5' }}>
                          {sug.label}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                )}
              </View>
            );
          })
        )}

        {sending && (
          <View
            style={[
              styles.bubble,
              {
                backgroundColor: colors.surface,
                borderColor: colors.border,
                borderWidth: 1,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              },
            ]}
          >
            <ActivityIndicator size="small" color="#7c3aed" />
            <Text style={{ fontSize: 12, color: colors.textMuted }}>Trợ lý Kho đang tra cứu...</Text>
          </View>
        )}
      </ScrollView>

      {/* Xem trước ảnh đính kèm */}
      {attachedImage && (
        <View
          style={[
            styles.attachPreview,
            { backgroundColor: colors.surface, borderTopColor: colors.border },
          ]}
        >
          <Image source={{ uri: attachedImage.uri }} style={styles.attachThumb} />
          <Text style={{ flex: 1, fontSize: 12, color: colors.textSecondary }}>
            Đã đính kèm 1 ảnh để phân tích
          </Text>
          <TouchableOpacity onPress={() => setAttachedImage(null)}>
            <Ionicons name="close-circle" size={20} color="#ef4444" />
          </TouchableOpacity>
        </View>
      )}

      {/* Thanh nhập tin nhắn */}
      <View
        style={[
          styles.inputBar,
          { backgroundColor: colors.surface, borderTopColor: colors.border },
        ]}
      >
        <TouchableOpacity
          onPress={() =>
            Alert.alert('Gửi ảnh cho Trợ lý Kho', 'Chọn nguồn ảnh hóa đơn / phiếu cân', [
              { text: 'Chụp ảnh', onPress: () => handlePickImage(true) },
              { text: 'Thư viện ảnh', onPress: () => handlePickImage(false) },
              { text: 'Hủy', style: 'cancel' },
            ])
          }
          style={[styles.iconBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}
        >
          <Ionicons name="image-outline" size={18} color={colors.text} />
        </TouchableOpacity>

        <TextInput
          value={inputText}
          onChangeText={setInputText}
          placeholder="Hỏi tồn kho, nhập xuất, phiếu..."
          placeholderTextColor={colors.inputPlaceholder}
          multiline
          maxLength={2000}
          style={[
            styles.textInput,
            { backgroundColor: colors.inputBg, borderColor: colors.border, color: colors.text },
          ]}
        />

        <TouchableOpacity
          disabled={sending || (!inputText.trim() && !attachedImage)}
          onPress={() => handleSend()}
          style={[
            styles.sendBtn,
            { opacity: sending || (!inputText.trim() && !attachedImage) ? 0.45 : 1 },
          ]}
        >
          <Ionicons name="send" size={16} color="#fff" />
        </TouchableOpacity>
      </View>

      {/* Modal lịch sử phiên chat */}
      <Modal
        visible={historyModalOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setHistoryModalOpen(false)}
      >
        <View style={styles.modalOverlay}>
          <View
            style={[
              styles.modalSheet,
              { backgroundColor: colors.surface, borderColor: colors.border },
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={{ fontSize: 15, fontWeight: '800', color: colors.text }}>
                Lịch sử trò chuyện ({sessions.length})
              </Text>
              <TouchableOpacity onPress={() => setHistoryModalOpen(false)}>
                <Ionicons name="close" size={22} color={colors.textMuted} />
              </TouchableOpacity>
            </View>
            <ScrollView style={{ maxHeight: 360 }}>
              {sessions.length === 0 ? (
                <Text style={{ textAlign: 'center', color: colors.textMuted, paddingVertical: 24, fontSize: 12 }}>
                  Chưa có cuộc trò chuyện nào.
                </Text>
              ) : (
                sessions.map((s) => (
                  <TouchableOpacity
                    key={s.id}
                    onPress={() => handleOpenSession(s)}
                    style={[
                      styles.sessionRow,
                      {
                        borderBottomColor: colors.border,
                        backgroundColor:
                          s.id === activeSessionId ? 'rgba(124, 58, 237, 0.1)' : 'transparent',
                      },
                    ]}
                  >
                    <Ionicons name="chatbubble-ellipses-outline" size={16} color="#7c3aed" />
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: colors.text }} numberOfLines={1}>
                        {s.title || 'Cuộc trò chuyện'}
                      </Text>
                      <Text style={{ fontSize: 10, color: colors.textMuted }}>
                        {new Date(s.updated_at).toLocaleString('vi-VN')}
                      </Text>
                    </View>
                  </TouchableOpacity>
                ))
              )}
            </ScrollView>
            <ModalNavBarSpacer />
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: 1,
    gap: 8,
  },
  botBadge: {
    width: 28,
    height: 28,
    borderRadius: 9,
    backgroundColor: '#7c3aed',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: { fontSize: 13, fontWeight: '800' },
  headerSub: { fontSize: 10 },
  iconBtn: {
    width: 31,
    height: 31,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  agentChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  welcomeWrap: {
    alignItems: 'center',
    paddingTop: 12,
    paddingHorizontal: 4,
  },
  welcomeIcon: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: '#7c3aed',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 8,
  },
  welcomeTitle: { fontSize: 15, fontWeight: '900', textAlign: 'center' },
  welcomeDesc: { fontSize: 12, textAlign: 'center', marginTop: 4, lineHeight: 17 },
  quickGrid: {
    width: '100%',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 12,
  },
  quickCard: {
    width: '48.5%',
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
  },
  bubble: {
    maxWidth: '88%',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 16,
  },
  msgImage: {
    width: 190,
    height: 140,
    borderRadius: 10,
    marginBottom: 6,
  },
  structBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    backgroundColor: 'rgba(79, 70, 229, 0.14)',
  },
  structBtnText: { fontSize: 12, fontWeight: '700', color: '#4f46e5' },
  followChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  attachPreview: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderTopWidth: 1,
  },
  attachThumb: { width: 40, height: 40, borderRadius: 8 },
  inputBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    padding: 8,
    borderTopWidth: 1,
  },
  textInput: {
    flex: 1,
    maxHeight: 100,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
  },
  sendBtn: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#7c3aed',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.68)',
    justifyContent: 'flex-end',
    padding: 12,
  },
  modalSheet: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderRadius: 8,
  },
});
