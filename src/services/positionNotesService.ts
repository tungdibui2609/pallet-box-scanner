import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSupabaseClient } from './supabase';

const getStorageKey = (systemCode: string) => `warehouse_position_notes_${systemCode || 'KHO_DONG_LANH'}`;

function normalizeNotesMap(raw: any): Record<string, string> {
  const result: Record<string, string> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    Object.entries(raw).forEach(([id, val]) => {
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed) result[id] = trimmed;
      } else if (val && typeof val === 'object' && 'note' in val) {
        const trimmed = String((val as any).note || '').trim();
        if (trimmed) result[id] = trimmed;
      }
    });
  }
  return result;
}

export async function getCachedPositionNotes(systemCode = 'KHO_DONG_LANH'): Promise<Record<string, string>> {
  try {
    const raw = await AsyncStorage.getItem(getStorageKey(systemCode));
    if (!raw) return {};
    return normalizeNotesMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export async function saveCachedPositionNotes(
  notes: Record<string, string>,
  systemCode = 'KHO_DONG_LANH'
): Promise<void> {
  try {
    await AsyncStorage.setItem(getStorageKey(systemCode), JSON.stringify(notes));
  } catch {
    // ignore storage errors
  }
}

export async function fetchPositionNotesFromServer(
  systemCode = 'KHO_DONG_LANH'
): Promise<Record<string, string> | null> {
  try {
    const client = await getSupabaseClient();
    if (!client) return null;
    const { data, error } = await client
      .from('systems')
      .select('modules')
      .eq('code', systemCode)
      .single();

    if (error || !data) return null;
    const modules = (data.modules || {}) as Record<string, any>;
    const normalized = normalizeNotesMap(modules.position_notes);
    await saveCachedPositionNotes(normalized, systemCode);
    return normalized;
  } catch {
    return null;
  }
}

export async function updatePositionNoteOnServer(
  positionIds: string[],
  note: string,
  systemCode = 'KHO_DONG_LANH'
): Promise<{ success: boolean; notes?: Record<string, string>; error?: string }> {
  const trimmed = note.trim();
  const action = trimmed ? 'set' : 'remove';
  try {
    const client = await getSupabaseClient();
    if (!client) return { success: false, error: 'Chưa kết nối máy chủ' };
    const { data, error } = await client.rpc('update_position_notes', {
      p_system_code: systemCode,
      p_position_ids: positionIds,
      p_action: action,
      p_note: trimmed,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    const normalized = normalizeNotesMap(data);
    await saveCachedPositionNotes(normalized, systemCode);
    return { success: true, notes: normalized };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Lỗi kết nối máy chủ' };
  }
}
