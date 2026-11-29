export interface StampSuggestSegment {
  text: string;
  highlight: boolean;
}

export interface StampSmartSuggestion {
  value: string;
  segments: StampSuggestSegment[];
  summary: string;
  score: number;
  source: 'history' | 'rule';
  reason?: string;
}

/**
 * Chẩn đoán chi tiết từng nhóm mã trong Dòng 2 (16 số):
 * Phát hiện ngay các lỗi vô lý như Tháng 16 (02/16), Ngày 44 (44/10/2026), mã Nhà máy / Tỉnh không có trong bảng quy tắc.
 */
export function diagnoseLine2Errors(
  rawInput: string,
  dictMap: Record<string, Record<string, string>>
): string[] {
  const digits = (rawInput || '').replace(/[^0-9]/g, '');
  if (!digits) return [];
  const errors: string[] = [];

  if (digits.length !== 16) {
    errors.push(
      digits.length < 16
        ? `Đang thiếu ${16 - digits.length} số (${digits.length}/16 số)`
        : `Đang dư ${digits.length - 16} số (${digits.length}/16 số)`
    );
    return errors;
  }

  const factoryCode = digits.slice(0, 1);
  const packDayStr = digits.slice(1, 3);
  const packMonthStr = digits.slice(3, 5);
  const rawDayStr = digits.slice(5, 7);
  const rawMonthStr = digits.slice(7, 9);
  const rawYearStr = digits.slice(9, 11);
  const supplierCode = digits.slice(11, 14);
  const provinceCode = digits.slice(14, 16);

  const packDay = parseInt(packDayStr, 10);
  const packMonth = parseInt(packMonthStr, 10);
  const rawDay = parseInt(rawDayStr, 10);
  const rawMonth = parseInt(rawMonthStr, 10);
  const rawYear = parseInt(rawYearStr, 10);

  if (dictMap?.factory && !dictMap.factory[factoryCode]) {
    errors.push(`Mã nhà máy "${factoryCode}" (số đầu) không có trong quy tắc`);
  }
  if (packMonth < 1 || packMonth > 12) {
    errors.push(`Tháng ĐG "${packMonthStr}" không tồn tại (ĐG ${packDayStr}/${packMonthStr} — chỉ có tháng 01..12)`);
  } else if (!isValidDayMonth(packDay, packMonth)) {
    errors.push(`Ngày ĐG "${packDayStr}/${packMonthStr}" không hợp lệ (vượt quá số ngày trong tháng)`);
  }

  if (rawMonth < 1 || rawMonth > 12) {
    errors.push(`Tháng nhập NL "${rawMonthStr}" không tồn tại (NL ${rawDayStr}/${rawMonthStr}/20${rawYearStr})`);
  } else if (!isValidDayMonth(rawDay, rawMonth)) {
    errors.push(`Ngày nhập NL "${rawDayStr}/${rawMonthStr}/20${rawYearStr}" không tồn tại (không có ngày ${rawDayStr})`);
  }

  if (rawYear < 22 || rawYear > 30) {
    errors.push(`Năm nhập NL "20${rawYearStr}" bất thường`);
  }

  if (dictMap?.province && Object.keys(dictMap.province).length > 0 && !dictMap.province[provinceCode]) {
    errors.push(`Mã tỉnh "${provinceCode}" (2 số cuối) không có trong bảng quy tắc`);
  }

  if (
    dictMap?.supplier &&
    Object.keys(dictMap.supplier).length > 0 &&
    supplierCode !== '000' &&
    !dictMap.supplier[supplierCode]
  ) {
    errors.push(`Mã NCC "${supplierCode}" chưa có trong bảng quy tắc`);
  }

  return errors;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[n];
}

export function buildHighlightSegments(input: string, candidate: string): StampSuggestSegment[] {
  const m = input.length;
  const n = candidate.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));

  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (input[i - 1] === candidate[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  const chars: StampSuggestSegment[] = [];
  let i = m;
  let j = n;
  while (j > 0) {
    if (i > 0 && input[i - 1] === candidate[j - 1] && dp[i][j] === dp[i - 1][j - 1]) {
      chars.push({ text: candidate[j - 1], highlight: false });
      i--;
      j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      chars.push({ text: candidate[j - 1], highlight: true });
      i--;
      j--;
    } else if (dp[i][j] === dp[i][j - 1] + 1) {
      chars.push({ text: candidate[j - 1], highlight: true });
      j--;
    } else {
      i--;
    }
  }
  chars.reverse();

  const merged: StampSuggestSegment[] = [];
  for (const seg of chars) {
    const last = merged[merged.length - 1];
    if (last && last.highlight === seg.highlight) {
      last.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

function isValidDayMonth(d: number, m: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  if (m === 2 && d > 29) return false;
  if ([4, 6, 9, 11].includes(m) && d > 30) return false;
  return true;
}

function scoreLine2Candidate(
  code16: string,
  dictMap: Record<string, Record<string, string>>,
  historySuffixes: Set<string>,
  knownSuppliers: Set<string>,
  knownProvinces: Set<string>
): { score: number; summary: string; isValidStructure: boolean } {
  if (!/^\d{16}$/.test(code16)) {
    return { score: -999, summary: '', isValidStructure: false };
  }

  const factoryCode = code16.slice(0, 1);
  const packDay = parseInt(code16.slice(1, 3), 10);
  const packMonth = parseInt(code16.slice(3, 5), 10);
  const rawDay = parseInt(code16.slice(5, 7), 10);
  const rawMonth = parseInt(code16.slice(7, 9), 10);
  const rawYear = parseInt(code16.slice(9, 11), 10);
  const supplierCode = code16.slice(11, 14);
  const provinceCode = code16.slice(14, 16);

  const factoryName = dictMap?.factory?.[factoryCode];
  const provinceName = dictMap?.province?.[provinceCode];
  const supplierName = dictMap?.supplier?.[supplierCode];

  const packValid = isValidDayMonth(packDay, packMonth);
  const rawValid = isValidDayMonth(rawDay, rawMonth) && rawYear >= 22 && rawYear <= 30;

  if (!packValid || !rawValid || !factoryName) {
    return { score: -100, summary: '', isValidStructure: false };
  }

  // CHẶN CỨNG: Chỉ gợi ý mã NCC & mã Tỉnh có thật trong Từ điển hoặc Lịch sử đã quét (tránh bịa 00166, 00266, 00366)
  if (!knownSuppliers.has(supplierCode)) {
    return { score: -100, summary: '', isValidStructure: false };
  }
  if (knownProvinces.size > 0 && !knownProvinces.has(provinceCode)) {
    return { score: -100, summary: '', isValidStructure: false };
  }

  let score = 65;
  if (provinceName) score += 35;
  if (supplierName) score += 28;
  if (supplierCode === '000') score += 20;

  if ((factoryCode === '2' && provinceCode === '66') || (factoryCode === '1' && provinceCode === '71')) {
    score += 12;
  }

  if (historySuffixes.has(code16.slice(11, 16))) {
    score += 30;
  }

  const yearFull = 2000 + rawYear;
  const rawDate = new Date(yearFull, rawMonth - 1, rawDay);
  const packDate = new Date(yearFull, packMonth - 1, packDay);
  const diffDays = (packDate.getTime() - rawDate.getTime()) / (1000 * 60 * 60 * 24);
  if (diffDays >= 0 && diffDays <= 45) score += 20;
  else if (diffDays >= -5 && diffDays <= 120) score += 8;

  const ddPack = code16.slice(1, 3);
  const mmPack = code16.slice(3, 5);
  const ddRaw = code16.slice(5, 7);
  const mmRaw = code16.slice(7, 9);
  const summary = `ĐG ${ddPack}/${mmPack} · NL ${ddRaw}/${mmRaw}/${rawYear}${provinceName ? ` · ${provinceName}` : ''}`;

  return { score, summary, isValidStructure: true };
}

export function suggestLine2Fixes(
  rawInput: string,
  dictMap: Record<string, Record<string, string>>,
  historyLine2List: string[] = []
): StampSmartSuggestion[] {
  const digits = (rawInput || '').replace(/[^0-9]/g, '');
  if (digits.length < 13 || digits.length > 18) return [];

  const cleanHistory = Array.from(
    new Set(historyLine2List.map(h => (h || '').replace(/[^0-9]/g, '')).filter(h => h.length === 16))
  );
  const historySuffixes = new Set<string>(cleanHistory.map(h => h.slice(11, 16)));

  const knownSuppliers = new Set<string>(['000']);
  if (dictMap?.supplier) {
    Object.keys(dictMap.supplier).forEach(k => {
      const cleanK = k.replace(/[^0-9]/g, '');
      if (cleanK.length === 3) knownSuppliers.add(cleanK);
    });
  }
  cleanHistory.forEach(h => knownSuppliers.add(h.slice(11, 14)));

  const knownProvinces = new Set<string>();
  if (dictMap?.province) {
    Object.keys(dictMap.province).forEach(k => {
      const cleanK = k.replace(/[^0-9]/g, '');
      if (cleanK.length === 2) knownProvinces.add(cleanK);
    });
  }
  cleanHistory.forEach(h => knownProvinces.add(h.slice(14, 16)));

  if (digits.length === 16) {
    const check = scoreLine2Candidate(digits, dictMap, historySuffixes, knownSuppliers, knownProvinces);
    if (check.isValidStructure && check.score >= 100) return [];
  }

  const recentTop5 = cleanHistory.slice(0, 5);
  const recentPackMonths = new Set(recentTop5.map(h => h.slice(3, 5)));
  const recentRawDates = new Set(recentTop5.map(h => h.slice(5, 11)));

  const candidateMap = new Map<string, StampSmartSuggestion>();

  const upsertCandidate = (val: string, bonusScore: number, source: 'history' | 'rule') => {
    if (val === digits) return;
    const evalRes = scoreLine2Candidate(val, dictMap, historySuffixes, knownSuppliers, knownProvinces);
    if (!evalRes.isValidStructure) return;
    let contextBonus = 0;
    if (recentPackMonths.has(val.slice(3, 5))) contextBonus += 14;
    if (recentRawDates.has(val.slice(5, 11))) contextBonus += 18;
    const totalScore = evalRes.score + bonusScore + contextBonus;
    const existing = candidateMap.get(val);
    if (!existing || totalScore > existing.score) {
      candidateMap.set(val, {
        value: val,
        segments: buildHighlightSegments(digits, val),
        summary: evalRes.summary,
        score: totalScore,
        source,
      });
    }
  };

  for (let idx = 0; idx < cleanHistory.length; idx++) {
    const hist = cleanHistory[idx];
    const dist = levenshtein(digits, hist);
    const recencyBonus = Math.max(0, 45 - idx * 2);
    if (dist === 1) {
      upsertCandidate(hist, 110 + recencyBonus, 'history');
    } else if (dist === 2) {
      upsertCandidate(hist, 65 + recencyBonus, 'history');
    }
  }

  if (digits.length === 15) {
    for (let pos = 0; pos <= 15; pos++) {
      for (let d = 0; d <= 9; d++) {
        const cand = digits.slice(0, pos) + String(d) + digits.slice(pos);
        const zeroBonus = d === 0 ? 5 : 0;
        upsertCandidate(cand, zeroBonus, 'rule');
      }
    }
  }

  if (digits.length === 17) {
    for (let pos = 0; pos < 17; pos++) {
      const cand = digits.slice(0, pos) + digits.slice(pos + 1);
      upsertCandidate(cand, 0, 'rule');
    }
  }

  // 4. Suy luận tự động khi ĐỦ 16 SỐ nhưng BỊ SAI NGÀY/THÁNG HOẶC SAI NHÓM MÃ QUY TẮC
  if (digits.length === 16) {
    const fCode = digits.slice(0, 1);
    const pDay = parseInt(digits.slice(1, 3), 10);
    const pMonth = parseInt(digits.slice(3, 5), 10);
    const rDay = parseInt(digits.slice(5, 7), 10);
    const rMonth = parseInt(digits.slice(7, 9), 10);
    const rYear = parseInt(digits.slice(9, 11), 10);
    const supp = digits.slice(11, 14);
    const prov = digits.slice(14, 16);

    const suspectPositions = new Set<number>();
    if (!dictMap?.factory?.[fCode]) suspectPositions.add(0);
    if (pMonth < 1 || pMonth > 12) {
      suspectPositions.add(3);
      suspectPositions.add(4);
    }
    if (!isValidDayMonth(pDay, pMonth >= 1 && pMonth <= 12 ? pMonth : 1)) {
      suspectPositions.add(1);
      suspectPositions.add(2);
    }
    if (rMonth < 1 || rMonth > 12) {
      suspectPositions.add(7);
      suspectPositions.add(8);
    }
    if (!isValidDayMonth(rDay, rMonth >= 1 && rMonth <= 12 ? rMonth : 1)) {
      suspectPositions.add(5);
      suspectPositions.add(6);
    }
    if (rYear < 22 || rYear > 30) {
      suspectPositions.add(9);
      suspectPositions.add(10);
    }
    if (!knownSuppliers.has(supp)) {
      suspectPositions.add(11);
      suspectPositions.add(12);
      suspectPositions.add(13);
    }
    if (knownProvinces.size > 0 && !knownProvinces.has(prov)) {
      suspectPositions.add(14);
      suspectPositions.add(15);
    }

    const positionsToTry =
      suspectPositions.size > 0
        ? Array.from(suspectPositions)
        : Array.from({ length: 16 }, (_, idx) => idx);

    for (const pos of positionsToTry) {
      for (let d = 0; d <= 9; d++) {
        if (String(d) === digits[pos]) continue;
        const cand = digits.slice(0, pos) + String(d) + digits.slice(pos + 1);
        upsertCandidate(cand, suspectPositions.has(pos) ? 25 : 0, 'rule');
      }
    }

    if (pMonth < 1 || pMonth > 12) {
      const targetMonths = rMonth >= 1 && rMonth <= 12 ? [rMonth, Math.min(12, rMonth + 1)] : [10, 11, 12];
      for (const m of targetMonths) {
        const mStr = String(m).padStart(2, '0');
        const cand = digits.slice(0, 3) + mStr + digits.slice(5);
        upsertCandidate(cand, 20, 'rule');
      }
    }
    if (rMonth < 1 || rMonth > 12) {
      const targetMonths = pMonth >= 1 && pMonth <= 12 ? [pMonth, Math.max(1, pMonth - 1)] : [10, 11, 12];
      for (const m of targetMonths) {
        const mStr = String(m).padStart(2, '0');
        const cand = digits.slice(0, 7) + mStr + digits.slice(9);
        upsertCandidate(cand, 20, 'rule');
      }
    }
    if (knownProvinces.size > 0 && !knownProvinces.has(prov)) {
      knownProvinces.forEach(validProv => {
        const cand = digits.slice(0, 14) + validProv;
        upsertCandidate(cand, 15, 'rule');
      });
    }
  }

  return Array.from(candidateMap.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);
}

export function suggestLine1Fixes(
  rawInput: string,
  dictMap: Record<string, Record<string, string>>,
  historyLine1List: Array<{ line1: string; productTitle?: string }> = []
): StampSmartSuggestion[] {
  const digits = (rawInput || '').replace(/[^0-9]/g, '');
  if (digits.length < 9 || digits.length > 15) return [];

  const formatL1 = (d: string) => (d.length > 12 ? `${d.slice(0, 12)}-${d.slice(12)}` : d);
  const formattedInput = formatL1(digits);

  const pool = new Map<string, { formatted: string; title: string; source: 'history' | 'rule'; bonus: number }>();

  for (let idx = 0; idx < historyLine1List.length; idx++) {
    const h = historyLine1List[idx];
    const hd = (h.line1 || '').replace(/[^0-9]/g, '');
    if (hd.length >= 12 && !pool.has(hd)) {
      const recencyBonus = Math.max(0, 45 - idx * 2);
      pool.set(hd, {
        formatted: formatL1(hd),
        title: h.productTitle || 'Đã quét gần đây',
        source: 'history',
        bonus: 50 + recencyBonus,
      });
    }
  }

  if (dictMap?.special_12) {
    Object.entries(dictMap.special_12).forEach(([code, name]) => {
      const cd = code.replace(/[^0-9]/g, '');
      if (cd.length === 12) {
        const default13 = `${cd}0`;
        if (!pool.has(default13)) {
          pool.set(default13, {
            formatted: `${cd}-0`,
            title: name,
            source: 'rule',
            bonus: 20,
          });
        }
        if (!pool.has(cd)) {
          pool.set(cd, {
            formatted: cd,
            title: name,
            source: 'rule',
            bonus: 15,
          });
        }
      }
    });
  }

  if (pool.has(digits)) return [];

  const results: StampSmartSuggestion[] = [];
  pool.forEach((meta, candDigits) => {
    const dist = levenshtein(digits, candDigits);
    if (dist > 0 && dist <= 2) {
      results.push({
        value: meta.formatted,
        segments: buildHighlightSegments(formattedInput, meta.formatted),
        summary: meta.title,
        score: (dist === 1 ? 100 : 60) + meta.bonus,
        source: meta.source,
      });
    }
  });

  if (results.length < 3 && (digits.length === 12 || digits.length === 13)) {
    const d12 = digits.slice(0, 12);
    const tail = digits.length === 13 ? digits.slice(12) : '0';
    const groups: Array<{ start: number; len: number; cat: string }> = [
      { start: 0, len: 1, cat: 'fruit_type' },
      { start: 1, len: 2, cat: 'freeze_style' },
      { start: 3, len: 2, cat: 'variety' },
      { start: 5, len: 2, cat: 'product_grade' },
      { start: 7, len: 2, cat: 'package_spec' },
      { start: 9, len: 3, cat: 'freeze_method' },
    ];
    const invalidGroups = groups.filter(g => {
      const segVal = d12.slice(g.start, g.start + g.len);
      const catDict = dictMap?.[g.cat];
      return catDict && Object.keys(catDict).length > 0 && !catDict[segVal];
    });
    if (invalidGroups.length === 1) {
      const g = invalidGroups[0];
      const catDict = dictMap?.[g.cat] || {};
      Object.entries(catDict).forEach(([validCode, validName]) => {
        const cleanCode = validCode.replace(/[^0-9]/g, '');
        if (cleanCode.length === g.len) {
          const newD12 = d12.slice(0, g.start) + cleanCode + d12.slice(g.start + g.len);
          const formatted = `${newD12}-${tail}`;
          if (!results.some(r => r.value === formatted)) {
            results.push({
              value: formatted,
              segments: buildHighlightSegments(formattedInput, formatted),
              summary: `Theo quy tắc: ${validName}`,
              score: 75,
              source: 'rule',
            });
          }
        }
      });
    }
  }

  return results.sort((a, b) => b.score - a.score).slice(0, 3);
}

export interface StampAliasEntry {
  code: string;
  rule_name: string;
  product_sku: string;
  aliases: string;
  internal_code: string;
  internal_name: string;
  product_name: string;
}

export interface StampAliasMatchResult {
  line1: string;
  productTitle: string;
  aliases: string;
  sku: string;
  score: number;
}

export function normalizeVietnameseForSearch(str: string): string {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Tìm kiếm bắc cầu từ tên viết tắt / tên SP / SKU / tên nội bộ -> ra dãy mã Dòng 1 (special_12)
 */
export function searchStampCodesByAlias(
  rawQuery: string,
  aliasEntries: StampAliasEntry[],
  dictMap?: Record<string, Record<string, string>>,
  historyLine1s?: Array<{ line1: string; productTitle?: string }>
): StampAliasMatchResult[] {
  const normQuery = normalizeVietnameseForSearch(rawQuery);
  if (!normQuery) return [];
  const tokens = normQuery.split(' ').filter(Boolean);
  if (tokens.length === 0) return [];

  // Map 12 số -> đuôi đã từng quét trong lịch sử (mặc định -0)
  const historyTailMap = new Map<string, string>();
  if (Array.isArray(historyLine1s)) {
    for (const h of historyLine1s) {
      const clean = (h.line1 || '').replace(/[^0-9-]/g, '');
      const d12 = clean.replace(/[^0-9]/g, '').slice(0, 12);
      if (d12.length === 12 && !historyTailMap.has(d12)) {
        const tailMatch = clean.match(/-(\d+)$/);
        historyTailMap.set(d12, tailMatch ? `-${tailMatch[1]}` : '-0');
      }
    }
  }

  // Hợp nhất danh sách từ RPC aliasEntries + fallback từ dictMap['special_12']
  const mergedMap = new Map<string, StampAliasEntry>();
  for (const e of aliasEntries || []) {
    const d12 = (e.code || '').replace(/[^0-9]/g, '').slice(0, 12);
    if (d12.length === 12) {
      mergedMap.set(d12, { ...e, code: d12 });
    }
  }
  if (dictMap?.special_12) {
    for (const [spCode, spName] of Object.entries(dictMap.special_12)) {
      const d12 = spCode.replace(/[^0-9]/g, '').slice(0, 12);
      if (d12.length === 12 && !mergedMap.has(d12)) {
        mergedMap.set(d12, {
          code: d12,
          rule_name: spName || '',
          product_sku: '',
          aliases: '',
          internal_code: '',
          internal_name: '',
          product_name: spName || '',
        });
      }
    }
  }

  const results: StampAliasMatchResult[] = [];
  for (const entry of mergedMap.values()) {
    const normAliases = normalizeVietnameseForSearch(entry.aliases);
    const normInternal = normalizeVietnameseForSearch(`${entry.internal_code} ${entry.internal_name}`);
    const normSku = normalizeVietnameseForSearch(entry.product_sku);
    const normName = normalizeVietnameseForSearch(`${entry.rule_name} ${entry.product_name}`);
    const combined = `${normAliases} ${normInternal} ${normSku} ${normName} ${entry.code}`;

    // Đa từ khóa: mọi token đều phải khớp
    if (!tokens.every(t => combined.includes(t))) continue;

    let score = 10;
    const aliasParts = entry.aliases
      .split(/[,;|/]/)
      .map(s => normalizeVietnameseForSearch(s))
      .filter(Boolean);

    if (aliasParts.some(a => a === normQuery)) {
      score += 600;
    } else if (aliasParts.some(a => a.startsWith(normQuery))) {
      score += 450;
    } else if (normAliases && tokens.every(t => normAliases.includes(t))) {
      score += 320;
    } else if (aliasParts.some(a => a.includes(normQuery))) {
      score += 240;
    }

    if (normInternal && tokens.every(t => normInternal.includes(t))) {
      score += 160;
    }
    if (normSku && tokens.every(t => normSku.includes(t))) {
      score += 140;
    }
    if (normName && tokens.every(t => normName.includes(t))) {
      score += 90;
    }
    if (historyTailMap.has(entry.code)) {
      score += 25;
    }

    const tail = historyTailMap.get(entry.code) || '-0';
    results.push({
      line1: `${entry.code}${tail}`,
      productTitle: entry.rule_name || entry.product_name || '',
      aliases: entry.aliases || '',
      sku: entry.product_sku || '',
      score,
    });
  }

  return results.sort((a, b) => b.score - a.score || a.line1.localeCompare(b.line1)).slice(0, 15);
}
