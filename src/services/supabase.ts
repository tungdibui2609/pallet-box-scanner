import 'react-native-url-polyfill/auto';
import { createClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Pallet, BoxLabel, CloudPallet } from '../types';
import {
  markPalletSynced, markPalletSyncError, replacePalletBoxesFromCloud,
  saveStampDictionaries, saveStampFormats, saveCloudPalletsToCache,
  getCloudPalletsFromCache, saveProductsToCache, getProductsFromCache,
  saveCloudBoxesToCache, getCloudBoxesFromCache, getBoxesByPallet, getDb
} from './database';
import { DEFAULT_STAMP_DICTIONARY } from './stampParser';
import { formatMaterialZoneList } from '../utils/provinces';
import { encodeSTT, decodeSTT } from '../utils/numberUtils';

export const DEFAULT_SUPABASE_URL = 'https://api.chanhthu.click';
export const DEFAULT_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';

export async function getConfiguredSupabaseUrl(): Promise<string> {
  const storedUrl = await AsyncStorage.getItem('config_supabase_url');
  return storedUrl || DEFAULT_SUPABASE_URL;
}

let supabaseInstance: any = null;

export function resetSupabaseClient() {
  supabaseInstance = null;
}

export async function getSupabaseClient() {
  if (supabaseInstance) return supabaseInstance;

  const storedUrl = await AsyncStorage.getItem('config_supabase_url');
  const storedKey = await AsyncStorage.getItem('config_supabase_key');

  const url = storedUrl || DEFAULT_SUPABASE_URL;
  const key = storedKey || DEFAULT_ANON_KEY;

  supabaseInstance = createClient(url, key, {
    auth: {
      storage: AsyncStorage,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    }
  });

  return supabaseInstance;
}

export async function testConnection(): Promise<{ success: boolean; message: string; latency?: number }> {
  const start = Date.now();
  try {
    const client = await getSupabaseClient();
    const { error } = await withTimeout(
      client.from('box_labels').select('id').limit(1),
      5000,
      'Hết thời gian chờ kiểm tra kết nối (5s)'
    );
    const latency = Date.now() - start;
    if (error) {
      return { success: false, message: 'Lỗi Supabase: ' + error.message, latency };
    }
    return { success: true, message: `Kết nối thành công! (${latency}ms)`, latency };
  } catch (err: any) {
    return { success: false, message: 'Không thể kết nối máy chủ: ' + err.message };
  }
}

/**
 * Hàm bọc timeout để ngắt các truy vấn mạng Supabase khi bị mất kết nối hoặc sóng yếu
 */
export function withTimeout<T = any>(
  promise: Promise<T> | any,
  timeoutMs = 12000,
  errorMsg = 'Quá thời gian phản hồi từ máy chủ. Vui lòng thử lại!'
): Promise<T> {
  return Promise.race([
    promise as Promise<T>,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(errorMsg)), timeoutMs)
    )
  ]);
}

/**
 * Sync Pallet & Boxes into Supabase:
 * QUY TẮC:
 * 1. Lot là do Web Mẹ tạo, mỗi Lot có 1 STT (daily_seq).
 * 2. Khi điện thoại gửi STT lên:
 *    - Nếu tìm thấy Lot có STT khớp trên Web: KẾT NỐI ngay vào lot_id đó (status = 'linked').
 *      (Server Database Trigger sẽ tự động cập nhật ngày sản xuất / ngày nguyên liệu vào bảng lots).
 *    - Nếu KHÔNG tìm thấy Lot khớp STT: TUYỆT ĐỐI KHÔNG TỰ TẠO LOT!
 *      Thay vào đó lưu các thùng vào box_labels với lot_id = null, status = 'unlinked',
 *      và lưu thông tin STT vào metadata để nằm ở mục "Chưa kết nối" trên Web mẹ.
 */
export async function syncPalletToSupabase(pallet: Pallet, boxes: BoxLabel[]): Promise<{ success: boolean; message: string; isLinked?: boolean }> {
  try {
    const client = await getSupabaseClient();
    const sttCode = pallet.code.trim().toUpperCase();
    const encodedSeq = encodeSTT(sttCode);

    // Lấy thông tin tài khoản đang đăng nhập (để gán đúng company_id, created_by và tên nhân viên)
    let companyId: string | null = null;
    let userId: string | null = null;
    let userName: string | null = null;
    try {
      const rawUser = await AsyncStorage.getItem('auth_user_profile');
      if (rawUser) {
        const u = JSON.parse(rawUser);
        companyId = u.company_id || null;
        userId = u.id || null;
        userName = u.full_name || u.email || null;
      }
    } catch {}

    // 1. Tìm kiếm Lô trên Web mẹ có STT trùng khớp (giới hạn timeout tối đa 6s)
    let foundLot: any = null;
    try {
      if (encodedSeq !== null) {
        let q = client
          .from('lots')
          .select('id, code, daily_seq, production_code, system_code, quantity, status')
          .eq('daily_seq', encodedSeq);
        if (companyId) q = q.eq('company_id', companyId);
        const { data } = await withTimeout(q.maybeSingle(), 5000, 'Quá hạn tìm Lô');
        if (data) foundLot = data;
      }

      if (!foundLot) {
        let q = client
          .from('lots')
          .select('id, code, daily_seq, production_code, system_code, quantity, status')
          .or(`code.eq.${sttCode},production_code.eq.${sttCode}`);
        if (companyId) q = q.eq('company_id', companyId);
        const { data } = await withTimeout(q.maybeSingle(), 5000, 'Quá hạn tìm Lô');
        if (data) foundLot = data;
      }
    } catch (lotErr) {
      console.warn('Lỗi kiểm tra LOT trên Web mẹ (bỏ qua để tiếp tục đẩy thùng):', lotErr);
    }

    // 1.3 Kiểm tra xem Lô này đã có thùng gắn vào hoặc đã có số lượng tồn kho chưa
    let hasExistingBoxes = false;
    let existingBoxCount = 0;
    if (foundLot) {
      try {
        const { count } = await withTimeout(
          client
            .from('box_labels')
            .select('id', { count: 'exact', head: true })
            .eq('lot_id', foundLot.id),
          4000,
          'Quá hạn đếm thùng'
        );
        existingBoxCount = count || 0;
        const lotQty = Number(foundLot.quantity) || 0;
        hasExistingBoxes = existingBoxCount > 0 || lotQty > 0;
        if (existingBoxCount === 0 && lotQty > 0) {
          existingBoxCount = lotQty;
        }
      } catch (cntErr) {
        console.warn('Lỗi kiểm tra thùng của lot:', cntErr);
      }
    }

    // Quy tắc nghiêm ngặt:
    // Mobile Scanner TUYỆT ĐỐI KHÔNG tự động kết nối thẳng vào LOT (kể cả khi đã có LOT trên Web).
    // Toàn bộ thùng luôn được gửi lên ở trạng thái CHỜ DUYỆT (lot_id = null, status = 'unlinked').
    // Quản lý kho trên Web mẹ sẽ là người kiểm tra số lượng và bấm Duyệt/Ghép vào LOT tại trang Quản lý Pallet!
    const isConflictDuplicate = !!(foundLot && foundLot.status !== 'exported' && hasExistingBoxes);
    const targetLotId = null; // Luôn luôn là null để bắt buộc đi qua bước duyệt trên Web
    const isLinked = false;
    const targetLotCode = foundLot ? foundLot.code : null;

    // Phân biệt mã thùng nếu là đợt quét trùng với LOT đã có trong kho để bảo vệ tuyệt đối các thùng của Lô cũ không bị ghi đè
    const cleanStt = sttCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const batchSuffix = isConflictDuplicate ? `-${pallet.id.slice(-4)}` : '';

    // XỬ LÝ LÀM SẠCH ĐỢT QUÉT CŨ CHƯA DUYỆT (giới hạn timeout 3.5s tránh block mạng)
    if (isConflictDuplicate) {
      try {
        const delQ = client
          .from('box_labels')
          .delete()
          .is('lot_id', null)
          .eq('system_code', pallet.system_code || 'KHO_DONG_LANH')
          .eq('metadata->>pallet_local_id', pallet.id);
        await withTimeout(delQ, 3500, 'Dọn thùng conflict timeout');
      } catch (delErr) {
        console.warn('Lỗi dọn thùng conflict unlinked cũ:', delErr);
      }
    } else {
      try {
        const delQ = client
          .from('box_labels')
          .delete()
          .is('lot_id', null)
          .eq('system_code', pallet.system_code || 'KHO_DONG_LANH')
          .eq('metadata->>pallet_stt', sttCode);
        await withTimeout(delQ, 3500, 'Dọn thùng unlinked timeout');
      } catch (delErr) {
        console.warn('Lỗi dọn thùng unlinked cũ của STT:', delErr);
      }
    }

    // 1.9. Đảm bảo tất cả các đợt ảnh con dấu trong Pallet (đặc biệt khi quét 2+ tấm hình) đều đã được tải lên Google Drive / Storage trước khi gửi box_labels
    try {
      const freshLocalBoxes = await getBoxesByPallet(pallet.id);
      if (freshLocalBoxes && freshLocalBoxes.length === boxes.length) {
        boxes = freshLocalBoxes;
      }
      // Đồng bộ bù cả ảnh đơn lẻ (stamp_image_url) lẫn mảng nhiều ảnh đối soát (raw_text.proof_images)
      const pendingProofUriSet = new Set<string>();
      for (const b of boxes) {
        if (b.stamp_image_url && b.stamp_image_url.startsWith('file://')) {
          pendingProofUriSet.add(b.stamp_image_url);
        }
        if (b.raw_text && b.raw_text.startsWith('{')) {
          try {
            const parsed = JSON.parse(b.raw_text);
            if (parsed?.photo_uri && String(parsed.photo_uri).startsWith('file://')) {
              pendingProofUriSet.add(String(parsed.photo_uri));
            }
            if (Array.isArray(parsed?.proof_images)) {
              parsed.proof_images.forEach((u: any) => {
                if (typeof u === 'string' && u.startsWith('file://')) {
                  pendingProofUriSet.add(u);
                }
              });
            }
          } catch {}
        }
      }

      if (pendingProofUriSet.size > 0) {
        const { uploadMobileStampImageToGoogleDrive } = await import('./stampQueueService');
        const db = await getDb();
        const uploadedMap = new Map<string, { fileId: string | null; remoteUrl: string | null }>();
        let imgIdx = 0;
        for (const localUri of pendingProofUriSet) {
          imgIdx++;
          const suffix = pendingProofUriSet.size > 1 ? `${sttCode}_${imgIdx}` : sttCode;
          const upRes = await uploadMobileStampImageToGoogleDrive(localUri, suffix);
          const remoteUrl = upRes.viewUrl || upRes.imageUrl || null;
          if (upRes.success && (upRes.fileId || remoteUrl)) {
            uploadedMap.set(localUri, { fileId: upRes.fileId || null, remoteUrl });
          }
        }

        if (uploadedMap.size > 0) {
          for (const gb of boxes) {
            let changed = false;
            if (gb.stamp_image_url && uploadedMap.has(gb.stamp_image_url)) {
              const info = uploadedMap.get(gb.stamp_image_url)!;
              gb.drive_file_id = info.fileId || gb.drive_file_id;
              gb.drive_view_url = info.remoteUrl || gb.drive_view_url;
              gb.stamp_image_url = info.remoteUrl || gb.stamp_image_url;
              changed = true;
            }
            if (gb.raw_text && gb.raw_text.startsWith('{')) {
              try {
                const parsed = JSON.parse(gb.raw_text);
                if (Array.isArray(parsed?.proof_images)) {
                  const nextProofs = parsed.proof_images.map((u: string) =>
                    uploadedMap.has(u) ? (uploadedMap.get(u)!.remoteUrl || u) : u
                  );
                  parsed.proof_images = nextProofs;
                  gb.raw_text = JSON.stringify(parsed);
                  if (!gb.stamp_image_url || gb.stamp_image_url.startsWith('file://')) {
                    const firstRemote = nextProofs.find((u: string) => typeof u === 'string' && /^https?:\/\//i.test(u));
                    if (firstRemote) {
                      gb.stamp_image_url = firstRemote;
                      gb.drive_view_url = firstRemote;
                    }
                  }
                  changed = true;
                }
              } catch {}
            }
            if (changed) {
              await db.runAsync(
                `UPDATE boxes SET drive_file_id = ?, drive_view_url = ?, stamp_image_url = ?, raw_text = ? WHERE id = ?`,
                [gb.drive_file_id || null, gb.drive_view_url || null, gb.stamp_image_url || null, gb.raw_text || null, gb.id]
              );
            }
          }
        }
      }
    } catch (upErr) {
      console.warn('[syncPalletToSupabase] Cảnh báo đồng bộ bù ảnh con dấu:', upErr);
    }

    // 2. Chuẩn bị danh sách tem thùng (box_labels)
    const boxRows = boxes.map(b => {
      const validStampImg =
        b.stamp_image_url && !b.stamp_image_url.startsWith('file://')
          ? b.stamp_image_url
          : b.drive_view_url && !b.drive_view_url.startsWith('file://')
          ? b.drive_view_url
          : null;
      let proofImages: string[] | null = null;
      if (b.raw_text && b.raw_text.startsWith('{')) {
        try {
          const parsed = JSON.parse(b.raw_text);
          if (Array.isArray(parsed?.proof_images)) {
            const remoteList = parsed.proof_images.filter(
              (u: any) => typeof u === 'string' && /^https?:\/\//i.test(u)
            );
            if (remoteList.length > 0) proofImages = remoteList;
          }
        } catch {}
      }
      const cleanSku = (b.sku || 'SKU').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      const cleanLot = (b.lot_code || 'LOT').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      const idxStr = String(b.box_index || '0').padStart(3, '0');
      
      // Bổ sung cleanStt (mã STT Pallet) và batchSuffix (nếu quét trùng) vào boxCode
      let boxCode = `BOX-${cleanLot}-${cleanSku}-${cleanStt}${batchSuffix}-${idxStr}`;
      if (b.scan_type === 'stamp') {
        const cleanL1 = (b.stamp_line1 || cleanSku).replace(/[^a-zA-Z0-9]/g, '');
        const cleanL2 = (b.stamp_line2 || cleanLot).replace(/[^a-zA-Z0-9]/g, '');
        boxCode = `STAMP-${cleanL1}-${cleanL2}-${cleanStt}${batchSuffix}-${idxStr}`;
      }

      const row: any = {
        code: boxCode,
        lot_id: targetLotId, // Gán vào Lot nếu an toàn, hoặc null nếu đợt quét trùng cần server quyết định
        quantity: b.weight || 20,
        unit: b.unit || 'Kg',
        semi_finished_lot_code: b.scan_type === 'stamp' ? b.stamp_line2 : b.lot_code,
        finished_lot_code: b.scan_type === 'stamp' ? b.stamp_line2 : b.lot_code,
        system_code: pallet.system_code || 'KHO_DONG_LANH',
        status: isLinked ? 'linked' : 'unlinked',
        created_at: b.created_at,
        metadata: {
          pallet_stt: sttCode,
          pallet_local_id: pallet.id,
          tag: pallet.tag ? pallet.tag.trim().toUpperCase() : null,
          pallet_notes: pallet.notes ? pallet.notes.trim() : null,
          notes: pallet.notes ? pallet.notes.trim() : null,
          is_conflict_duplicate: isConflictDuplicate,
          conflict_lot_id: isConflictDuplicate ? foundLot.id : null,
          conflict_lot_code: isConflictDuplicate ? foundLot.code : null,
          conflict_lot_box_count: isConflictDuplicate ? existingBoxCount : null,
          scan_type: b.scan_type || 'label',
          stamp_line1: b.stamp_line1 || null,
          stamp_line2: b.stamp_line2 || null,
          box_index: b.box_index,
          sku: b.sku,
          product_name: b.product_name,
          spec: b.spec,
          shift_group: b.shift_group,
          production_place: b.shift_group || null,
          factory: b.shift_group || null,
          region: b.region,
          production_date: b.scan_type === 'stamp' ? null : (b.production_date || null),
          packaging_date: b.packaging_date || null,
          raw_material_date: b.scan_type === 'stamp' ? (b.raw_material_date || null) : null,
          // Đính kèm ảnh con dấu Google Drive của đợt quét này (hỗ trợ cả 1 ảnh và nhiều ảnh chụp liên tiếp)
          drive_file_id: b.drive_file_id || null,
          drive_view_url: b.drive_view_url && !b.drive_view_url.startsWith('file://') ? b.drive_view_url : validStampImg,
          stamp_image_url: validStampImg,
          ...(proofImages ? { proof_images: proofImages } : {}),
          created_by_name: userName || null,
          device_platform: 'Android',
        }
      };
      if (companyId) row.company_id = companyId;
      if (userId) row.created_by = userId;

      return row;
    });

    // 3. Upsert vào bảng box_labels (giới hạn timeout tối đa 12s)
    const { error: boxErr } = await withTimeout(
      (client.from('box_labels') as any).upsert(boxRows, { onConflict: 'code' }),
      12000,
      'Quá thời gian gửi dữ liệu thùng hàng lên máy chủ (12s). Vui lòng kiểm tra lại kết nối mạng!'
    );

    if (boxErr) {
      throw new Error('Lỗi đồng bộ thùng: ' + boxErr.message);
    }

    // 3.1 Nếu Pallet có mã phụ (tag) và Lô đã tồn tại, đồng bộ vào bảng lot_tags của Web mẹ
    if (targetLotId && pallet.tag && pallet.tag.trim()) {
      const cleanTag = pallet.tag.trim().toUpperCase();
      try {
        const { data: existTag } = await client
          .from('lot_tags')
          .select('id')
          .eq('lot_id', targetLotId)
          .eq('tag', cleanTag)
          .maybeSingle();

        if (!existTag) {
          await client.from('lot_tags').insert({
            lot_id: targetLotId,
            tag: cleanTag,
            added_at: new Date().toISOString()
          });
        }
      } catch (tagErr) {
        console.warn('Lỗi ghi lot_tags:', tagErr);
      }
    }

    // 3.2 Nếu Pallet có ghi chú và Lô đã tồn tại nhưng chưa có ghi chú, cập nhật ghi chú cho Lô
    if (targetLotId && pallet.notes && pallet.notes.trim()) {
      try {
        const { data: currentLot } = await client
          .from('lots')
          .select('notes')
          .eq('id', targetLotId)
          .maybeSingle();

        if (currentLot && !currentLot.notes) {
          await client
            .from('lots')
            .update({ notes: pallet.notes.trim() })
            .eq('id', targetLotId);
        }
      } catch (noteErr) {
        console.warn('Lỗi cập nhật ghi chú lô:', noteErr);
      }
    }

    // 4. Đánh dấu Pallet trên thiết bị là đã đồng bộ
    await markPalletSynced(pallet.id);

    if (isConflictDuplicate) {
      return {
        success: true,
        isLinked: false,
        message: `ℹ️ Đã gửi ${boxes.length} thùng lên Server an toàn. STT "${sttCode}" đã có LOT "${targetLotCode}" (${existingBoxCount} thùng) trong kho — Server đã chuyển vào mục "Chờ duyệt" để Quản lý kiểm tra và phê duyệt phương án xử lý (Thay thế, Tách LOT, hoặc Hủy)!`
      };
    } else if (foundLot) {
      return {
        success: true,
        isLinked: false,
        message: `✅ Đã gửi ${boxes.length} thùng lên Server thành công. STT "${sttCode}" khớp với LOT "${foundLot.code}" — Vui lòng vào trang Quản lý Pallet để Duyệt & Ghép vào LOT!`
      };
    } else {
      return {
        success: true,
        isLinked: false,
        message: `✅ Đã lưu ${boxes.length} thùng lên mục "Chờ duyệt LOT". Trên Server chưa có LOT mang STT "${sttCode}". Vui lòng vào trang Quản lý Pallet để Duyệt & Tạo LOT!`
      };
    }
  } catch (err: any) {
    await markPalletSyncError(pallet.id, err.message);
    return { success: false, message: err.message };
  }
}

/**
 * Pull updated boxes from Supabase for a pallet:
 * Đồng bộ hai chiều: Hỗ trợ kéo tem về điện thoại dù Pallet đã kết nối hay đang ở mục Chưa kết nối!
 */
export async function pullPalletFromSupabase(
  palletId: string,
  palletCode: string
): Promise<{ success: boolean; count: number; message: string }> {
  try {
    const client = await getSupabaseClient();
    const sttCode = palletCode.trim().toUpperCase();
    const encodedSeq = encodeSTT(sttCode);

    // 1. Kiểm tra xem Pallet này đã có Lot trên Web chưa
    let foundLot: any = null;
    if (encodedSeq !== null) {
      const { data } = await client.from('lots').select('id, code').eq('daily_seq', encodedSeq).maybeSingle();
      if (data) foundLot = data;
    }
    if (!foundLot) {
      const { data } = await client.from('lots').select('id, code').or(`code.eq.${sttCode},production_code.eq.${sttCode}`).maybeSingle();
      if (data) foundLot = data;
    }

    let cloudBoxes: any[] = [];

    if (foundLot) {
      // 2A. Lấy theo lot_id
      const { data, error: boxErr } = await client
        .from('box_labels')
        .select(`
          id,
          code,
          quantity,
          unit,
          semi_finished_lot_code,
          finished_lot_code,
          metadata,
          created_at,
          products ( name, sku, internal_name )
        `)
        .eq('lot_id', foundLot.id)
        .order('code', { ascending: true });

      if (boxErr) throw boxErr;
      cloudBoxes = data || [];
    }

    // Nếu Lot chưa có thùng hoặc chưa tìm thấy Lot: tìm tiếp ở mục Chưa kết nối theo metadata->>pallet_stt
    if (cloudBoxes.length === 0) {
      const { data, error: boxErr } = await client
        .from('box_labels')
        .select(`
          id,
          code,
          quantity,
          unit,
          semi_finished_lot_code,
          finished_lot_code,
          metadata,
          created_at,
          products ( name, sku, internal_name )
        `)
        .filter('metadata->>pallet_stt', 'eq', sttCode)
        .order('code', { ascending: true });

      if (boxErr) throw boxErr;
      cloudBoxes = data || [];
    }

    if (cloudBoxes.length === 0) {
      return { success: false, count: 0, message: `Không tìm thấy dữ liệu thùng cho STT ${sttCode} trên máy chủ web.` };
    }

    await replacePalletBoxesFromCloud(palletId, cloudBoxes);

    return {
      success: true,
      count: cloudBoxes.length,
      message: `Đã tải ${cloudBoxes.length} thùng từ chanhthu.click về điện thoại thành công!`
    };
  } catch (err: any) {
    return { success: false, count: 0, message: 'Lỗi đồng bộ từ máy chủ: ' + err.message };
  }
}

/**
 * Xóa / Gỡ liên kết tem thùng trên Supabase khi người dùng xóa trên điện thoại
 */
export async function unlinkBoxOnSupabase(boxCode: string): Promise<{ success: boolean; message: string }> {
  try {
    const client = await getSupabaseClient();
    const { error } = await client
      .from('box_labels')
      .update({ lot_id: null, status: 'printed' })
      .eq('code', boxCode);

    if (error) throw error;
    return { success: true, message: 'Đã gỡ tem trên máy chủ' };
  } catch (err: any) {
    return { success: false, message: err.message };
  }
}

/**
 * Tải toàn bộ danh mục quy tắc giải mã dấu đóng từ Supabase về SQLite máy con
 */
export async function syncStampDictionariesFromSupabase(): Promise<{ success: boolean; count: number; message: string }> {
  try {
    const client = await getSupabaseClient();
    const { data, error } = await client
      .from('stamp_dictionaries')
      .select('category, code, name, description, sort_order')
      .eq('is_active', true);

    if (error) throw error;
    if (!data || data.length === 0) {
      return { success: false, count: 0, message: 'Máy chủ chưa có quy tắc dấu đóng nào được kích hoạt.' };
    }

    const savedCount = await saveStampDictionaries(data as any);

    // Đồng bộ cấu hình mẫu định dạng dấu đóng động
    try {
      const { data: formatsData } = await client
        .from('stamp_formats')
        .select('*')
        .eq('is_active', true);
      if (formatsData && formatsData.length > 0) {
        await saveStampFormats(formatsData as any);
      }
    } catch (fmtErr) {
      console.warn('Lỗi tải stamp_formats:', fmtErr);
    }

    await AsyncStorage.setItem('last_stamp_sync_time', new Date().toISOString());

    return {
      success: true,
      count: savedCount,
      message: `Đã đồng bộ thành công ${savedCount} quy tắc và mẫu định dạng từ máy chủ!`
    };
  } catch (err: any) {
    console.warn('Lỗi syncStampDictionariesFromSupabase:', err);
    return {
      success: false,
      count: 0,
      message: 'Lỗi tải quy tắc từ máy chủ: ' + (err.message || 'Không thể kết nối')
    };
  }
}

/**
 * Xóa toàn bộ thùng của 1 Pallet trên Supabase khi người dùng xóa Pallet trên điện thoại
 */
export async function deletePalletFromSupabase(palletCode: string): Promise<{ success: boolean; message: string }> {
  try {
    const client = await getSupabaseClient();
    const sttCode = palletCode.trim().toUpperCase();
    
    // Xóa các thùng thuộc Pallet này (dựa vào metadata pallet_stt)
    const { error } = await client
      .from('box_labels')
      .delete()
      .filter('metadata->>pallet_stt', 'eq', sttCode);

    if (error) throw error;
    return { success: true, message: `Đã dọn dẹp dữ liệu của STT ${sttCode} trên máy chủ` };
  } catch (err: any) {
    return { success: false, message: err.message };
  }
}

async function fetchAllPaginated<T>(
  client: any,
  table: string,
  selectQuery: string,
  applyFilter?: (q: any) => any,
  pageSize = 1000
): Promise<T[]> {
  let all: T[] = [];
  let from = 0;
  while (true) {
    let q = client.from(table).select(selectQuery).range(from, from + pageSize - 1);
    if (applyFilter) q = applyFilter(q);
    const { data, error } = await withTimeout(
      q,
      20000,
      `Quá thời gian tải dữ liệu trang từ bảng ${table}`
    ).catch(e => {
      console.warn(`Timeout/lỗi fetchAllPaginated cho ${table}:`, e);
      return { data: null, error: e };
    });
    if (error) {
      console.warn(`Warning in fetchAllPaginated for ${table}:`, error);
      break;
    }
    if (!data || data.length === 0) break;
    all = [...all, ...data];
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

/**
 * Tải toàn bộ danh sách Pallet/LOT từ Supabase (Web mẹ)
 * Bao gồm:
 * 1. Các LOT thực sự có tem thùng (box_labels!inner) - hỗ trợ phân trang tự động vượt qua 1000+ LOT
 * 2. Các Pallet ở mục Chưa kết nối (chờ duyệt LOT)
 */
export async function fetchCloudPallets(): Promise<{
  success: boolean;
  data: CloudPallet[];
  isFromCache?: boolean;
  message?: string;
}> {
  try {
    const client = await getSupabaseClient();
    const storedSys = await AsyncStorage.getItem('config_system_code');
    const systemCode = storedSys || 'KHO_DONG_LANH';

    // 1. Lấy danh sách các LOT có tem thùng (box_labels!inner) thuộc kho hiện tại
    // Tự động phân trang, không bị giới hạn 100 hay 1000 bản ghi
    const lots = await fetchAllPaginated<any>(
      client,
      'lots',
      `
        id,
        code,
        daily_seq,
        status,
        quantity,
        packaging_date,
        peeling_date,
        created_at,
        notes,
        metadata,
        system_code,
        products ( name, sku, aliases ),
        positions!positions_lot_id_fkey (
          code
        ),
        box_labels!inner (
          id,
          code,
          quantity,
          unit,
          metadata
        )
      `,
      q => q.eq('system_code', systemCode).order('created_at', { ascending: false })
    );

    // 2. Lấy danh sách các tem thùng ở mục Chưa kết nối (chờ duyệt LOT)
    const unlinkedBoxes = await fetchAllPaginated<any>(
      client,
      'box_labels',
      `
        id,
        code,
        quantity,
        unit,
        metadata,
        created_at,
        products ( name, sku, aliases )
      `,
      q => q.is('lot_id', null).order('created_at', { ascending: false })
    );

    const list: CloudPallet[] = [];
    const seenStts = new Set<string>();

    // Xử lý các Lô đã tạo trên Web
    (lots || []).forEach((l: any) => {
      const decoded = decodeSTT(l.daily_seq);
      const stt = decoded || l.metadata?.created_from_pallet_stt || l.code;
      if (!stt) return;
      
      const boxes = Array.isArray(l.box_labels) ? l.box_labels : [];
      const totalWeight = boxes.length > 0
        ? boxes.reduce((sum: number, b: any) => sum + (Number(b.quantity) || 0), 0)
        : (Number(l.quantity) * 20);

      // Trích xuất mã phụ tag nếu có trong box_labels metadata hoặc lot metadata
      let tag = l.metadata?.tag || null;
      if (!tag && boxes.length > 0) {
        for (const b of boxes) {
          if (b.metadata?.pallet_tag || b.metadata?.tag) {
            tag = b.metadata.pallet_tag || b.metadata.tag;
            break;
          }
        }
      }

      const firstBoxMeta = boxes[0]?.metadata || {};
      const productionPlace = l.metadata?.production_place || firstBoxMeta.production_place || firstBoxMeta.factory || firstBoxMeta.shift_group || null;
      const materialZone = l.metadata?.material_zone || firstBoxMeta.region || firstBoxMeta.province || null;
      const packagingDate = l.packaging_date || firstBoxMeta.packaging_date || null;
      const productionDate = l.peeling_date || firstBoxMeta.production_date || null;

      const isStamp = boxes.some((b: any) => 
        b.metadata?.scan_type === 'stamp' || 
        !!b.metadata?.stamp_line1 || 
        !!b.metadata?.stamp_line2 || 
        (b.code && b.code.startsWith('STAMP-'))
      );

      let isSpecial12 = false;
      const sampleL1 = firstBoxMeta.stamp_line1 || firstBoxMeta.sku || l.products?.sku || '';
      const c12 = sampleL1.replace(/[^0-9]/g, '').slice(0, 12);
      if (c12.length >= 12 && DEFAULT_STAMP_DICTIONARY.special_12?.[c12]) {
        isSpecial12 = true;
      }

      // Trích xuất vị trí kho (location / position)
      let locationCode: string | null = null;
      if (Array.isArray(l.positions) && l.positions.length > 0) {
        locationCode = l.positions.map((p: any) => p.code).filter(Boolean).join(', ');
      }
      if (!locationCode) {
        locationCode = l.metadata?.location_code || l.metadata?.location || l.metadata?.position || null;
      }

      list.push({
        id: l.id,
        stt: stt.trim().toUpperCase(),
        lot_code: l.code,
        lot_id: l.id,
        boxes_count: boxes.length > 0 ? boxes.length : (Number(l.quantity) || 0),
        total_weight: totalWeight,
        is_linked: true,
        status: l.status,
        product_name: l.products?.name || (firstBoxMeta.product_name ?? null),
        sku: l.products?.sku || (firstBoxMeta.sku ?? null),
        product_aliases: l.products?.aliases || firstBoxMeta.product_aliases || firstBoxMeta.aliases || null,
        tag,
        notes: l.notes || l.metadata?.notes || null,
        production_place: productionPlace,
        material_zone: materialZone,
        packaging_date: packagingDate,
        production_date: productionDate,
        location_code: locationCode,
        scan_type: isStamp ? 'stamp' : 'label',
        is_special_12: isSpecial12,
        created_at: l.created_at
      });
      seenStts.add(stt.trim().toUpperCase());
    });

    // Gom nhóm các tem chưa duyệt Lô theo pallet_stt
    const unlinkedMap = new Map<string, any[]>();
    (unlinkedBoxes || []).forEach((b: any) => {
      const rawStt = b.metadata?.pallet_stt;
      if (!rawStt) return;
      const cleanStt = String(rawStt).trim().toUpperCase();
      if (!unlinkedMap.has(cleanStt)) {
        unlinkedMap.set(cleanStt, []);
      }
      unlinkedMap.get(cleanStt)!.push(b);
    });

    unlinkedMap.forEach((boxes, stt) => {
      // Nếu STT này đã có trong Lots (ví dụ vừa được duyệt Lô), bỏ qua nhóm unlinked
      if (seenStts.has(stt)) return;

      const totalWeight = boxes.reduce((sum: number, b: any) => sum + (Number(b.quantity) || 0), 0);
      const firstMeta = boxes[0]?.metadata || {};
      const productionPlace = firstMeta.production_place || firstMeta.factory || firstMeta.shift_group || null;
      const materialZone = firstMeta.region || firstMeta.province || null;
      const packagingDate = firstMeta.packaging_date || null;
      const productionDate = firstMeta.production_date || null;
      const locationCode = firstMeta.location_code || firstMeta.location || firstMeta.position || null;

      const isStamp = boxes.some((b: any) => 
        b.metadata?.scan_type === 'stamp' || 
        !!b.metadata?.stamp_line1 || 
        !!b.metadata?.stamp_line2 || 
        (b.code && b.code.startsWith('STAMP-'))
      );
      let isSpecial12 = false;
      const sampleL1 = firstMeta.stamp_line1 || firstMeta.sku || boxes[0]?.products?.sku || '';
      const c12 = sampleL1.replace(/[^0-9]/g, '').slice(0, 12);
      if (c12.length >= 12 && DEFAULT_STAMP_DICTIONARY.special_12?.[c12]) {
        isSpecial12 = true;
      }

      list.push({
        id: 'unlinked_' + stt,
        stt,
        lot_code: null,
        lot_id: null,
        boxes_count: boxes.length,
        total_weight: totalWeight,
        is_linked: false,
        product_name: firstMeta.product_name || boxes[0]?.products?.name || null,
        sku: firstMeta.sku || boxes[0]?.products?.sku || null,
        product_aliases: boxes[0]?.products?.aliases || firstMeta.product_aliases || firstMeta.aliases || null,
        tag: firstMeta.pallet_tag || firstMeta.tag || null,
        notes: firstMeta.pallet_notes || firstMeta.notes || null,
        production_place: productionPlace,
        material_zone: materialZone,
        packaging_date: packagingDate,
        production_date: productionDate,
        location_code: locationCode,
        scan_type: isStamp ? 'stamp' : 'label',
        is_special_12: isSpecial12,
        created_at: boxes[0]?.created_at || new Date().toISOString()
      });
    });

    // Sắp xếp theo ngày tạo mới nhất lên đầu
    list.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    // Tự động lưu bản sao vào SQLite cache trên máy
    if (list.length > 0) {
      saveCloudPalletsToCache(list, true).catch(e => console.warn('Cache save error:', e));
      AsyncStorage.setItem('cloud_pallets_last_synced_at', new Date().toISOString());
      AsyncStorage.setItem('cloud_pallets_cached_count', String(list.length));
    }

    return { success: true, data: list, isFromCache: false };
  } catch (err: any) {
    console.warn('Lỗi fetchCloudPallets, tự động chuyển sang đọc từ SQLite Cache:', err.message);
    try {
      const cached = await getCloudPalletsFromCache();
      if (cached && cached.length > 0) {
        return {
          success: true,
          data: cached,
          isFromCache: true,
          message: 'Đang xem dữ liệu ngoại tuyến (Offline)'
        };
      }
    } catch {}
    return { success: false, data: [], message: err.message };
  }
}

/**
 * Tải chi tiết các thùng hàng của 1 Pallet trên Cloud (Supabase)
 * Tự động dự phòng đọc từ SQLite cache nếu mất mạng hoặc lỗi máy chủ (502/timeout)
 */
export async function fetchCloudPalletBoxes(
  stt: string,
  lotId?: string | null
): Promise<{ success: boolean; data: BoxLabel[]; message?: string; isFromCache?: boolean }> {
  const cleanStt = (stt || '').trim().toUpperCase();

  try {
    const client = await getSupabaseClient();
    let cloudBoxes: any[] = [];

    // 1. Nếu có lot_id: Truy vấn trực tiếp theo lot_id (dùng B-Tree Index, siêu nhanh, không bao giờ timeout/502)
    if (lotId) {
      const { data, error } = await client
        .from('box_labels')
        .select(`
          id,
          code,
          quantity,
          unit,
          semi_finished_lot_code,
          finished_lot_code,
          metadata,
          created_at,
          products ( name, sku, internal_name )
        `)
        .eq('lot_id', lotId)
        .order('code', { ascending: true });

      if (error) throw error;
      cloudBoxes = data || [];
    }

    // 2. Nếu chưa có thùng (hoặc chưa gán lot_id), tìm theo metadata->>pallet_stt
    if (cloudBoxes.length === 0 && cleanStt) {
      const { data, error } = await client
        .from('box_labels')
        .select(`
          id,
          code,
          quantity,
          unit,
          semi_finished_lot_code,
          finished_lot_code,
          metadata,
          created_at,
          products ( name, sku, internal_name )
        `)
        .filter('metadata->>pallet_stt', 'eq', cleanStt)
        .order('code', { ascending: true });

      if (!error && data) {
        cloudBoxes = data;
      }
    }

    const boxLabels: BoxLabel[] = cloudBoxes.map((b: any, idx: number) => {
      const meta = b.metadata || {};
      let boxIndex = String(meta.box_index || '');
      if (!boxIndex && b.code) {
        const parts = b.code.split('-');
        const last = parts[parts.length - 1];
        if (!isNaN(parseInt(last))) {
          boxIndex = parseInt(last, 10).toString();
        }
      }
      if (!boxIndex) boxIndex = String(idx + 1);

      let stampLine1 = meta.stamp_line1 || '';
      let stampLine2 = meta.stamp_line2 || b.finished_lot_code || b.semi_finished_lot_code || '';
      if (!stampLine1 && b.code?.startsWith('STAMP-')) {
        const parts = b.code.split('-');
        if (parts.length >= 3) {
          stampLine1 = parts[1] || '';
          stampLine2 = parts[2] || '';
        }
      }

      const isStamp = meta.scan_type === 'stamp' || !!stampLine1 || !!stampLine2 || (b.code && b.code.startsWith('STAMP-'));

      // Kiểm tra ngoại lệ 12 số trọn gói (special_12)
      let isSpecial12 = false;
      let special12Code = '';
      let special12Name = '';
      const rawL1 = stampLine1 || meta.sku || b.products?.sku || '';
      const c12 = rawL1.replace(/[^0-9]/g, '').slice(0, 12);
      if (c12.length >= 12 && DEFAULT_STAMP_DICTIONARY.special_12?.[c12]) {
        isSpecial12 = true;
        special12Code = c12;
        special12Name = DEFAULT_STAMP_DICTIONARY.special_12[c12];
      }

      // Giải mã Dòng 2 cho trường hợp con dấu (Ink Stamp)
      let factory = meta.shift_group || '';
      let packagingDate = meta.packaging_date || '';
      let rawMaterialDate = meta.raw_material_date || meta.production_date || '';
      let supplierCode = meta.supplier || meta.supplier_code || '';
      let supplierName = '';
      let province = meta.region || '';

      if (isStamp && stampLine2) {
        const cleanL2 = stampLine2.replace(/[^0-9]/g, '');
        if (cleanL2.length >= 1) {
          const fCode = cleanL2.substring(0, 1);
          if (!factory) factory = DEFAULT_STAMP_DICTIONARY.factory?.[fCode] || `Nhà máy ${fCode}`;
        }
        if (cleanL2.length >= 5 && !packagingDate) {
          packagingDate = `${cleanL2.substring(1, 3)}/${cleanL2.substring(3, 5)}`;
        }
        if (cleanL2.length >= 11 && !rawMaterialDate) {
          const DD = cleanL2.substring(5, 7);
          const MM = cleanL2.substring(7, 9);
          const YY = cleanL2.substring(9, 11);
          rawMaterialDate = `${DD}/${MM}/20${YY}`;
        }
        if (cleanL2.length >= 14 && !supplierCode) {
          supplierCode = cleanL2.substring(11, 14);
        }
        if (cleanL2.length >= 16 && !province) {
          const pCode = cleanL2.substring(14, 16);
          province = DEFAULT_STAMP_DICTIONARY.province?.[pCode] || `Tỉnh mã ${pCode}`;
        }
      }

      if (supplierCode) {
        supplierName = `Mã NCC ${supplierCode}`;
      }

      // Xác định quy cách chuẩn xác: nếu là ngoại lệ 12 số, ẩn phân đoạn 14 số chuẩn
      let specVal = meta.spec || '';
      if (isSpecial12 && special12Name) {
        const parts = special12Name.split(' - ').map((s: string) => s.trim());
        specVal = parts.length >= 2 ? `${parts[1]}${parts[2] ? ` (${parts[2]})` : ''}` : 'Ngoại lệ trọn gói';
      }

      return {
        id: b.id,
        pallet_id: 'cloud_' + cleanStt,
        sku: isSpecial12 ? special12Code : (meta.sku || b.products?.sku || 'SKU'),
        lot_code: b.finished_lot_code || b.semi_finished_lot_code || meta.lot_code || stampLine2 || 'LOT',
        product_name: isSpecial12 ? special12Name : (meta.product_name || b.products?.name || b.products?.internal_name || 'Hàng đông lạnh'),
        box_index: boxIndex,
        weight: Number(b.quantity) || 20,
        unit: b.unit || 'Kg',
        shift_group: factory,
        region: province,
        production_date: isStamp ? '' : (meta.production_date || ''),
        packaging_date: packagingDate,
        raw_material_date: isStamp ? rawMaterialDate : '',
        supplier: supplierCode,
        supplier_name: supplierName,
        spec: specVal,
        raw_text: meta.raw_text || '',
        scan_type: isStamp ? 'stamp' : (meta.scan_type || 'label'),
        stamp_line1: stampLine1 || null,
        stamp_line2: stampLine2 || null,
        is_special_12: isSpecial12,
        special_12_code: special12Code,
        special_12_name: special12Name,
        sync_status: 'synced',
        created_at: b.created_at
      };
    });

    // Sắp xếp theo box_index
    boxLabels.sort((a, b) => (parseInt(a.box_index, 10) || 0) - (parseInt(b.box_index, 10) || 0));

    // Lưu bản sao tem thùng vào SQLite cache trên máy
    if (boxLabels.length > 0) {
      saveCloudBoxesToCache(cleanStt, lotId, boxLabels).catch(e => console.warn('Cache boxes save error:', e));
    }

    return { success: true, data: boxLabels, isFromCache: false };
  } catch (err: any) {
    console.warn('Lỗi kết nối khi tải chi tiết thùng, tự động đọc từ SQLite cache:', err?.message);

    // Tự động dự phòng đọc từ SQLite cache trên máy
    try {
      const cached = await getCloudBoxesFromCache(cleanStt, lotId);
      if (cached && cached.length > 0) {
        return {
          success: true,
          data: cached,
          isFromCache: true,
          message: 'Đang xem dữ liệu thùng ngoại tuyến (Offline)'
        };
      }
    } catch {}

    return {
      success: false,
      data: [],
      message: 'Không thể kết nối máy chủ để tải thùng và máy chưa có bản lưu ngoại tuyến.'
    };
  }
}

export interface ProductSuggestion {
  id: string;
  name: string;
  sku: string;
  aliases?: string | null;
  unit?: string | null;
  available_units?: string[];
}

/**
 * Tải danh mục sản phẩm từ Web mẹ để gợi ý autocomplete khi người dùng tìm kiếm / gõ tắt
 * Tự động đồng bộ các đơn vị tính cài đặt trên Web mẹ (đơn vị cơ sở + đơn vị quy đổi từ bảng product_units)
 */
export async function fetchProductsForSuggestions(): Promise<ProductSuggestion[]> {
  try {
    const client = await getSupabaseClient();
    const storedSys = await AsyncStorage.getItem('config_system_code');
    const systemCode = storedSys || 'KHO_DONG_LANH';

    // 1. Fetch song song products, product_units, units để ghép đúng danh sách đơn vị như Web mẹ
    const [prodRes, pUnitRes, unitRes] = await Promise.all([
      client
        .from('products')
        .select('id, name, sku, aliases, unit')
        .eq('system_type', systemCode)
        .order('name'),
      client
        .from('product_units')
        .select('product_id, unit_id, conversion_rate'),
      client
        .from('units')
        .select('id, name'),
    ]);

    let products = prodRes.data;
    if (prodRes.error || !products || products.length === 0) {
      const { data: allData } = await client
        .from('products')
        .select('id, name, sku, aliases, unit')
        .order('name')
        .limit(500);
      products = allData || [];
    }

    const pUnits = pUnitRes.data || [];
    const unitList = unitRes.data || [];
    const unitMap = new Map<string, string>();
    unitList.forEach((u: any) => {
      if (u.id && u.name) unitMap.set(u.id, u.name.trim());
    });

    const pUnitsByProd = new Map<string, Array<{ unit_name: string; rate: number }>>();
    pUnits.forEach((pu: any) => {
      const uName = unitMap.get(pu.unit_id);
      if (pu.product_id && uName) {
        if (!pUnitsByProd.has(pu.product_id)) {
          pUnitsByProd.set(pu.product_id, []);
        }
        pUnitsByProd.get(pu.product_id)!.push({
          unit_name: uName,
          rate: Number(pu.conversion_rate) || 1,
        });
      }
    });

    const enriched: ProductSuggestion[] = (products || []).map((p: any) => {
      const baseUnit = (p.unit || 'Kg').trim();
      const unitsList: string[] = [];

      // 1. Đơn vị quy đổi cài đặt trên Web mẹ (VD: Thùng (20kg))
      const pus = pUnitsByProd.get(p.id) || [];
      pus.forEach(pu => {
        const uName = pu.unit_name.split('(')[0].trim();
        const normU = uName.toLowerCase();
        if (normU === baseUnit.toLowerCase()) return;
        const rate = pu.rate;
        const label = rate > 0 ? `${uName} (${rate}kg)` : uName;
        if (!unitsList.includes(label)) {
          unitsList.push(label);
        }
      });

      // 2. Đơn vị cơ sở cài đặt trên Web mẹ (VD: Kg)
      if (!unitsList.includes(baseUnit)) {
        unitsList.push(baseUnit);
      }

      return {
        id: p.id,
        name: p.name,
        sku: p.sku,
        aliases: p.aliases,
        unit: p.unit,
        available_units: unitsList,
      };
    });

    if (enriched.length > 0) {
      saveProductsToCache(enriched).catch(e => console.warn('Cache products error:', e));
      return enriched;
    }

    return await getProductsFromCache();
  } catch (e) {
    console.warn('fetchProductsForSuggestions error, using cache:', e);
    return await getProductsFromCache();
  }
}

/**
 * Tải đồng bộ toàn bộ LOT và danh mục sản phẩm về SQLite để xem ngoại tuyến (Offline)
 */
export async function syncCloudPalletsOffline(options?: {
  forceFull?: boolean;
}): Promise<{ success: boolean; count: number; message: string; lastSyncedAt?: string }> {
  try {
    const palletRes = await fetchCloudPallets();
    await fetchProductsForSuggestions();

    if (!palletRes.success && palletRes.data.length === 0) {
      return {
        success: false,
        count: 0,
        message: palletRes.message || 'Không thể kết nối máy chủ để tải dữ liệu'
      };
    }

    const now = new Date().toISOString();
    await AsyncStorage.setItem('cloud_pallets_last_synced_at', now);
    await AsyncStorage.setItem('cloud_pallets_cached_count', String(palletRes.data.length));

    return {
      success: true,
      count: palletRes.data.length,
      lastSyncedAt: now,
      message: `Đã lưu thành công ${palletRes.data.length} LOT vào máy để xem ngoại tuyến!`
    };
  } catch (err: any) {
    return { success: false, count: 0, message: err.message };
  }
}

/**
 * Lấy thông tin lần đồng bộ offline cuối
 */
export async function getLastOfflineSyncInfo(): Promise<{
  lastSyncedAt: string | null;
  count: number;
}> {
  try {
    const time = await AsyncStorage.getItem('cloud_pallets_last_synced_at');
    const countStr = await AsyncStorage.getItem('cloud_pallets_cached_count');
    return {
      lastSyncedAt: time,
      count: parseInt(countStr || '0', 10) || 0
    };
  } catch {
    return { lastSyncedAt: null, count: 0 };
  }
}

export interface WarehouseMapOfflineData {
  zones: any[];
  positions: any[];
  cachedAt: string;
  totalPositions: number;
  totalWarehouses: number;
}

// In-Memory RAM Cache for instant 0ms access
let memoryWarehouseMapCache: WarehouseMapOfflineData | null = null;

export function getMemoryWarehouseMapCache(): WarehouseMapOfflineData | null {
  return memoryWarehouseMapCache;
}

/**
 * Tải đồng bộ toàn bộ Sơ Đồ Kho (Zones, Positions, Lots gán vị trí) về máy để xem ngoại tuyến (Offline)
 */
export async function syncWarehouseMapOffline(): Promise<{
  success: boolean;
  totalPositions: number;
  totalWarehouses: number;
  lastSyncedAt?: string;
  zones?: any[];
  positions?: any[];
  message: string;
}> {
  try {
    const client = await getSupabaseClient();

    // 1. Fetch Zones for Cold Storage (bao gồm cờ is_hall và display_order)
    const { data: zonesData, error: zonesErr } = await client
      .from('zones')
      .select('id, name, parent_id, system_type, display_order, is_hall')
      .eq('system_type', 'KHO_DONG_LANH');

    if (zonesErr) throw zonesErr;
    const rawZones = zonesData || [];

    // 2. Fetch all positions & zone associations
    const [posRes, zpRes] = await Promise.all([
      client
        .from('positions')
        .select('id, code, lot_id, system_type')
        .eq('system_type', 'KHO_DONG_LANH'),
      client.from('zone_positions').select('position_id, zone_id')
    ]);

    if (posRes.error) throw posRes.error;

    const rawPositions = posRes.data || [];
    const zpList = zpRes.data || [];

    const zpMap = new Map<string, string[]>();
    zpList.forEach((item: any) => {
      const list = zpMap.get(item.position_id) || [];
      list.push(item.zone_id);
      zpMap.set(item.position_id, list);
    });

    // 3. Fetch Lots info for occupied positions in chunks of 80 (avoids HTTP 414 Request-URI Too Long)
    const occupiedLotIds = Array.from(new Set(rawPositions.map((p: any) => p.lot_id).filter(Boolean)));
    const lotMap = new Map<string, any>();

    if (occupiedLotIds.length > 0) {
      // Load cached products as fallback if RLS / offline prevents joining products table
      const cachedProds = await getProductsFromCache().catch(() => []);
      const prodCacheMap = new Map<string, any>();
      (cachedProds || []).forEach((cp: any) => {
        if (cp?.id) prodCacheMap.set(cp.id, cp);
      });

      const CHUNK_SIZE = 80;
      const chunkPromises: Promise<any>[] = [];
      for (let i = 0; i < occupiedLotIds.length; i += CHUNK_SIZE) {
        const chunk = occupiedLotIds.slice(i, i + CHUNK_SIZE);
        chunkPromises.push(
          client
            .from('lots')
            .select(`
              id,
              code,
              daily_seq,
              product_id,
              packaging_date,
              peeling_date,
              raw_material_date,
              inbound_date,
              production_code,
              batch_code,
              notes,
              metadata,
              quantity,
              products ( name, sku, unit, aliases ),
              lot_items ( product_id, quantity, unit, products ( name, sku, unit, aliases ) ),
              lot_tags ( tag )
            `)
            .in('id', chunk)
        );
      }

      const stampCodesMap = new Map<string, Set<string>>();
      const fetchAllBoxLabelStamps = async () => {
        const PAGE_SIZE = 1000;
        let from = 0;
        while (true) {
          const { data, error } = await client
            .from('box_labels')
            .select('id, lot_id, finished_lot_code, semi_finished_lot_code, stamp_line1:metadata->>stamp_line1, stamp_line2:metadata->>stamp_line2, lots!inner(system_code)')
            .not('lot_id', 'is', null)
            .eq('lots.system_code', 'KHO_DONG_LANH')
            .order('id', { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error || !data || data.length === 0) break;
          data.forEach((bl: any) => {
            if (!bl?.lot_id) return;
            let set = stampCodesMap.get(bl.lot_id);
            if (!set) {
              set = new Set<string>();
              stampCodesMap.set(bl.lot_id, set);
            }
            [bl.stamp_line1, bl.stamp_line2, bl.finished_lot_code, bl.semi_finished_lot_code].forEach((v: any) => {
              const s = typeof v === 'string' ? v.trim() : '';
              if (s) set!.add(s);
            });
          });
          if (data.length < PAGE_SIZE) break;
          from += PAGE_SIZE;
        }
      };

      const [chunkResults] = await Promise.all([
        Promise.all(chunkPromises),
        fetchAllBoxLabelStamps().catch(() => {})
      ]);
      chunkResults.forEach((res: any) => {
        if (res.data) {
          res.data.forEach((l: any) => {
            const rawTags = [
              ...(l.lot_tags || []).map((t: any) => t.tag),
              l.metadata?.tag,
              l.metadata?.pallet_tag
            ].filter(Boolean);
            const tags = Array.from(new Set(rawTags.map(t => String(t).trim()))).filter(t => 
              t && !t.startsWith('MERGED_FROM:') && !t.startsWith('MERGED_DATA:')
            );
            const tagsStr = tags.length > 0 ? tags.join(', ') : '';

            const allItems = l.lot_items || [];
            const fallbackLotProd = l.product_id ? prodCacheMap.get(l.product_id) : null;
            const itemProdNames = allItems
              .map((it: any) => it.products?.name || (it.product_id ? prodCacheMap.get(it.product_id)?.name : null))
              .filter(Boolean);
            const allProdNames = Array.from(new Set(
              itemProdNames.length > 0
                ? itemProdNames
                : [l.products?.name || fallbackLotProd?.name, l.metadata?.product_name].filter(Boolean)
            )) as string[];
            const prodName = allProdNames.length > 0
              ? allProdNames.join(', ')
              : (tagsStr ? `Hàng ${tagsStr}` : 'Hàng đông lạnh');

            const itemSkus = allItems
              .map((it: any) => it.products?.sku || (it.product_id ? prodCacheMap.get(it.product_id)?.sku : null))
              .filter(Boolean);
            const allSkus = Array.from(new Set(
              itemSkus.length > 0
                ? itemSkus
                : [l.products?.sku || fallbackLotProd?.sku].filter(Boolean)
            )) as string[];
            const sku = allSkus.length > 0 ? allSkus.join(', ') : (tags.length > 0 ? tags[0] : '---');

            const itemAliases = allItems
              .map((it: any) => it.products?.aliases || (it.product_id ? prodCacheMap.get(it.product_id)?.aliases : null))
              .filter(Boolean);
            const allAliases = Array.from(new Set(
              itemAliases.length > 0
                ? itemAliases
                : [l.products?.aliases || fallbackLotProd?.aliases].filter(Boolean)
            )) as string[];
            const aliases = allAliases.length > 0 ? allAliases.join(', ') : null;

            const itemUnit = allItems.map((it: any) => it.unit).find(Boolean);
            const unit =
              itemUnit ||
              l.metadata?.unit ||
              l.products?.unit ||
              'Thùng';

            // Trích xuất ngày sản xuất (bóc múi)
            const peelingDate = l.peeling_date
              ? String(l.peeling_date).split('T')[0]
              : (Array.isArray(l.metadata?.peeling_dates) && l.metadata.peeling_dates[0]
                ? String(l.metadata.peeling_dates[0]).split('T')[0]
                : (l.metadata?.production_date ? String(l.metadata.production_date).split('T')[0] : null));

            // Trích xuất ngày nhập nguyên liệu
            const rawMaterialDate = l.raw_material_date
              ? String(l.raw_material_date).split('T')[0]
              : (l.metadata?.raw_material_date ? String(l.metadata.raw_material_date).split('T')[0] : null);

            // Trích xuất vùng miền / vùng nguyên liệu (chuẩn hóa tên tỉnh như web quản lý LOT)
            const rawMz = l.metadata?.material_zones || l.metadata?.material_zone || l.metadata?.region || l.metadata?.province;
            const formattedMz = formatMaterialZoneList(rawMz);
            const cleanMaterialZone = formattedMz && formattedMz !== '---' ? formattedMz : null;

            // Trích xuất nơi sản xuất / nhà máy
            const rawPlaces = l.metadata?.production_places;
            const prodPlace = (Array.isArray(rawPlaces) && rawPlaces.length > 0)
              ? rawPlaces.join(', ')
              : (l.metadata?.production_place || null);

            // Trích xuất danh sách từng dòng sản phẩm chi tiết kèm số lượng (dành cho pallet hỗn hợp / nhiều dòng)
            const itemsList = allItems.map((it: any) => {
              const prod = it.products || (it.product_id ? prodCacheMap.get(it.product_id) : null);
              return {
                product_id: it.product_id,
                sku: prod?.sku || '',
                product_name: prod?.name || 'Hàng đông lạnh',
                quantity: it.quantity ?? 0,
                unit: it.unit || unit,
              };
            });

            if (itemsList.length === 0 && (l.products?.name || fallbackLotProd?.name || l.product_id)) {
              itemsList.push({
                product_id: l.product_id,
                sku: l.products?.sku || fallbackLotProd?.sku || '',
                product_name: l.products?.name || fallbackLotProd?.name || 'Hàng đông lạnh',
                quantity: l.quantity ?? 0,
                unit: unit,
              });
            }

            const itemsTotalQty = allItems.length > 0
              ? allItems.reduce((sum: number, it: any) => sum + (Number(it.quantity) || 0), 0)
              : null;

            lotMap.set(l.id, {
              code: l.code,
              stt: l.daily_seq ? decodeSTT(l.daily_seq) : null,
              product_name: prodName,
              sku,
              aliases,
              unit,
              tags,
              items: itemsList,
              packaging_date: l.packaging_date ? String(l.packaging_date).split('T')[0] : null,
              peeling_date: peelingDate,
              raw_material_date: rawMaterialDate,
              inbound_date: l.inbound_date ? String(l.inbound_date).split('T')[0] : null,
              material_zone: cleanMaterialZone,
              production_code: l.production_code || l.metadata?.production_code || null,
              batch_code: l.batch_code || l.metadata?.batch_code || null,
              stamp_codes: Array.from(stampCodesMap.get(l.id) || []),
              production_place: prodPlace,
              extra_info: l.metadata?.extra_info || l.notes || null,
              quantity: itemsTotalQty !== null ? itemsTotalQty : (l.quantity ?? null)
            });
          });
        }
      });
    }

    // 4. Fetch pending assignments
    const { data: pendingData } = await client
      .from('pending_assignments')
      .select('position_id, lot_stt, production_date')
      .eq('system_code', 'KHO_DONG_LANH')
      .eq('status', 'pending');

    const pendingMap = new Map<string, any>();
    pendingData?.forEach((p: any) => {
      if (p.position_id) {
        pendingMap.set(p.position_id, {
          stt: decodeSTT(p.lot_stt),
          packaging_date: p.production_date
        });
      }
    });

    // 5. Combine into formatted positions
    const formattedPositions = rawPositions.map((p: any) => {
      const lotInfo = p.lot_id ? lotMap.get(p.lot_id) : null;
      const pendInfo = pendingMap.get(p.id);

      const stt = lotInfo?.stt || pendInfo?.stt || null;
      const lotCode = lotInfo?.code || (pendInfo ? 'Chờ duyệt LOT' : null);
      const productName = lotInfo?.product_name || (pendInfo ? 'Đang chờ gán LOT' : null);
      const sku = lotInfo?.sku || null;
      const aliases = lotInfo?.aliases || null;
      const unit = lotInfo?.unit || 'Thùng';
      const tags = lotInfo?.tags || [];
      const pkgDate = lotInfo?.packaging_date || pendInfo?.packaging_date || null;

      return {
        id: p.id,
        code: p.code,
        lot_id: p.lot_id || (pendInfo ? 'pending' : null),
        zone_ids: zpMap.get(p.id) || [],
        stt,
        lot_code: lotCode,
        product_name: productName,
        sku,
        aliases,
        unit,
        tags,
        packaging_date: pkgDate,
        peeling_date: lotInfo?.peeling_date || null,
        raw_material_date: lotInfo?.raw_material_date || null,
        inbound_date: lotInfo?.inbound_date || null,
        material_zone: lotInfo?.material_zone || null,
        production_code: lotInfo?.production_code || null,
        batch_code: lotInfo?.batch_code || null,
        stamp_codes: lotInfo?.stamp_codes || [],
        production_place: lotInfo?.production_place || null,
        extra_info: lotInfo?.extra_info || null,
        quantity: lotInfo?.quantity || null,
        items: lotInfo?.items || [],
      };
    });

    const now = new Date().toISOString();
    const warehousesCount = rawZones.filter((z: any) => !z.parent_id).length;

    // Tinh gọn dữ liệu (Compact Storage) để giảm 75% dung lượng, tránh SQLITE_FULL và CursorWindow trên Android
    try {
      // 1. Dọn dẹp triệt để các key cũ trước khi ghi để giải phóng quota SQLite
      await AsyncStorage.multiRemove([
        'warehouse_map_offline_cache',
        'warehouse_map_offline_pos_1',
        'warehouse_map_offline_pos_2'
      ]);

      // 2. Compact Zones: lưu [id, name, parent_id, is_hall ? 1 : 0, display_order ?? 0]
      const compactZones = rawZones.map((z: any) => [z.id, z.name, z.parent_id, z.is_hall ? 1 : 0, z.display_order ?? 0]);

      // 3. Compact Positions: tách riêng vị trí có hàng và vị trí trống (giảm từ 2.4MB xuống ~700KB)
      const occupiedList: any[] = [];
      const emptyList: any[] = [];

      formattedPositions.forEach((p: any) => {
        if (p.lot_id) {
          occupiedList.push(p);
        } else {
          emptyList.push([p.id, p.code, p.zone_ids]);
        }
      });

      await AsyncStorage.multiSet([
        ['warehouse_map_offline_zones', JSON.stringify(compactZones)],
        ['warehouse_map_offline_empty_pos', JSON.stringify(emptyList)],
        ['warehouse_map_offline_occupied_pos', JSON.stringify(occupiedList)],
        ['warehouse_map_cached_at', now],
        ['warehouse_map_cached_count', String(formattedPositions.length)],
        ['warehouse_map_cached_warehouses', String(warehousesCount)]
      ]);

      memoryWarehouseMapCache = {
        zones: rawZones,
        positions: formattedPositions,
        cachedAt: now,
        totalPositions: formattedPositions.length,
        totalWarehouses: warehousesCount
      };
    } catch (saveErr) {
      console.warn('Lỗi lưu AsyncStorage sơ đồ kho:', saveErr);
    }

    return {
      success: true,
      totalPositions: formattedPositions.length,
      totalWarehouses: warehousesCount,
      lastSyncedAt: now,
      zones: rawZones,
      positions: formattedPositions,
      message: `Đã lưu thành công ${formattedPositions.length} vị trí (${warehousesCount} kho) vào máy để xem ngoại tuyến!`
    };
  } catch (err: any) {
    return {
      success: false,
      totalPositions: 0,
      totalWarehouses: 0,
      message: err.message || 'Lỗi khi tải dữ liệu sơ đồ kho ngoại tuyến'
    };
  }
}

/**
 * Lấy dữ liệu Sơ Đồ Kho Offline đã lưu trong máy (Hỗ trợ giải nén Compact Storage & tương thích ngược)
 */
export async function getWarehouseMapOfflineData(): Promise<WarehouseMapOfflineData | null> {
  if (memoryWarehouseMapCache && memoryWarehouseMapCache.positions && memoryWarehouseMapCache.positions.length > 0) {
    return memoryWarehouseMapCache;
  }
  try {
    const [zonesRaw, emptyRaw, occupiedRaw, timeRaw, , whsRaw] = await Promise.all([
      AsyncStorage.getItem('warehouse_map_offline_zones'),
      AsyncStorage.getItem('warehouse_map_offline_empty_pos'),
      AsyncStorage.getItem('warehouse_map_offline_occupied_pos'),
      AsyncStorage.getItem('warehouse_map_cached_at'),
      AsyncStorage.getItem('warehouse_map_cached_count'),
      AsyncStorage.getItem('warehouse_map_cached_warehouses')
    ]);

    if (zonesRaw && (emptyRaw || occupiedRaw)) {
      const parsedZones = JSON.parse(zonesRaw);
      const zones = parsedZones.map((item: any) => {
        if (Array.isArray(item)) {
          return {
            id: item[0],
            name: item[1],
            parent_id: item[2],
            system_type: 'KHO_DONG_LANH',
            is_hall: Boolean(item[3] || /s[ảàa]nh|lobby/i.test(item[1] || '')),
            display_order: item[4] ?? 0
          };
        }
        return item;
      });

      const parsedEmpty = emptyRaw ? JSON.parse(emptyRaw) : [];
      const restoredEmpty = parsedEmpty.map((item: any) => {
        if (Array.isArray(item)) {
          return {
            id: item[0],
            code: item[1],
            lot_id: null,
            zone_ids: Array.isArray(item[2]) ? item[2] : (item[2] ? [item[2]] : []),
            stt: null,
            lot_code: null,
            product_name: null,
            sku: null,
            aliases: null,
            unit: 'Thùng',
            tags: [],
            packaging_date: null,
            peeling_date: null,
            raw_material_date: null,
            inbound_date: null,
            material_zone: null,
            production_code: null,
            batch_code: null,
            production_place: null,
            extra_info: null,
            quantity: null
          };
        }
        return item;
      });

      const restoredOccupied = occupiedRaw ? JSON.parse(occupiedRaw) : [];
      const positions = [...restoredEmpty, ...restoredOccupied];

      const result: WarehouseMapOfflineData = {
        zones,
        positions,
        cachedAt: timeRaw || new Date().toISOString(),
        totalPositions: positions.length,
        totalWarehouses: Number(whsRaw) || zones.filter((z: any) => !z.parent_id).length
      };
      memoryWarehouseMapCache = result;
      return result;
    }

    // Fallback nếu máy cũ còn định dạng pos_1 / pos_2
    const [pos1Raw, pos2Raw] = await Promise.all([
      AsyncStorage.getItem('warehouse_map_offline_pos_1'),
      AsyncStorage.getItem('warehouse_map_offline_pos_2')
    ]);
    if (zonesRaw && (pos1Raw || pos2Raw)) {
      const zones = JSON.parse(zonesRaw);
      const p1 = pos1Raw ? JSON.parse(pos1Raw) : [];
      const p2 = pos2Raw ? JSON.parse(pos2Raw) : [];
      const positions = [...p1, ...p2];
      const fallbackResult: WarehouseMapOfflineData = {
        zones,
        positions,
        cachedAt: timeRaw || new Date().toISOString(),
        totalPositions: positions.length,
        totalWarehouses: Number(whsRaw) || zones.filter((z: any) => !z.parent_id).length
      };
      memoryWarehouseMapCache = fallbackResult;
      return fallbackResult;
    }

    // Fallback nếu máy cũ còn key đơn lẻ
    const raw = await AsyncStorage.getItem('warehouse_map_offline_cache');
    if (!raw) return null;
    const oldParsed = JSON.parse(raw);
    memoryWarehouseMapCache = oldParsed;
    return oldParsed;
  } catch {
    return null;
  }
}

/**
 * Lấy thông tin lần đồng bộ Sơ Đồ Kho Offline cuối
 */
export async function getLastWarehouseMapOfflineSyncInfo(): Promise<{
  lastSyncedAt: string | null;
  count: number;
  warehousesCount: number;
}> {
  try {
    const time = await AsyncStorage.getItem('warehouse_map_cached_at');
    const countStr = await AsyncStorage.getItem('warehouse_map_cached_count');
    const whCountStr = await AsyncStorage.getItem('warehouse_map_cached_warehouses');
    return {
      lastSyncedAt: time,
      count: parseInt(countStr || '0', 10) || 0,
      warehousesCount: parseInt(whCountStr || '0', 10) || 0
    };
  } catch {
    return { lastSyncedAt: null, count: 0, warehousesCount: 0 };
  }
}

const OFFLINE_HALL_UPDATES_KEY = 'offline_hall_lot_updates_v1';

/**
 * Gửi danh sách các STT LOT đang có tại Sảnh lên hệ thống Web
 * - Nếu có mạng: Gửi trực tiếp lên Supabase
 * - Nếu mất mạng / lỗi mạng: Tự động lưu vào hàng đợi offline trên máy, gửi sau khi có mạng
 */
export async function submitHallLotUpdate(params: {
  system_code: string;
  hall_id?: string | null;
  hall_name: string;
  lot_seqs: (string | number | any)[];
  notes?: string;
}): Promise<{ success: boolean; message: string; isOffline?: boolean }> {
  let companyId: string | null = null;
  let userId: string | null = null;
  let userName: string | null = null;
  try {
    const rawUser = await AsyncStorage.getItem('auth_user_profile');
    if (rawUser) {
      const u = JSON.parse(rawUser);
      companyId = u.company_id || null;
      userId = u.id || null;
      userName = u.full_name || u.email || null;
    }
  } catch {}

  const payload = {
    system_code: params.system_code,
    company_id: companyId,
    hall_id: params.hall_id || null,
    hall_name: params.hall_name,
    lot_seqs: params.lot_seqs,
    total_lots: params.lot_seqs.length,
    created_by: userId,
    created_by_name: userName,
    notes: params.notes || null,
    status: 'PENDING',
  };

  try {
    const client = await getSupabaseClient();
    const query = client.from('hall_lot_updates').insert(payload);
    const { error } = await withTimeout(query, 6000, 'Mạng yếu hoặc không có kết nối máy chủ');
    if (error) throw error;

    return { success: true, message: 'Đã gửi danh sách LOT sảnh lên Web thành công!' };
  } catch (err: any) {
    // Lưu vào hàng đợi offline để không làm mất dữ liệu của thủ kho
    try {
      const existingRaw = await AsyncStorage.getItem(OFFLINE_HALL_UPDATES_KEY);
      const queue = existingRaw ? JSON.parse(existingRaw) : [];
      queue.push({
        ...payload,
        queued_at: new Date().toISOString(),
      });
      await AsyncStorage.setItem(OFFLINE_HALL_UPDATES_KEY, JSON.stringify(queue));

      return {
        success: true,
        isOffline: true,
        message: 'Đã lưu vào máy! Sẽ tự động gửi lên Web ngay khi có mạng.',
      };
    } catch {
      return { success: false, message: 'Lỗi gửi dữ liệu: ' + (err.message || 'Không có mạng') };
    }
  }
}

/**
 * Đồng bộ các bản ghi LOT sảnh đã lưu ngoại tuyến lên Web
 */
export async function syncOfflineHallLotUpdates(): Promise<{ synced: number; remaining: number }> {
  try {
    const existingRaw = await AsyncStorage.getItem(OFFLINE_HALL_UPDATES_KEY);
    if (!existingRaw) return { synced: 0, remaining: 0 };

    const queue: any[] = JSON.parse(existingRaw);
    if (!queue.length) return { synced: 0, remaining: 0 };

    const client = await getSupabaseClient();
    const remainingQueue: any[] = [];
    let syncedCount = 0;

    for (const item of queue) {
      try {
        const { queued_at, ...payload } = item;
        const { error } = await withTimeout(
          client.from('hall_lot_updates').insert(payload),
          6000
        );
        if (error) {
          remainingQueue.push(item);
        } else {
          syncedCount++;
        }
      } catch {
        remainingQueue.push(item);
      }
    }

    if (remainingQueue.length > 0) {
      await AsyncStorage.setItem(OFFLINE_HALL_UPDATES_KEY, JSON.stringify(remainingQueue));
    } else {
      await AsyncStorage.removeItem(OFFLINE_HALL_UPDATES_KEY);
    }

    return { synced: syncedCount, remaining: remainingQueue.length };
  } catch {
    return { synced: 0, remaining: 0 };
  }
}

export interface LookedUpLot {
  id: string;
  code: string;
  stt: string | null;
  quantity: number;
  unit: string;
  product_name: string;
  sku: string | null;
  items?: {
    product_id: string | null;
    product_name: string;
    sku: string | null;
    quantity: number;
    unit: string;
  }[];
  current_position_id?: string | null;
  current_position_code?: string | null;
}

/**
 * Tra cứu thông tin Lot theo STT (VD: G949) hoặc mã Lot (DL-LOT-...)
 * Cô lập theo system_code và company_id đang hoạt động.
 */
export async function lookupLotBySttOrCode(query: string): Promise<LookedUpLot | null> {
  try {
    const clean = (query || '').trim().toUpperCase();
    if (!clean) return null;

    const client = await getSupabaseClient();
    const storedSys = await AsyncStorage.getItem('config_system_code');
    const systemCode = storedSys || 'KHO_DONG_LANH';

    let companyId: string | null = null;
    try {
      const rawUser = await AsyncStorage.getItem('auth_user_profile');
      if (rawUser) {
        companyId = JSON.parse(rawUser)?.company_id || null;
      }
    } catch {}

    const encodedSeq = encodeSTT(clean);
    let lotRow: any = null;

    const selectFields = `
      id,
      code,
      daily_seq,
      quantity,
      status,
      system_code,
      lot_items (
        id,
        product_id,
        quantity,
        unit,
        products (id, name, sku)
      ),
      positions!positions_lot_id_fkey (id, code)
    `;

    if (encodedSeq !== null) {
      let q = client
        .from('lots')
        .select(selectFields)
        .eq('daily_seq', encodedSeq)
        .eq('system_code', systemCode);
      if (companyId) q = q.eq('company_id', companyId);
      const { data } = await withTimeout(q.limit(1).maybeSingle(), 5000, 'Timeout tìm Lot theo STT');
      if (data) lotRow = data;
    }

    if (!lotRow) {
      let q = client
        .from('lots')
        .select(selectFields)
        .eq('system_code', systemCode)
        .or(`code.ilike.%${clean}%,production_code.ilike.%${clean}%`);
      if (companyId) q = q.eq('company_id', companyId);
      const { data } = await withTimeout(q.limit(1).maybeSingle(), 5000, 'Timeout tìm Lot theo mã');
      if (data) lotRow = data;
    }

    if (!lotRow) return null;

    const items = Array.isArray(lotRow.lot_items)
      ? lotRow.lot_items.map((it: any) => ({
          product_id: it.product_id || it.products?.id || null,
          product_name: it.products?.name || 'Sản phẩm',
          sku: it.products?.sku || null,
          quantity: Number(it.quantity) || 0,
          unit: it.unit || 'Thùng',
        }))
      : [];

    const totalQty =
      items.length > 0
        ? items.reduce((sum: number, it: any) => sum + (it.quantity || 0), 0)
        : Number(lotRow.quantity) || 0;

    const posList = Array.isArray(lotRow.positions)
      ? lotRow.positions
      : lotRow.positions
        ? [lotRow.positions]
        : [];

    return {
      id: lotRow.id,
      code: lotRow.code,
      stt: lotRow.daily_seq ? decodeSTT(lotRow.daily_seq) : null,
      quantity: totalQty,
      unit: items[0]?.unit || 'Thùng',
      product_name:
        items.length > 0
          ? items.map((it: any) => it.product_name).join(', ')
          : `Lot ${lotRow.code}`,
      sku: items[0]?.sku || null,
      items,
      current_position_id: posList[0]?.id || null,
      current_position_code: posList[0]?.code || null,
    };
  } catch (err) {
    console.warn('lookupLotBySttOrCode error:', err);
    return null;
  }
}

export interface PalletScanHistoryItem {
  pallet_stt: string;
  box_count: number;
  total_weight: number;
  product_name: string;
  pallet_tag: string | null;
  lot_id: string | null;
  lot_code: string | null;
  created_by: string | null;
  created_by_name: string;
  device_platform: string | null;
  created_at: string;
}

/**
 * Lấy lịch sử các Pallet đã gửi lên Server (gom theo STT, kèm người tạo & trạng thái duyệt LOT)
 * @param systemCode Mã phân hệ kho (mặc định KHO_DONG_LANH)
 * @param days Số ngày gần nhất theo múi giờ VN (1 = Hôm nay, 3 = 3 ngày, 7 = 7 ngày, 0 = Tất cả)
 * @param limit Giới hạn số lượng Pallet trả về
 */
export async function fetchPalletScanHistory(
  systemCode: string = 'KHO_DONG_LANH',
  days: number = 1,
  limit: number = 100
): Promise<PalletScanHistoryItem[]> {
  const client = await getSupabaseClient();
  const { data, error } = await withTimeout(
    client.rpc('get_pallet_scan_history', {
      p_system_code: systemCode,
      p_days: days,
      p_limit: limit,
    }),
    10000,
    'Quá hạn tải lịch sử Pallet'
  );
  if (error) {
    throw new Error(error.message || 'Không thể tải lịch sử Pallet');
  }
  return (Array.isArray(data) ? data : []).map((row: any) => ({
    pallet_stt: String(row.pallet_stt || ''),
    box_count: Number(row.box_count) || 0,
    total_weight: Number(row.total_weight) || 0,
    product_name: String(row.product_name || ''),
    pallet_tag: row.pallet_tag ? String(row.pallet_tag) : null,
    lot_id: row.lot_id ? String(row.lot_id) : null,
    lot_code: row.lot_code ? String(row.lot_code) : null,
    created_by: row.created_by ? String(row.created_by) : null,
    created_by_name: String(row.created_by_name || 'Không rõ'),
    device_platform: row.device_platform ? String(row.device_platform) : null,
    created_at: String(row.created_at || new Date().toISOString()),
  }));
}

export interface StampProductAliasEntry {
  code: string;
  rule_name: string;
  product_sku: string;
  aliases: string;
  internal_code: string;
  internal_name: string;
  product_name: string;
}

/**
 * Lấy danh mục quy tắc mã Dòng 1 (special_12) đã bắc cầu sang bảng products để có tên viết tắt (aliases)
 */
export async function fetchStampProductAliases(
  systemCode: string = 'KHO_DONG_LANH'
): Promise<StampProductAliasEntry[]> {
  const client = await getSupabaseClient();
  const { data, error } = await withTimeout(
    client.rpc('get_stamp_product_aliases', { p_system_code: systemCode }),
    8000,
    'Quá hạn tải danh mục tên viết tắt sản phẩm'
  );
  if (error) {
    throw new Error(error.message || 'Không thể tải danh mục tên viết tắt sản phẩm');
  }
  return (Array.isArray(data) ? data : []).map((row: any) => ({
    code: String(row.code || '').trim(),
    rule_name: String(row.rule_name || '').trim(),
    product_sku: String(row.product_sku || '').trim(),
    aliases: String(row.aliases || '').trim(),
    internal_code: String(row.internal_code || '').trim(),
    internal_name: String(row.internal_name || '').trim(),
    product_name: String(row.product_name || '').trim(),
  }));
}

export type { ZoneItem, PositionItem } from '../screens/WarehouseMapScreen';

