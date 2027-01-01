/**
 * Chuẩn hóa văn bản nhận dạng giọng nói tiếng Việt cho nghiệp vụ Kiểm kê & Kho lạnh.
 * Đồng bộ 100% với Web Scanner & TinyASR Local Server.
 */

const VI_DIGITS: Record<string, number> = {
  không: 0,
  một: 1,
  mốt: 1,
  hai: 2,
  ba: 3,
  bốn: 4,
  tư: 4,
  năm: 5,
  lăm: 5,
  nhăm: 5,
  sáu: 6,
  bảy: 7,
  bẩy: 7,
  tám: 8,
  chín: 9,
};

function parseVietnameseNumberTokens(tokens: string[]): string | null {
  if (tokens.length === 0) return null;

  if (tokens.length === 2 && tokens[0] === 'không' && VI_DIGITS[tokens[1]] !== undefined) {
    return `0${VI_DIGITS[tokens[1]]}`;
  }

  if (tokens.every(t => VI_DIGITS[t] !== undefined)) {
    if (tokens.length === 1) return String(VI_DIGITS[tokens[0]]);
    if (tokens.length === 2 || tokens.length === 3) {
      return tokens.map(t => String(VI_DIGITS[t])).join('');
    }
    return null;
  }

  let total = 0;
  let i = 0;

  const tramIdx = tokens.indexOf('trăm');
  if (tramIdx !== -1) {
    const hWord = tramIdx > 0 ? tokens[tramIdx - 1] : '';
    const hVal = VI_DIGITS[hWord];
    if (hVal === undefined) return null;
    total += hVal * 100;
    i = tramIdx + 1;
    if (tokens[i] === 'lẻ' || tokens[i] === 'linh') {
      i++;
      const uVal = VI_DIGITS[tokens[i] || ''];
      if (uVal !== undefined) {
        total += uVal;
        i++;
      }
      return i === tokens.length ? String(total) : null;
    }
  }

  if (i < tokens.length) {
    if (tokens[i] === 'mười') {
      total += 10;
      i++;
      if (i < tokens.length) {
        const uVal = VI_DIGITS[tokens[i]];
        if (uVal === undefined) return null;
        total += uVal;
        i++;
      }
    } else if (i + 1 < tokens.length && tokens[i + 1] === 'mươi') {
      const tVal = VI_DIGITS[tokens[i]];
      if (tVal === undefined) return null;
      total += tVal * 10;
      i += 2;
      if (i < tokens.length) {
        const uVal = VI_DIGITS[tokens[i]];
        if (uVal === undefined) return null;
        total += uVal;
        i++;
      }
    } else if (tramIdx !== -1 && i < tokens.length) {
      return null;
    } else if (tokens.length === 1 && VI_DIGITS[tokens[0]] !== undefined) {
      total = VI_DIGITS[tokens[0]];
      i = 1;
    } else {
      return null;
    }
  }

  return i === tokens.length ? String(total) : null;
}

const NUMBER_WORDS_SET = new Set([
  ...Object.keys(VI_DIGITS),
  'mười',
  'mươi',
  'trăm',
  'lẻ',
  'linh',
]);

const UNIT_TRIGGER_WORDS = new Set([
  'thùng',
  'kiện',
  'lot',
  'lót',
  'pallet',
  'kg',
  'ký',
  'cân',
  'bịch',
  'túi',
  'khay',
  'hộp',
  'cái',
  'sọt',
  'trái',
  'ô',
  'tầng',
  'dãy',
  'vị',
]);

const PREV_NUM_TRIGGER_WORDS = new Set([
  'có',
  'thiếu',
  'dư',
  'còn',
  'tổng',
  'số',
  'tầng',
  'ô',
  'dãy',
  'stt',
  'mã',
  'ri',
  'lot',
  'lót',
  'sảnh',
  'thêm',
  'với',
  'đưa',
  'về',
  'qua',
  'ở',
]);

function convertSpokenNumbers(inputText: string): string {
  const numWordPat =
    '(?:không|một|mốt|hai|ba|bốn|tư|năm|lăm|nhăm|sáu|bảy|bẩy|tám|chín|mười|mươi|trăm|lẻ|linh)';

  let text = inputText.replace(
    new RegExp(
      `\\b(${numWordPat}(?:\\s+${numWordPat}){0,2})\\s+phẩy\\s+(${numWordPat}(?:\\s+${numWordPat}){0,1})\\b`,
      'gi'
    ),
    (full, left: string, right: string) => {
      const lv = parseVietnameseNumberTokens(left.toLowerCase().trim().split(/\s+/));
      const rv = parseVietnameseNumberTokens(right.toLowerCase().trim().split(/\s+/));
      return lv !== null && rv !== null ? `${lv},${rv}` : full;
    }
  );

  text = text.replace(
    new RegExp(`\\b(${numWordPat}),\\s+(${numWordPat}\\s+${numWordPat})\\b`, 'gi'),
    '$1 $2'
  );

  const digitPat = '(?:không|một|mốt|hai|ba|bốn|tư|năm|lăm|nhăm|sáu|bảy|bẩy|tám|chín)';
  text = text.replace(
    new RegExp(`\\b(${digitPat})\\s+(?:lẻ|linh)\\s+(${digitPat})\\b`, 'gi'),
    (full, hStr: string, uStr: string) => {
      const h = VI_DIGITS[hStr.toLowerCase()];
      const u = VI_DIGITS[uStr.toLowerCase()];
      return h !== undefined && h > 0 && u !== undefined ? String(h * 100 + u) : full;
    }
  );

  text = text.replace(
    new RegExp(`\\b(${digitPat})\\s+chục\\b`, 'gi'),
    (full, vStr: string) => {
      const v = VI_DIGITS[vStr.toLowerCase()];
      return v !== undefined && v > 0 ? String(v * 10) : full;
    }
  );

  text = text.replace(
    new RegExp(`\\b([gG])\\s+(${digitPat})\\s+(${digitPat})\\b`, 'gi'),
    (full, letter: string, d1Str: string, d2Str: string) => {
      const d1 = VI_DIGITS[d1Str.toLowerCase()];
      const d2 = VI_DIGITS[d2Str.toLowerCase()];
      return d1 !== undefined && d2 !== undefined ? `${letter.toUpperCase()}${d1}${d2}` : full;
    }
  );

  text = text.replace(
    /(?<!Đô )(?<!Dona )(?<!Ri )\b([a-dA-D])\s+(không\s+(?:một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín)|một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín)(?!\s+(?:túi|thùng|khay|pallet|kiện|sọt|bịch|hộp|kg|ký))\b/gi,
    (full, letter: string, numPart: string) => {
      const nv = parseVietnameseNumberTokens(numPart.toLowerCase().trim().split(/\s+/));
      return nv !== null ? `${letter.toUpperCase()}${nv}` : full;
    }
  );

  const words = text.split(/\s+/);
  const out: string[] = [];
  let i = 0;

  while (i < words.length) {
    const lower = words[i].toLowerCase().replace(/[.,;:!?]+$/g, '');
    if (NUMBER_WORDS_SET.has(lower)) {
      let j = i;
      const numTokens: string[] = [];
      let trailingPunct = '';
      while (j < words.length) {
        const raw = words[j];
        const punctMatch = raw.match(/[.,;:!?]+$/);
        const clean = raw.toLowerCase().replace(/[.,;:!?]+$/g, '');
        if (!NUMBER_WORDS_SET.has(clean)) break;
        numTokens.push(clean);
        j++;
        if (punctMatch) {
          trailingPunct = punctMatch[0];
          break;
        }
      }

      const nextWord = (words[j] || '').toLowerCase().replace(/[.,;:!?]+$/g, '');
      const prevWord = (out[out.length - 1] || '').toLowerCase().replace(/[.,;:!?]+$/g, '');
      const isContextNumeric =
        numTokens.length >= 2 ||
        UNIT_TRIGGER_WORDS.has(nextWord) ||
        PREV_NUM_TRIGGER_WORDS.has(prevWord);

      const parsed = isContextNumeric ? parseVietnameseNumberTokens(numTokens) : null;
      if (parsed !== null) {
        out.push(parsed + trailingPunct);
        i = j;
        continue;
      }
    }
    out.push(words[i]);
    i++;
  }

  return out.join(' ');
}

export function normalizeWarehouseVoiceText(raw: string): string {
  if (!raw) return '';
  let text = raw.trim().replace(/\s+/g, ' ');
  if (!text) return '';

  text = text.replace(/\.\s*$/, '');

  const replacements: [RegExp, string | ((...args: any[]) => string)][] = [
    [/\b(ô(?:\s+này)?)\s+đừng\s+(?:hàng|hàn|hèn)\b/gi, '$1 đựng hàng'],
    [/\bđừng\s+(?:hàng|hàn|hèn)\s+(lẻ|cháy\s+lạnh|của|cho)\b/gi, 'đựng hàng $1'],
    [/\bđựng\s+(?:hàn|hèn)\b/gi, 'đựng hàng'],
    [/\bđã\s+chuyến\s+vô\s+ô\b/gi, 'đã chuyển vô ô'],
    [
      /\b(?:giờ|chờ)\s+(qua|về)\s+(ô|[a-dA-D]\s*(?:không\s+)?(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|\d+))\b/gi,
      'dời $1 $2',
    ],
    [
      /\bgiờ\s+có\s+([a-dA-D]\s*(?:không\s+)?(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|\d+))\b/gi,
      'dời qua $1',
    ],
    [/\bra\s+sánh\b/gi, 'ra sảnh'],
    [/\b(?:quy|qui)\s*(?:si|xi|ci)\b/gi, 'QC'],
    [/\btờ\s+lót\b/gi, 'LOT'],
    [/\blót\s+([a-dA-D])\b/gi, (_: string, g: string) => `LOT ${String(g).toUpperCase()}`],
    [/\b(?:lót|lot)\b/gi, 'LOT'],
    [/\b(ba|hai|một|bốn|năm|\d+)\s+(?:lít|lát|lết|milit)\s+(ri|đô|dona)\b/gi, '$1 pallet $2'],
    [/\b(ba|hai|một|bốn|năm|\d+),?\s+(?:milit|lết)\b/gi, '$1 pallet'],
    [/\b(?:ba\s*lết|pa\s*lét|pa\s*lết|ba\s*lét|ba\s*let|pa\s*let)\b/gi, 'pallet'],
    [/^lát\s+này\b/gi, 'LOT này'],
    [/\b(một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|\d+)\s+thông\b/gi, '$1 thùng'],
    [/\bphun\s+(một|hai|ba|bốn|năm|sáu|bảy|tám|chín|\d+)\s+trái\b/gi, 'full $1 trái'],
    [/\bphun\s+sọt\b/gi, 'full sọt'],
    [/\b(một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|\d+)\s+short\b/gi, '$1 sọt'],
    [
      /\bhàng\s+(?:lẽ|lễ|lẹ|lệ|để)(?=\s+(?:chờ|mít|mix|phân\s+loại|xử\s+lý|của|trái)|\b)/gi,
      'hàng lẻ',
    ],
    [/\bhàng\s+lẻ\s+mít\b/gi, 'hàng lẻ mix'],
    [/\bô\s+xe\s+(một|hai|ba|bốn|năm|\d+)\b/gi, 'ô C $1'],
    [
      /\b(?:ri|di|ghi|ry)\s*(?:sáu|6)\s*(a|b|c|d)\b/gi,
      (_: string, g: string) => `Ri 6 ${String(g).toUpperCase()}`,
    ],
    [/\b(?:ri|di|ghi|ry)\s*(?:sáu|6)\b/gi, 'Ri 6'],
    [/\b(?:ri6|di6)\b/gi, 'Ri 6'],
    [/\b(?:ri|ry)\s+(?:a)\b/gi, 'Ri A'],
    [/\b(?:ri|ry)\s+(?:bê|b)\b/gi, 'Ri B'],
    [/\brive\b/gi, 'Ri B'],
    [/\b(?:ri|ry)\s+(?:xe|xê|cê|sơ|c)\b/gi, 'Ri C'],
    [/\b(?:ri|ry)\s+(?:dê|đê|d)\b/gi, 'Ri D'],
    [
      /\b(?:đô\s*na|dô\s*na|do\s*na|đôna|đô\s+la)\s+(a|b|c|d)\b/gi,
      (_: string, g: string) => `Dona ${String(g).toUpperCase()}`,
    ],
    [/\bđô\s+la\b/gi, 'Dona'],
    [/\bhay\s+là\s+ri\b/gi, 'hay là Ri'],
    [/\b(?:đô|dô)\s+(?:a)\b/gi, 'Đô A'],
    [/\b(?:đô|dô|đồ)\s+(?:bê|b)\b/gi, 'Đô B'],
    [/\b(?:đô|dô)\s+(?:xe|xê|cê|sơ|c)\b/gi, 'Đô C'],
    [/\b(?:đô|dô)\s+(?:dê|đê|d)\b/gi, 'Đô D'],
    [/\b(?:đô\s*na|dô\s*na|do\s*na|đôna)\b/gi, 'Dona'],
    [/\bthùng\s+bê\b/gi, 'thùng B'],
    [/\bthùng\s+(a|b|c|d)\b/gi, (_: string, g: string) => `thùng ${String(g).toUpperCase()}`],
    [/\bloại\s+(a|b|c|d)\b/gi, (_: string, g: string) => `loại ${String(g).toUpperCase()}`],
    [/\b(?:mô\s*thon|môn\s*thon|mông\s*thon|mon\s*thong)\b/gi, 'Monthong'],
    [
      /\b(?:musaking|mu\s*sa\s*king|mu\s*sang\s*kinh|mu\s*sang\s*king|mú\s*sang\s*king)\b/gi,
      'Musang King',
    ],
    [/\b(?:muối|mũi)\s+(nhỏ|to)\b/gi, 'múi $1'],
    [/\bni\s*tơ\b/gi, 'nito'],
    [/\bnitơ\b/gi, 'nito'],
    [/\b(?:vụt|vụng)\b/gi, 'vụn'],
    [/\bthùng\s+tàn\b/gi, 'thùng tạm'],
    [/\bở\s+ha\s+hai\b/gi, 'ở A2'],
    [/\b(?:số\s*thứ\s*tự|ét\s*tê\s*tê)\b/gi, 'STT'],
    [/\b(?:ký\s*lô|ki\s*lô|ki\s*lo)\b/gi, 'kg'],
    [/\blẻ\s+ký\b/gi, 'lẻ kg'],
  ];

  for (const [pattern, rep] of replacements) {
    text = text.replace(pattern, rep as any);
  }

  text = convertSpokenNumbers(text);
  text = text.replace(/(\d+)\s+phẩy\s+(\d+)/gi, '$1,$2');
  text = text.replace(/\b([1-9])00\s+rưỡi\b/gi, '$150');
  text = text.replace(/\b([1-9])00\s+(\d{2}(?:,\d+)?)\b/g, '$1$2');
  text = text.replace(/(\d+(?:,\d+)?)\s*ký\b/gi, '$1 kg');

  text = text.charAt(0).toUpperCase() + text.slice(1);
  return text.trim();
}

export function appendWarehouseVoiceText(currentText: string, spokenText: string): string {
  const cleanSpoken = normalizeWarehouseVoiceText(spokenText);
  if (!cleanSpoken) return currentText;
  const cur = (currentText || '').trim();
  if (!cur) return `#1 ${cleanSpoken}`;
  const lines = cur
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  const normalizedLines = lines.map((line, idx) =>
    /^#\d+\b/.test(line) ? line : `#${idx + 1} ${line}`
  );
  let maxNum = normalizedLines.length;
  for (const line of normalizedLines) {
    const m = /^#(\d+)\b/.exec(line);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return [...normalizedLines, `#${maxNum + 1} ${cleanSpoken}`].join('\n');
}

export const WAREHOUSE_VOICE_CONTEXT_STRINGS = [
  'Ri A',
  'Ri B',
  'Ri C',
  'Ri D',
  'Ri 6',
  'Dona A',
  'Dona B',
  'Dona C',
  'Dona D',
  'Đô A',
  'Đô B',
  'Đô C',
  'Đô D',
  'Dona',
  'Monthong',
  'Musang King',
  'pallet',
  'LOT',
  'QC',
  'STT',
  'thùng',
  'kiện',
  'sọt',
  'khay',
  'túi',
  'thực tế có',
  'thiếu',
  'dư',
  'trống',
  'sai vị trí',
  'nhầm mã',
  'rách thùng',
  'móp thùng',
  'múi to',
  'múi nhỏ',
  'nito',
  'vụn',
  'cơm sầu riêng',
  'nguyên trái',
  'hàng hồi',
  'hàng lẻ',
  'cháy lạnh',
  'sản xuất',
  'thanh long',
];
