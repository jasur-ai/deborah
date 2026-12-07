/**
 * Deborah — Exam Banks Parser & Normalization
 * -------------------------------------------------------------------
 * Supports:
 *   - Base slug normalization ("Elektronika" -> "elektronika")
 *   - Subtest code formatting ("elektronika_01" .. "elektronika_13")
 *   - Text parsing (++++/====/# blocks, numbered 1. / A) *B) blocks, JSON)
 *   - Excel/CSV 2D row parsing
 */

const CYR_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh',
  ъ: '', ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ў: 'o', қ: 'q', ғ: 'g', ҳ: 'h',
};

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

/**
 * Normalizes a bank display name into a clean lowercase slug for subtest codes.
 * E.g. "Elektronika" -> "elektronika", "O'zbekiston tarixi" -> "ozbekiston_tarixi".
 */
export function toBankSlug(name) {
  const lower = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[ʻ’'`"]/g, '')
    .split('')
    .map((ch) => (CYR_MAP[ch] !== undefined ? CYR_MAP[ch] : ch))
    .join('');
  const slug = lower
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return slug || 'fan';
}

/**
 * Formats 1-based subtest code: elektronika_01 .. elektronika_10 .. elektronika_13.
 */
export function formatSubtestCode(slug, oneBasedIndex) {
  const safeSlug = toBankSlug(slug || 'fan');
  const idx = Math.max(1, Math.floor(Number(oneBasedIndex) || 1));
  return `${safeSlug}_${String(idx).padStart(2, '0')}`;
}

function toArr(val) {
  if (Array.isArray(val)) return val;
  if (val && typeof val === 'object') return Object.values(val);
  return [];
}

/**
 * Normalizes an arbitrary question array while strictly preserving exact question
 * order and option order. Filters invalid entries (< 2 options or empty text).
 */
export function normalizeBankQuestions(rawList) {
  const items = toArr(rawList);
  const usedIds = new Set();
  const out = [];

  for (let i = 0; i < items.length; i++) {
    const q = items[i];
    if (!q || typeof q !== 'object') continue;
    const text = String(q.text ?? q.question ?? '').trim().slice(0, 1500);
    if (!text) continue;

    const rawOpts = toArr(q.options);
    const options = [];
    let optMarkedCorrect = -1;

    for (let j = 0; j < rawOpts.length && options.length < 6; j++) {
      const o = rawOpts[j];
      if (o && typeof o === 'object') {
        const txt = String(o.text ?? '').trim().slice(0, 500);
        if (!txt) continue;
        if (o.isCorrect === true && optMarkedCorrect < 0) optMarkedCorrect = options.length;
        options.push(txt);
      } else {
        const txt = String(o ?? '').trim().slice(0, 500);
        if (!txt) continue;
        options.push(txt);
      }
    }
    if (options.length < 2) continue;

    let correct = 0;
    if (typeof q.correct === 'number' && Number.isFinite(q.correct)) {
      correct = Math.floor(q.correct);
    } else if (typeof q.correct === 'string' && /^\d+$/.test(q.correct.trim())) {
      correct = parseInt(q.correct.trim(), 10);
    } else if (typeof q.correctLetter === 'string') {
      const li = LETTERS.indexOf(q.correctLetter.trim().toUpperCase());
      if (li >= 0) correct = li;
    } else if (optMarkedCorrect >= 0) {
      correct = optMarkedCorrect;
    }
    if (correct < 0 || correct >= options.length) correct = 0;

    let id = String(q.id || q.qId || '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (!id || usedIds.has(id)) {
      id = `q_${out.length + 1}`;
      while (usedIds.has(id)) id = `q_${out.length + 1}_${usedIds.size}`;
    }
    usedIds.add(id);

    const explanation = String(q.explanation || '').trim().slice(0, 1000);
    out.push({ id, text, options, correct, explanation });
  }
  return out;
}

function resolveAnswerToken(token, optionsCount, zeroBasedHint = false) {
  const raw = String(token || '').trim().toUpperCase();
  if (!raw) return -1;
  const letterIdx = LETTERS.indexOf(raw.charAt(0));
  if (letterIdx >= 0 && raw.length <= 2) {
    return letterIdx < optionsCount ? letterIdx : -1;
  }
  if (/^\d+$/.test(raw)) {
    const n = parseInt(raw, 10);
    if (zeroBasedHint) {
      return n >= 0 && n < optionsCount ? n : -1;
    }
    if (n === 0) return 0;
    if (n >= 1 && n <= optionsCount) return n - 1;
    if (n >= 0 && n < optionsCount) return n;
  }
  return -1;
}

/**
 * Parses uploaded Excel / CSV 2D rows into normalized questions.
 * Columns: [Savol, Variant A, Variant B, Variant C, Variant D, (Variant E/F?), Javob?, Izoh?]
 */
export function parseQuestionsRows(rows) {
  const list = toArr(rows);
  if (!list.length) return [];

  // Scan numeric answer values to determine if sheet uses 0-based (0..3) or 1-based (1..4)
  let sawZero = false;
  for (let i = 0; i < Math.min(list.length, 40); i++) {
    const r = list[i];
    if (!Array.isArray(r)) continue;
    for (let c = 5; c < Math.min(r.length, 8); c++) {
      if (String(r[c] ?? '').trim() === '0') sawZero = true;
    }
  }

  const rawQuestions = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!Array.isArray(r)) continue;
    const text = String(r[0] ?? '').trim();
    if (!text) continue;

    if (i === 0) {
      const h0 = text.toLowerCase();
      const h1 = String(r[1] ?? '').trim().toLowerCase();
      if (
        (h0.includes('savol') || h0.includes('question') || h0 === '№' || h0 === '#') &&
        (h1.includes('variant') || h1.includes('javob') || h1.includes('option') || h1.includes('a)') || h1.includes("to'g'ri"))
      ) {
        continue;
      }
    }

    // Collect options from columns 1..4 (or up to 6 if col 5/6 are option text rather than answer key)
    const cells = r.slice(1).map((c) => String(c ?? '').trim());
    // Standard 4-opt layout: [A, B, C, D, correctToken, explanation?]
    let ansColIdx = 4; // index in `cells` -> r[5]
    if (cells.length > 5 && !cells[4] && cells[5]) {
      ansColIdx = 5;
    } else if (cells.length >= 6 && cells[4] && cells[5] && /^[A-Fa-f0-6]$/.test(cells[6] || '')) {
      ansColIdx = 6; // 6-option row: A..F then answer
    }

    const optSlice = cells.slice(0, ansColIdx);
    let correct = -1;
    const cleanOpts = [];
    for (let j = 0; j < optSlice.length && cleanOpts.length < 6; j++) {
      let optTxt = optSlice[j];
      if (!optTxt) continue;
      if (/^[+*✓✔]\s*/.test(optTxt)) {
        if (correct < 0) correct = cleanOpts.length;
        optTxt = optTxt.replace(/^[+*✓✔]\s*/, '').trim();
      }
      if (optTxt) cleanOpts.push(optTxt);
    }
    if (cleanOpts.length < 2) continue;

    if (correct < 0) {
      const resolved = resolveAnswerToken(cells[ansColIdx], cleanOpts.length, sawZero);
      correct = resolved >= 0 ? resolved : 0;
    }
    const explanation = String(cells[ansColIdx + 1] ?? '').trim();

    rawQuestions.push({
      id: `q_${rawQuestions.length + 1}`,
      text,
      options: cleanOpts,
      correct,
      explanation,
    });
  }

  return normalizeBankQuestions(rawQuestions);
}

/**
 * Parses text or JSON into normalized questions.
 * Supports:
 *   1. JSON array or `{ questions: [...] }`
 *   2. `++++` / `====` blocks (HEMIS / Moodle test format where `#` or `+`/`*` marks correct)
 *   3. Numbered blocks (`1. Question` / `1) Question`, `A) ...`, `*B) ...`, `Javob: B`)
 */
export function parseQuestionsText(rawText) {
  const input = String(rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!input) return [];

  // 1. JSON format
  if (input.startsWith('[') || input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input);
      const arr = Array.isArray(parsed) ? parsed : (parsed?.questions || []);
      const norm = normalizeBankQuestions(arr);
      if (norm.length) return norm;
    } catch (_) { /* fall through to text parsers */ }
  }

  // 2. HEMIS / Moodle `++++` separated blocks
  if (/^\+{4,}\s*$/m.test(input)) {
    const blocks = input.split(/^\+{4,}\s*$/m).map((b) => b.trim()).filter(Boolean);
    const parsed = [];
    for (const block of blocks) {
      let parts;
      if (/^={4,}\s*$/m.test(block)) {
        parts = block.split(/^={4,}\s*$/m).map((s) => s.trim()).filter(Boolean);
      } else {
        parts = block.split('\n').map((s) => s.trim()).filter(Boolean);
      }
      if (parts.length < 3) continue;
      const text = parts[0].replace(/^\d+[.)]\s*/, '').trim();
      const options = [];
      let correct = 0;
      let explanation = '';
      for (let j = 1; j < parts.length; j++) {
        let line = parts[j];
        if (/^(izoh|explanation)\s*:/i.test(line)) {
          explanation = line.replace(/^(izoh|explanation)\s*:/i, '').trim();
          continue;
        }
        const isRight = /^[#*+✓✔]\s*/.test(line);
        if (isRight) {
          correct = options.length;
          line = line.replace(/^[#*+✓✔]\s*/, '').trim();
        }
        line = line.replace(/^[A-Fa-f][.)]\s*/, '').trim();
        if (line && options.length < 6) options.push(line);
      }
      if (text && options.length >= 2) {
        parsed.push({ id: `q_${parsed.length + 1}`, text, options, correct, explanation });
      }
    }
    if (parsed.length) return normalizeBankQuestions(parsed);
  }

  // 3. Numbered or blank-line separated blocks (1. Question / A) Opt1 / *B) Opt2 / Javob: B)
  const lines = input.split('\n');
  const parsed = [];
  let cur = null;

  const flush = () => {
    if (!cur) return;
    if (cur.text && cur.options.length >= 2) {
      let correct = cur.correct >= 0 ? cur.correct : 0;
      if (cur.javobToken) {
        const idx = resolveAnswerToken(cur.javobToken, cur.options.length, false);
        if (idx >= 0) correct = idx;
      }
      parsed.push({
        id: `q_${parsed.length + 1}`,
        text: cur.text,
        options: cur.options,
        correct,
        explanation: cur.explanation || '',
      });
    }
    cur = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      if (cur && cur.options.length >= 2) flush();
      continue;
    }

    const ansMatch = line.match(/^(?:javob|to['ʻ`]?g['ʻ`]?ri\s+javob|answer|ans)\s*[:\-]\s*([A-Fa-f0-6])/i);
    if (ansMatch && cur) {
      cur.javobToken = ansMatch[1];
      continue;
    }

    const expMatch = line.match(/^(?:izoh|explanation)\s*[:\-]\s*(.+)$/i);
    if (expMatch && cur) {
      cur.explanation = expMatch[1].trim();
      continue;
    }

    const optMatch = line.match(/^([*+#✓✔]?)\s*([A-Fa-f])[.)]\s+(.+)$/);
    if (optMatch && cur) {
      if (optMatch[1]) cur.correct = cur.options.length;
      if (cur.options.length < 6) cur.options.push(optMatch[3].trim());
      continue;
    }

    const qNumMatch = line.match(/^(\d{1,4})[.)]\s+(.+)$/);
    if (qNumMatch) {
      flush();
      cur = { text: qNumMatch[2].trim(), options: [], correct: -1, javobToken: '', explanation: '' };
      continue;
    }

    if (!cur) {
      cur = { text: line, options: [], correct: -1, javobToken: '', explanation: '' };
    } else if (cur.options.length === 0) {
      cur.text += ' ' + line;
    }
  }
  flush();

  return normalizeBankQuestions(parsed);
}
