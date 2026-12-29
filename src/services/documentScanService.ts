import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSupabaseClient } from './supabase';

export const DEFAULT_WEB_APP_URL = 'https://www.chanhthu.click';
const STORAGE_KEY_WEB_URL = 'config_document_scan_web_url';

export const DEFAULT_DOCUMENT_TYPES: string[] = [
  'Phiếu nhập kho',
  'Phiếu xuất kho',
  'Hồ sơ ngân hàng',
  'Hóa đơn - Chứng từ',
  'Biên bản bàn giao',
  'Khác',
];

export interface DocumentScanSettings {
  id?: string;
  company_id?: string | null;
  system_code: string;
  naps2_server_url: string;
  webhook_url: string;
  root_folder_name: string;
  auto_upload_drive: boolean;
  document_types: string[];
  account_email?: string | null;
  account_note?: string | null;
  root_folder_url?: string | null;
}

export interface ScannedDocument {
  id: string;
  company_id?: string | null;
  system_code: string;
  file_name: string;
  document_type: string;
  page_count: number;
  file_size: number;
  notes?: string | null;
  local_file_name?: string | null;
  drive_file_id?: string | null;
  drive_view_url?: string | null;
  drive_folder_path?: string | null;
  drive_status: 'pending' | 'uploaded' | 'failed' | 'local_only';
  drive_error?: string | null;
  scanned_by?: string | null;
  scanned_by_name?: string | null;
  scanned_at: string;
}

export interface Naps2Profile {
  name: string;
  driver: string;
  isDefault: boolean;
  paperSource: string;
  resolution: string;
  bitDepth: string;
  pageSize: string;
}

export interface Naps2Page {
  id: string;
  filename: string;
  createdAt: string;
  version?: number;
}

export interface Naps2PageSize {
  value: string;
  label: string;
  name?: string;
  width?: number;
  height?: number;
  unit?: string;
  isCustom?: boolean;
}

export const DEFAULT_NAPS2_PAGE_SIZES: Naps2PageSize[] = [
  { value: 'a4', label: 'A4 (210x297 mm)', isCustom: false },
  { value: 'a5', label: 'A5 (148x210 mm)', isCustom: false },
  { value: 'a3', label: 'A3 (297x420 mm)', isCustom: false },
  { value: 'b5', label: 'B5 (176x250 mm)', isCustom: false },
  { value: 'b4', label: 'B4 (250x353 mm)', isCustom: false },
  { value: 'letter', label: 'US Letter (8.5x11 in)', isCustom: false },
  { value: 'legal', label: 'US Legal (8.5x14 in)', isCustom: false },
];

export interface Naps2StatusResponse {
  naps2Found: boolean;
  naps2ConsolePath: string;
  outputDir: string;
  port: number;
  profiles: Naps2Profile[];
  defaultProfile: string;
  customPageSizes?: Naps2PageSize[];
  pageSizes?: Naps2PageSize[];
  scanState: {
    isScanning: boolean;
    startedAt: number | null;
    lastError: string | null;
    lastMessage: string | null;
  };
  pages: Naps2Page[];
}

export async function getDocumentScanWebUrl(): Promise<string> {
  try {
    const saved = await AsyncStorage.getItem(STORAGE_KEY_WEB_URL);
    if (saved && saved.trim().startsWith('http')) {
      return saved.trim().replace(/\/+$/, '');
    }
  } catch {
    // ignore
  }
  return DEFAULT_WEB_APP_URL;
}

export async function setDocumentScanWebUrl(url: string): Promise<string> {
  const clean = url.trim().replace(/\/+$/, '') || DEFAULT_WEB_APP_URL;
  await AsyncStorage.setItem(STORAGE_KEY_WEB_URL, clean);
  return clean;
}

export function normalizeDocumentTypes(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((x) => String(x || '').trim()).filter(Boolean);
    if (cleaned.length > 0) return cleaned;
  }
  return [...DEFAULT_DOCUMENT_TYPES];
}

export async function getDocumentScanSettings(systemCode: string): Promise<DocumentScanSettings> {
  const code = String(systemCode || 'KHO_DONG_LANH').replace(/__solieu$/i, '').trim();
  const supabase = await getSupabaseClient();
  const { data } = await supabase
    .from('document_scan_settings')
    .select('*')
    .eq('system_code', code)
    .maybeSingle();

  if (!data) {
    return {
      system_code: code,
      naps2_server_url: 'http://127.0.0.1:3456',
      webhook_url: '',
      root_folder_name: 'WMS_TaiLieu_Scan',
      auto_upload_drive: true,
      document_types: [...DEFAULT_DOCUMENT_TYPES],
    };
  }

  return {
    id: data.id,
    company_id: data.company_id,
    system_code: data.system_code,
    naps2_server_url: data.naps2_server_url || 'http://127.0.0.1:3456',
    webhook_url: data.webhook_url || '',
    root_folder_name: data.root_folder_name || 'WMS_TaiLieu_Scan',
    auto_upload_drive: data.auto_upload_drive !== false,
    document_types: normalizeDocumentTypes(data.document_types),
    account_email: data.account_email || '',
    account_note: data.account_note || '',
    root_folder_url: data.root_folder_url || '',
  };
}

export async function listScannedDocuments(systemCode: string): Promise<ScannedDocument[]> {
  const code = String(systemCode || 'KHO_DONG_LANH').replace(/__solieu$/i, '').trim();
  const supabase = await getSupabaseClient();
  const { data, error } = await supabase
    .from('scanned_documents')
    .select('*')
    .eq('system_code', code)
    .order('scanned_at', { ascending: false })
    .limit(200);

  if (error) throw error;
  return (data || []) as ScannedDocument[];
}

export interface ScanOptionPrefs {
  profile: string;
  source: 'profile' | 'glass' | 'feeder' | 'duplex';
  pageSize: string;
  dpi: 'profile' | '150' | '200' | '300';
  bitDepth: 'profile' | 'color' | 'gray' | 'bw';
  deskew?: boolean;
}

export interface ScanSystemOption {
  code: string;
  name: string;
}

const SCAN_PREFS_PREFIX = 'wms_scan_option_prefs_';
const AUTO_SEND_PREFIX = 'wms_doc_scanner_auto_send_';

export async function loadAutoSendToInbox(systemCode: string): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(`${AUTO_SEND_PREFIX}${String(systemCode || '').trim()}`);
    return raw === '1';
  } catch {
    return false;
  }
}

export async function saveAutoSendToInbox(systemCode: string, enabled: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(
      `${AUTO_SEND_PREFIX}${String(systemCode || '').trim()}`,
      enabled ? '1' : '0'
    );
  } catch {
    // ignore
  }
}

export async function loadScanOptionPrefs(systemCode: string): Promise<Partial<ScanOptionPrefs> | null> {
  try {
    const raw = await AsyncStorage.getItem(`${SCAN_PREFS_PREFIX}${String(systemCode || '').trim()}`);
    if (!raw) return null;
    return JSON.parse(raw) as Partial<ScanOptionPrefs>;
  } catch {
    return null;
  }
}

export async function saveScanOptionPrefs(systemCode: string, prefs: ScanOptionPrefs): Promise<void> {
  try {
    await AsyncStorage.setItem(
      `${SCAN_PREFS_PREFIX}${String(systemCode || '').trim()}`,
      JSON.stringify(prefs)
    );
  } catch {
    // ignore
  }
}

export async function listAvailableScanSystems(companyId?: string | null): Promise<ScanSystemOption[]> {
  try {
    const supabase = await getSupabaseClient();
    let query = supabase.from('systems').select('code, name').order('name', { ascending: true });
    if (companyId) {
      query = query.eq('company_id', companyId);
    }
    const { data, error } = await query;
    if (error || !Array.isArray(data)) return [];
    const byCode = new Map<string, ScanSystemOption>();
    for (const s of data) {
      const code = String(s?.code || '').trim();
      if (!code || byCode.has(code)) continue;
      byCode.set(code, {
        code,
        name: String(s.name || code).trim(),
      });
    }
    return Array.from(byCode.values());
  } catch {
    return [];
  }
}

export function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
