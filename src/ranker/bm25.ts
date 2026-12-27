const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "have",
  "he",
  "how",
  "in",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "their",
  "this",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
]);

const HIRAGANA_PARTICLES = new Set([
  "の",
  "は",
  "が",
  "を",
  "に",
  "で",
  "と",
  "も",
  "へ",
  "や",
  "か",
  "な",
  "ね",
  "よ",
]);

const CJK_SCRIPT_RUN_RE =
  /\p{Script=Han}+|\p{Script=Katakana}+|\p{Script=Hiragana}+/gu;

const CJK_CHAR_RE =
  /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/gu;

/**
 * Lightweight Porter-style suffix stemmer applied only to ASCII Latin words
 * so non-Latin Unicode scripts are preserved intact.
 */
export function stemToken(word: string): string {
  const w0 = word.toLowerCase();
  if (!/^[a-z]+$/.test(w0) || w0.length <= 3) return w0;
  let w = w0;
  if (w === "quizzes") return "quiz";
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("ie") && w.length > 4) return w.slice(0, -2) + "y";
  if ((/(?:ss|x|zz|ch|sh)es$/.test(w) && !/(?:cache|niche|headache|mustache)s$/.test(w)) ||
      /^(?:bus|gas|lens|status|alias|virus|bias)es$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith("s") && !/(ss|us|is|lens|bias)$/.test(w)) w = w.slice(0, -1);
  if (w.endsWith("ing") && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith("ed") && w.length > 4) w = w.slice(0, -2);
  else if (w.endsWith("tion") && w.length > 6) w = w.slice(0, -4) + "t";
  return w;
}

function emitCjkNgrams(run: string, isHiragana: boolean, out: string[]): void {
  const chars = Array.from(run);
  if (chars.length === 0) return;
  if (chars.length === 1) {
    if (!isHiragana || !HIRAGANA_PARTICLES.has(chars[0])) {
      out.push(chars[0]);
    }
    return;
  }
  if (isHiragana && chars.length <= 2 && HIRAGANA_PARTICLES.has(run)) {
    return;
  }
  for (let i = 0; i + 1 < chars.length; i++) {
    out.push(chars[i] + chars[i + 1]);
  }
}

/**
 * Unicode-aware tokenizer supporting:
 * - Space-delimited scripts (Latin, accented European, Cyrillic, Greek, Arabic, Hebrew, Hangul, technical IDs)
 * - Unsegmented CJK scripts (Japanese Kanji/Katakana/Hiragana & Chinese Han) via script-run character bigrams
 */
export function tokenizeForBm25(text: string): string[] {
  if (!text) return [];
  const normalized = text.normalize("NFKC").toLowerCase();
  const out: string[] = [];

  // 1. Extract unsegmented CJK script runs as character bigrams (or single ideographs)
  const cjkRuns = normalized.match(CJK_SCRIPT_RUN_RE);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const isHiragana = /^\p{Script=Hiragana}+$/u.test(run);
      emitCjkNgrams(run, isHiragana, out);
    }
  }

  // 2. Extract word/identifier tokens from remaining Unicode letters & digits
  const nonCjk = normalized.replace(CJK_CHAR_RE, " ");
  const wordMatches = nonCjk.match(/[\p{L}\p{N}_+#.-]+/gu);
  if (wordMatches) {
    for (const raw of wordMatches) {
      const cleaned = raw.replace(/^[._-]+|[._-]+$/g, "");
      if (!cleaned) continue;
      // Keep single digits/non-ASCII symbols if meaningful, skip 1-char ASCII letters and English stopwords
      if (cleaned.length < 2 && /^[a-z_+#'-]+$/i.test(cleaned)) continue;
      if (STOPWORDS.has(cleaned)) continue;
      out.push(stemToken(cleaned));
    }
  }

  return out;
}

export interface Bm25Options {
  k1?: number;
  b?: number;
}

/**
 * Scores an array of candidate text documents against a query using Okapi BM25
 * plus an exact-phrase / technical-identifier match bonus.
 */
export function scoreTextsWithBm25(
  documents: string[],
  query: string,
  options?: Bm25Options
): number[] {
  const N = documents.length;
  if (N === 0) return [];

  const k1 = options?.k1 ?? 1.5;
  const b = options?.b ?? 0.75;

  const queryTokens = Array.from(new Set(tokenizeForBm25(query)));
  if (queryTokens.length === 0) {
    return documents.map(() => 0);
  }

  const normalizedQuery = query.normalize("NFKC").trim().toLowerCase();
  const cjk = CJK_SCRIPT_RUN_RE.test(normalizedQuery);
  CJK_SCRIPT_RUN_RE.lastIndex = 0;
  const literal = normalizedQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const phrase = cjk ? null : new RegExp("(?<![\\p{L}\\p{N}])" + literal + "(?![\\p{L}\\p{N}])", "u");
  const docTokenLists = documents.map((d) => tokenizeForBm25(d));
  const totalLen = docTokenLists.reduce((acc, list) => acc + list.length, 0);
  const avgDl = totalLen > 0 ? totalLen / N : 1;

  const df = new Map<string, number>();
  for (const qt of queryTokens) df.set(qt, 0);

  const docTermFreqs: Array<Map<string, number>> = docTokenLists.map((tokens) => {
    const tf = new Map<string, number>();
    for (const t of tokens) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }
    for (const qt of queryTokens) {
      if (tf.has(qt)) {
        df.set(qt, (df.get(qt) ?? 0) + 1);
      }
    }
    return tf;
  });

  return documents.map((rawDoc, idx) => {
    const tfMap = docTermFreqs[idx];
    const dl = docTokenLists[idx].length || 1;
    let score = 0;

    for (const qt of queryTokens) {
      const f = tfMap.get(qt) ?? 0;
      if (f === 0) continue;
      const nQt = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - nQt + 0.5) / (nQt + 0.5));
      const denom = f + k1 * (1 - b + b * (dl / avgDl));
      score += idf * ((f * (k1 + 1)) / denom);
    }

    const minPhraseLen = cjk ? 2 : 4;
    const text = rawDoc.normalize("NFKC").toLowerCase();
    if (
      normalizedQuery.length >= minPhraseLen &&
      (phrase ? phrase.test(text) : text.includes(normalizedQuery))
    ) {
      score += 1.25;
    }
    return Number(score.toFixed(6));
  });
}
