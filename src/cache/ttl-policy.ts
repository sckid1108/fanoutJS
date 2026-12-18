import { stemToken, tokenizeForBm25 } from "../ranker/bm25.js";
import type { FanoutSettings, FreshnessHint } from "../types.js";

const LIVE_VOLATILITY_RE =
  /\b(today|tonight|now|live|breaking|score|scores|weather|forecast|price|stock|btc|eth|crypto|traffic|outage|status)\b/i;

const CURRENT_VOLATILITY_RE =
  /\b(latest|recent|new|current|update|updates|release|changelog|news|this week|this month|2025|2026|2027)\b/i;

const DIRECTIONAL_OPERATORS = new Set([
  "to",
  "from",
  "into",
  "onto",
  "versus",
  "vs",
  "than",
  "before",
  "after",
  "over",
  "under",
  "against",
  "gt",
  "lt",
  "gte",
  "lte",
  "eq",
  "neq",
]);

const BOOLEAN_AND_GROUP_TOKENS = new Set([
  "bool_and",
  "bool_or",
  "bool_xor",
  "bool_near",
  "bool_around",
  "lparen",
  "rparen",
]);

function isBooleanOrProximityToken(token: string): boolean {
  return (
    BOOLEAN_AND_GROUP_TOKENS.has(token) ||
    token.startsWith("bool_near_") ||
    token.startsWith("bool_around_")
  );
}

const NATURAL_NEGATION_WORDS = new Set([
  "not",
  "no",
  "never",
  "none",
  "neither",
  "nor",
  "without",
  "non",
  "lack",
  "lacks",
  "lacking",
  "lacked",
  "except",
  "excluding",
  "exclude",
  "excludes",
  "excluded",
  "unlike",
  "dont",
  "doesnt",
  "didnt",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "cant",
  "cannot",
  "wont",
  "hasnt",
  "havent",
  "hadnt",
  "shouldnt",
  "wouldnt",
  "couldnt",
  "mustnt",
  "aint",
]);

/**
 * Exact cache key normalizer:
 * Collapses whitespace and case-folds Unicode while preserving all comparison, boolean,
 * negation, quote, and punctuation characters (`>`, `<`, `>=`, `<=`, `!=`, `-`, `"`, `:`, etc.).
 */
export function normalizeQueryKey(query: string): string {
  return query.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

interface ExtractedPlaceholders {
  placeholderQuery: string;
  quoteSlugs: string[];
  fieldOpValues: string[];
}

function resolveQuotePlaceholdersInValue(raw: string, quoteSlugs: string[]): string {
  return raw.replace(/qphrase_(\d+)/g, (_m, idxStr: string) => {
    const slug = quoteSlugs[Number(idxStr)];
    return slug !== undefined ? `"${slug}"` : _m;
  });
}

function tokenizeQuotesAndFieldOperators(query: string): ExtractedPlaceholders {
  const nfkc = query.normalize("NFKC").replace(/\u2212/g, "-");
  const quoteSlugs: string[] = [];

  // Preserve adjacency to preceding `-`, `!`, `+`, or `:` so `-"new york"`, `!"new york"`,
  // `+"new york"`, and `intitle:"new york"` keep their prefix operators attached to `qphrase_N`.
  const withQuotes = nfkc.replace(
    /["“”]([^"“”]+)["“”]/g,
    (fullMatch, innerRaw: string, offset: number, src: string) => {
      const collapsed = innerRaw.toLowerCase().trim().replace(/\s+/g, " ");
      if (!collapsed) return " ";
      // Percent-encode collapsed phrase text so spaces (`%20`), literal underscores (`_`),
      // pipes (`%7C`), and symbols remain injective and never collide (`"user id"` !== `"user_id"`).
      const slug = encodeURIComponent(collapsed);
      const idx = quoteSlugs.length;
      quoteSlugs.push(slug);
      const prev = offset > 0 ? src[offset - 1] : "";
      const next = offset + fullMatch.length < src.length ? src[offset + fullMatch.length] : "";
      const attachLeft = prev === "-" || prev === "!" || prev === "+" || prev === ":";
      const lead = attachLeft || prev === "" || /[\s(]/.test(prev) ? "" : " ";
      const trail = next === "" || /[\s)]/.test(next) ? "" : " ";
      return `${lead}qphrase_${idx}${trail}`;
    }
  );

  const fieldOpValues: string[] = [];
  const withFields = withQuotes.replace(
    /(^|[\s(])([+!-]?)(site|filetype|ext|intitle|inurl|author|lang):([^\s()]+)/gi,
    (_m, lead: string, prefix: string, field: string, rawVal: string) => {
      const resolvedVal = resolveQuotePlaceholdersInValue(rawVal.toLowerCase(), quoteSlugs);
      const idx = fieldOpValues.length;
      fieldOpValues.push(`${field.toLowerCase()}:${resolvedVal}`);
      if (prefix === "-" || prefix === "!") {
        return `${lead}not_fieldop_${idx} `;
      }
      if (prefix === "+") {
        return `${lead}req_fieldop_${idx} `;
      }
      return `${lead}fieldop_${idx} `;
    }
  );

  return {
    placeholderQuery: withFields,
    quoteSlugs,
    fieldOpValues,
  };
}

const LETTER_A_CLASSIFIER_RE =
  /\b(vitamin|vitamins|type|class|grade|hepatitis|usb|model|series|group|part|plan|section|appendix|tier|phase|stage|level|zone|form|track|side|point|node|team|pool|band|channel|port|pin|line|bus|rev|revision|factor|option|exhibit|schedule|block|unit|column|row|hemophilia|influenza|streptococcus|strep|coxsackie)\s+a\b/gi;

function tagStandaloneLetterAIdentifiers(input: string): string {
  const trimmed = input.trim();
  if (/^a$/i.test(trimmed)) {
    return " letter_id_a ";
  }
  const hasLowercaseLetters = /[a-z]/.test(trimmed);
  let out = input
    .replace(LETTER_A_CLASSIFIER_RE, "$1 letter_id_a")
    .replace(/\s+a\s*$/i, " letter_id_a ")
    .replace(
      /\ba(?=\s+(?:vs|versus|to|from|into|and|or|xor|near)\b|\s*(?:&&|\|\||->|=>|→|<-|←|[><=!]))/gi,
      "letter_id_a"
    );
  // In mixed-case queries (e.g. "vitamin A sources", "foods rich in A"), mid-sentence uppercase `A` is an identifier
  if (hasLowercaseLetters) {
    out = out.replace(/(\S\s+)A(?=\s|$|[)])/g, "$1letter_id_a");
  }
  return out;
}

const CURRENCY_SYMBOL_TO_CODE: Record<string, string> = {
  $: "usd",
  "€": "eur",
  "£": "gbp",
  "¥": "jpy",
  "₹": "inr",
  "₩": "krw",
  "₽": "rub",
  "₪": "ils",
  "₫": "vnd",
  "฿": "thb",
  "₴": "uah",
  "₦": "ngn",
  "₱": "php",
  "₲": "pyg",
  "₵": "ghs",
  "₸": "kzt",
  "₺": "try",
  "₼": "azn",
  "₾": "gel",
  "₿": "btc",
  "¢": "cent",
};

const PREFIXED_DOLLAR_CODES: Record<string, string> = {
  us$: "usd",
  ca$: "cad",
  c$: "cad",
  au$: "aud",
  a$: "aud",
  nz$: "nzd",
  hk$: "hkd",
  nt$: "twd",
  s$: "sgd",
  r$: "brl",
  mx$: "mxn",
};

const CURRENCY_CHAR_CLASS = "[$€£¥₹₩₽₪₫฿₴₦₱₲₵₸₺₼₾₿¢]";

/**
 * Encodes currency amounts (`$100` vs `€100` vs `£100`), bipolar tolerances/supplies (`±12V`, `+/-12V`),
 * percentages/per-mille (`5%`, `5‰`), and degree units (`5°C`, `5°`) into distinct `unit_*` constraint
 * tokens BEFORE punctuation stripping so approximate lookup and invalidation never conflate distinct constraints (`G12`).
 */
function encodeUnitAndSymbolConstraints(input: string): string {
  const cleanNum = (rawNum: string, suffix = ""): string =>
    `${rawNum.replace(/,/g, "")}${suffix.toLowerCase()}`;

  return (
    input
      // Bipolar `±` / `∓` / `+/-` numeric expressions (`±12V`, `± 12V`, `+/-12V`, `+/- 12.5%`)
      .replace(
        /(?:±|\+\/-)\s*(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)([a-zA-Z]*)(%)?/g,
        (_m, num: string, unit: string, pct?: string) =>
          ` unit_pm_${cleanNum(num, unit)}${pct ? "_pct" : ""} `
      )
      .replace(
        /∓\s*(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)([a-zA-Z]*)/g,
        (_m, num: string, unit: string) => ` unit_mp_${cleanNum(num, unit)} `
      )
      // Multi-letter dollar prefixes (`US$100`, `CA$100`, `A$100`, `R$100`, etc.)
      .replace(
        /\b(us\$|ca\$|c\$|au\$|a\$|nz\$|hk\$|nt\$|s\$|r\$|mx\$)\s*(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)([kmbKMB])?\b/gi,
        (_m, pfx: string, num: string, mag?: string) => {
          const code = PREFIXED_DOLLAR_CODES[pfx.toLowerCase()] ?? "usd";
          return ` unit_cur_${code}_${cleanNum(num, mag ?? "")} `;
        }
      )
      // Prefix currency symbols (`$100`, `€ 100`, `£99.95`, `-$100`, `+$100`)
      .replace(
        new RegExp(
          `(^|[\\s(+-])(${CURRENCY_CHAR_CLASS})\\s*(\\d+(?:,\\d{3})*(?:\\.\\d+)?|\\.\\d+)([kmbKMB])?(?=$|[^\\p{L}\\p{N}_])`,
          "gu"
        ),
        (_m, lead: string, sym: string, num: string, mag?: string) => {
          const code = CURRENCY_SYMBOL_TO_CODE[sym] ?? "cur";
          const attach = lead === "-" || lead === "+" ? lead : `${lead} `;
          return `${attach}unit_cur_${code}_${cleanNum(num, mag ?? "")} `;
        }
      )
      // Suffix currency symbols (`100$`, `100 €`, `100£`)
      .replace(
        new RegExp(
          `(^|[\\s(+-])(\\d+(?:,\\d{3})*(?:\\.\\d+)?|\\.\\d+)([kmbKMB])?\\s*(${CURRENCY_CHAR_CLASS})(?=$|[^\\p{L}\\p{N}_])`,
          "gu"
        ),
        (_m, lead: string, num: string, mag: string | undefined, sym: string) => {
          const code = CURRENCY_SYMBOL_TO_CODE[sym] ?? "cur";
          const attach = lead === "-" || lead === "+" ? lead : `${lead} `;
          return `${attach}unit_cur_${code}_${cleanNum(num, mag ?? "")} `;
        }
      )
      // Percentage, per-mille, and degree numeric values (`5%`, `5 %`, `0.5‰`, `25°C`, `90°`)
      .replace(
        /(^|[\s(+-])(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s*%(?=$|[^\p{L}\p{N}_])/gu,
        (_m, lead: string, num: string) => {
          const attach = lead === "-" || lead === "+" ? lead : `${lead} `;
          return `${attach}unit_pct_${cleanNum(num)} `;
        }
      )
      .replace(
        /(^|[\s(+-])(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s*‰(?=$|[^\p{L}\p{N}_])/gu,
        (_m, lead: string, num: string) => {
          const attach = lead === "-" || lead === "+" ? lead : `${lead} `;
          return `${attach}unit_permille_${cleanNum(num)} `;
        }
      )
      .replace(
        /(^|[\s(+-])(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s*°\s*([cCfFkK])?(?=$|[^\p{L}\p{N}_])/gu,
        (_m, lead: string, num: string, scale?: string) => {
          const attach = lead === "-" || lead === "+" ? lead : `${lead} `;
          return `${attach}unit_deg_${cleanNum(num, scale ?? "")} `;
        }
      )
      // Standalone symbols when used without an adjacent digit
      .replace(new RegExp(CURRENCY_CHAR_CLASS, "gu"), (sym) => {
        const code = CURRENCY_SYMBOL_TO_CODE[sym] ?? "cur";
        return ` unit_sym_cur_${code} `;
      })
      .replace(/±/g, " unit_sym_pm ")
      .replace(/%/g, " unit_sym_pct ")
      .replace(/‰/g, " unit_sym_permille ")
  );
}

function normalizeSymbolicOperatorsForSignature(placeholderQuery: string): string {
  return encodeUnitAndSymbolConstraints(tagStandaloneLetterAIdentifiers(placeholderQuery))
    .replace(/\baround\s*\(\s*(\d+)\s*\)/gi, " bool_around_$1 ")
    .replace(/&&/g, " bool_and ")
    .replace(/\|\|/g, " bool_or ")
    .replace(/\s+\|\s+/g, " bool_or ")
    .replace(/(^|[\s(])-\(/g, "$1not ( ")
    .replace(/(^|[\s(])!\(/g, "$1not ( ")
    .replace(/(^|[\s(])!([\p{L}\p{N}_]+)/gu, "$1not_$2")
    .replace(/(^|[\s(])\+([\p{L}\p{N}_]+)/gu, "$1req_$2")
    .replace(/\(/g, " lparen ")
    .replace(/\)/g, " rparen ")
    .toLowerCase()
    .replace(/\bcan['’]t\b/g, "can not")
    .replace(/\bwon['’]t\b/g, "will not")
    .replace(/\bain['’]t\b/g, "is not")
    .replace(/\bcannot\b/g, "can not")
    .replace(/\b([a-z]+)n['’]t\b/g, "$1 not")
    .replace(/\bnon-([\p{L}\p{N}_]+)/gu, "not_$1")
    .replace(/\band\b/g, " bool_and ")
    .replace(/\bor\b/g, " bool_or ")
    .replace(/\bxor\b/g, " bool_xor ")
    .replace(/\bnear[/:](\d+)\b/g, " bool_near_$1 ")
    .replace(/\bnear\b/g, " bool_near ")
    .replace(/(?:->|=>|→)/g, " to ")
    .replace(/(?:<-|<=|←)/g, (m) => (m === "<=" ? " lte " : " from "))
    .replace(/(?:!==|!=|<>|≠)/g, " neq ")
    .replace(/(?:>=|≥)/g, " gte ")
    .replace(/(?:<=|≤)/g, " lte ")
    .replace(/(?:===|==|=)/g, " eq ")
    .replace(/>/g, " gt ")
    .replace(/</g, " lt ")
    .replace(/(^|[\s(])-([\p{L}\p{N}_]+)/gu, "$1not_$2");
}

export function classifyQueryVolatility(
  query: string,
  settings: FanoutSettings,
  hint: FreshnessHint = "auto"
): { volatility: "live" | "current" | "evergreen"; ttlSeconds: number } {
  if (hint === "live") {
    return { volatility: "live", ttlSeconds: settings.cache.ttlLiveSeconds };
  }
  if (hint === "current") {
    return { volatility: "current", ttlSeconds: settings.cache.ttlCurrentSeconds };
  }
  if (hint === "evergreen") {
    return { volatility: "evergreen", ttlSeconds: settings.cache.ttlEvergreenSeconds };
  }

  if (LIVE_VOLATILITY_RE.test(query)) {
    return { volatility: "live", ttlSeconds: settings.cache.ttlLiveSeconds };
  }
  if (CURRENT_VOLATILITY_RE.test(query)) {
    return { volatility: "current", ttlSeconds: settings.cache.ttlCurrentSeconds };
  }
  return { volatility: "evergreen", ttlSeconds: settings.cache.ttlEvergreenSeconds };
}

function isPhraseOrFieldConstraintToken(token: string): boolean {
  return (
    token.startsWith("phrase:") ||
    token.startsWith("phrase_not:") ||
    token.startsWith("phrase_req:") ||
    token.startsWith("op:")
  );
}

function isSyntheticPhraseOrOpShadowToken(token: string): boolean {
  return (
    token.startsWith("not_phrase:") ||
    token.startsWith("req_phrase:") ||
    token.startsWith("not_op:") ||
    token.startsWith("req_op:")
  );
}

function extractDirectionalRelations(tokens: string[]): string[] {
  const relations: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!DIRECTIONAL_OPERATORS.has(tok)) continue;
    let prev = "^";
    for (let p = i - 1; p >= 0; p--) {
      if (
        !DIRECTIONAL_OPERATORS.has(tokens[p]) &&
        !tokens[p].startsWith("op:") &&
        !isSyntheticPhraseOrOpShadowToken(tokens[p])
      ) {
        prev = tokens[p];
        break;
      }
    }
    let next = "$";
    for (let n = i + 1; n < tokens.length; n++) {
      if (
        !DIRECTIONAL_OPERATORS.has(tokens[n]) &&
        !tokens[n].startsWith("op:") &&
        !isSyntheticPhraseOrOpShadowToken(tokens[n])
      ) {
        next = tokens[n];
        break;
      }
    }
    relations.push(`${prev}>${tok}>${next}`);
  }
  return relations;
}

function buildAdjacentBigrams(contentTokens: string[]): Set<string> {
  const bigrams = new Set<string>();
  for (let i = 0; i + 1 < contentTokens.length; i++) {
    bigrams.add(`${contentTokens[i]}:${contentTokens[i + 1]}`);
  }
  return bigrams;
}

/**
 * Order-, quote-, comparison-, and direction-sensitive paraphrase similarity check:
 * 1. Quoted phrases (`"..."`, `-"..."`, `+"..."`) and field operators (`site:...`, `-site:...`)
 *    must match identically, so quoted exclusions never match quoted inclusions or unquoted queries.
 * 2. Numeric/version tokens must match identically (`5.8` never hits `5.9`).
 * 3. Directional and comparison operators (`to`, `from`, `gt`, `lt`, `gte`, `lte`, `eq`, `neq`, etc.)
 *    must bind identical ordered operands.
 * 4. Multi-token queries require adjacent bigram overlap so reversed word order is rejected.
 */
export function computeParaphraseSimilarity(tokensA: string[], tokensB: string[]): number {
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  // Guard 1: Quoted phrase constraints (including `-"..."` / `+"..."` polarity) and field operators must match identically
  const phrasesA = tokensA.filter(isPhraseOrFieldConstraintToken).join("|");
  const phrasesB = tokensB.filter(isPhraseOrFieldConstraintToken).join("|");
  if (phrasesA !== phrasesB) return 0;

  const plainA = tokensA.filter((t) => !isPhraseOrFieldConstraintToken(t));
  const plainB = tokensB.filter((t) => !isPhraseOrFieldConstraintToken(t));

  // Guard 2: All non-quoted numeric/version and unit/currency/symbol constraint tokens (`G12`) must match identically
  const isNumericOrUnitConstraint = (t: string): boolean =>
    !isSyntheticPhraseOrOpShadowToken(t) &&
    (/\p{N}/u.test(t) ||
      t.startsWith("unit_") ||
      t.startsWith("not_unit_") ||
      t.startsWith("req_unit_"));
  const numsA = plainA.filter(isNumericOrUnitConstraint).sort().join("|");
  const numsB = plainB.filter(isNumericOrUnitConstraint).sort().join("|");
  if (numsA !== numsB) return 0;

  // Guard 2b: Standalone single-letter identifiers (`vitamin B` vs `vitamin D`, `vitamin A` vs `vitamin B`, `C` vs `R`) must match identically
  const letterIdsA = plainA
    .filter((t) => t.startsWith("id:"))
    .sort()
    .join("|");
  const letterIdsB = plainB
    .filter((t) => t.startsWith("id:"))
    .sort()
    .join("|");
  if (letterIdsA !== letterIdsB) return 0;

  // Guard 3: Directional prepositions and comparison operators must bind identical ordered operands
  const dirA = extractDirectionalRelations(tokensA);
  const dirB = extractDirectionalRelations(tokensB);
  if (dirA.length > 0 || dirB.length > 0) {
    if (dirA.join("|") !== dirB.join("|")) return 0;
  }

  // Guard 4: Ordered negated terms (`not_foo`, `not_phrase:...` from `-foo`, `-"foo"`, `non-foo`, or natural-language negation) must match identically
  const negA = plainA.filter((t) => t.startsWith("not_")).join("|");
  const negB = plainB.filter((t) => t.startsWith("not_")).join("|");
  if (negA !== negB) return 0;

  // Guard 5: Boolean & proximity operators (`AND`, `OR`, `XOR`, `NEAR`, `NEAR/N`, `AROUND(N)`, `&&`, `||`, `+term`)
  // and parenthesized grouping `(...)` must preserve their exact logical operator sequence, distance, and grouped structure
  const isBoolToken = (t: string): boolean =>
    isBooleanOrProximityToken(t) || t.startsWith("req_");
  const hasBoolA = plainA.some(isBoolToken);
  const hasBoolB = plainB.some(isBoolToken);
  if (hasBoolA || hasBoolB) {
    if (tokensA.join("|") !== tokensB.join("|")) {
      return 0;
    }
  }

  const contentA = plainA.filter(
    (t) =>
      !DIRECTIONAL_OPERATORS.has(t) &&
      !isBooleanOrProximityToken(t) &&
      !t.startsWith("not_") &&
      !isSyntheticPhraseOrOpShadowToken(t)
  );
  const contentB = plainB.filter(
    (t) =>
      !DIRECTIONAL_OPERATORS.has(t) &&
      !isBooleanOrProximityToken(t) &&
      !t.startsWith("not_") &&
      !isSyntheticPhraseOrOpShadowToken(t)
  );
  if (contentA.length === 0 && contentB.length === 0) {
    return phrasesA || negA || hasBoolA ? 1 : 0;
  }
  if (contentA.length === 0 || contentB.length === 0) {
    return 0;
  }

  const setA = new Set(contentA);
  const setB = new Set(contentB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  const unigramJaccard = union > 0 ? intersection / union : 0;
  if (unigramJaccard === 0) return 0;

  // Guard 6: Order sensitivity — 2-token queries must preserve order; 3+ token queries require bigram overlap
  if (contentA.length === 2 && contentB.length === 2) {
    if (contentA[0] !== contentB[0] || contentA[1] !== contentB[1]) {
      return 0;
    }
  } else if (Math.min(contentA.length, contentB.length) >= 3) {
    const bigramsA = buildAdjacentBigrams(contentA);
    const bigramsB = buildAdjacentBigrams(contentB);
    let sharedBigrams = 0;
    for (const bg of bigramsA) {
      if (bigramsB.has(bg)) sharedBigrams += 1;
    }
    const bigramDice =
      bigramsA.size + bigramsB.size > 0
        ? (2 * sharedBigrams) / (bigramsA.size + bigramsB.size)
        : 0;
    if (bigramDice < 0.4) {
      return 0;
    }
  }

  return unigramJaccard;
}

/**
 * Extracts an ordered token signature preserving quoted phrases (`"..."`, `-"..."`, `+"..."`),
 * field operators (`site:...`, `-site:...`), directional prepositions, symbolic comparison operators,
 * search-operator negations (`-term`, `-"phrase"`), and natural-language negations (`not`, `without`, `never`, `don't`, `non-...`).
 */
export function extractQuerySignatureTokens(query: string): string[] {
  const { placeholderQuery, quoteSlugs, fieldOpValues } =
    tokenizeQuotesAndFieldOperators(query);

  const withOps = normalizeSymbolicOperatorsForSignature(placeholderQuery)
    .replace(/[^\p{L}\p{N}\s_+#.-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:how|ways?)\s+to\s+/i, "");

  const rawWords = withOps.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let pendingNegation = false;

  const lookupQuoteSlug = (tok: string): string | undefined => {
    const m = tok.match(/^qphrase_(\d+)$/);
    return m ? quoteSlugs[Number(m[1])] : undefined;
  };

  const lookupFieldOp = (tok: string): string | undefined => {
    const m = tok.match(/^fieldop_(\d+)$/);
    return m ? fieldOpValues[Number(m[1])] : undefined;
  };

  for (const word of rawWords) {
    const plainQuote = lookupQuoteSlug(word);
    if (plainQuote !== undefined) {
      if (pendingNegation) {
        out.push(`phrase_not:${plainQuote}`, `not_phrase:${plainQuote}`);
        pendingNegation = false;
      } else {
        out.push(`phrase:${plainQuote}`);
      }
      continue;
    }

    const plainFieldOp = lookupFieldOp(word);
    if (plainFieldOp !== undefined) {
      if (pendingNegation) {
        out.push(`op:-${plainFieldOp}`, `not_op:${plainFieldOp}`);
        pendingNegation = false;
      } else {
        out.push(`op:${plainFieldOp}`);
      }
      continue;
    }

    if (NATURAL_NEGATION_WORDS.has(word)) {
      if (pendingNegation) {
        out.push("not_not");
      }
      pendingNegation = true;
      continue;
    }

    if (word.startsWith("not_")) {
      const innerRaw = word.slice(4);
      const negatedQuote = lookupQuoteSlug(innerRaw);
      if (negatedQuote !== undefined) {
        if (pendingNegation) {
          out.push("not_not");
          pendingNegation = false;
        }
        out.push(`phrase_not:${negatedQuote}`, `not_phrase:${negatedQuote}`);
        continue;
      }
      const negatedFieldOp = lookupFieldOp(innerRaw);
      if (negatedFieldOp !== undefined) {
        if (pendingNegation) {
          out.push("not_not");
          pendingNegation = false;
        }
        out.push(`op:-${negatedFieldOp}`, `not_op:${negatedFieldOp}`);
        continue;
      }
      const cleanedNeg = innerRaw.replace(/^[._-]+|[._-]+$/g, "");
      if (cleanedNeg === "letter_id_a" || /^[a-z]$/i.test(cleanedNeg)) {
        const letter = cleanedNeg === "letter_id_a" ? "a" : cleanedNeg.toLowerCase();
        if (pendingNegation) {
          out.push("not_not");
          pendingNegation = false;
        }
        out.push(`not_id:${letter}`);
        continue;
      }
      if (cleanedNeg.startsWith("unit_")) {
        if (pendingNegation) {
          out.push("not_not");
          pendingNegation = false;
        }
        out.push(`not_${cleanedNeg}`);
        continue;
      }
      const innerStem = tokenizeForBm25(innerRaw)[0] ?? stemToken(innerRaw);
      if (pendingNegation) {
        out.push("not_not");
        pendingNegation = false;
      }
      out.push(`not_${innerStem || innerRaw}`);
      continue;
    }

    if (word.startsWith("req_")) {
      const innerRaw = word.slice(4);
      const requiredQuote = lookupQuoteSlug(innerRaw);
      if (requiredQuote !== undefined) {
        if (pendingNegation) {
          out.push(`phrase_not:${requiredQuote}`, `not_phrase:${requiredQuote}`);
          pendingNegation = false;
        } else {
          out.push(`phrase_req:${requiredQuote}`, `req_phrase:${requiredQuote}`);
        }
        continue;
      }
      const requiredFieldOp = lookupFieldOp(innerRaw);
      if (requiredFieldOp !== undefined) {
        if (pendingNegation) {
          out.push(`op:-${requiredFieldOp}`, `not_op:${requiredFieldOp}`);
          pendingNegation = false;
        } else {
          out.push(`op:+${requiredFieldOp}`, `req_op:${requiredFieldOp}`);
        }
        continue;
      }
      const cleanedReq = innerRaw.replace(/^[._-]+|[._-]+$/g, "");
      if (cleanedReq === "letter_id_a" || /^[a-z]$/i.test(cleanedReq)) {
        const letter = cleanedReq === "letter_id_a" ? "a" : cleanedReq.toLowerCase();
        if (pendingNegation) {
          out.push(`not_id:${letter}`);
          pendingNegation = false;
        } else {
          out.push(`req_id:${letter}`, `id:${letter}`);
        }
        continue;
      }
      if (cleanedReq.startsWith("unit_")) {
        if (pendingNegation) {
          out.push(`not_${cleanedReq}`);
          pendingNegation = false;
        } else {
          out.push(`req_${cleanedReq}`);
        }
        continue;
      }
      const innerStem = tokenizeForBm25(innerRaw)[0] ?? stemToken(innerRaw);
      if (pendingNegation) {
        out.push(`not_${innerStem || innerRaw}`);
        pendingNegation = false;
      }
      out.push(`req_${innerStem || innerRaw}`);
      continue;
    }

    if (isBooleanOrProximityToken(word)) {
      if (pendingNegation) {
        out.push(`not_${word}`);
        pendingNegation = false;
      }
      out.push(word);
      continue;
    }

    if (DIRECTIONAL_OPERATORS.has(word)) {
      if (pendingNegation) {
        out.push(`not_${word}`);
        pendingNegation = false;
      }
      out.push(word);
      continue;
    }

    if (/^\d+(?:\.\d+)?$/.test(word) || word.startsWith("unit_")) {
      if (pendingNegation) {
        out.push(`not_${word}`);
        pendingNegation = false;
      }
      out.push(word);
      continue;
    }

    if (word === "letter_id_a") {
      if (pendingNegation) {
        out.push("not_id:a");
        pendingNegation = false;
      } else {
        out.push("id:a");
      }
      continue;
    }

    const cleanedSingleLetter = word.replace(/^[._-]+|[._-]+$/g, "");
    if (
      /^[b-z]$/i.test(cleanedSingleLetter) ||
      (/^\p{L}$/u.test(cleanedSingleLetter) &&
        cleanedSingleLetter.toLowerCase() !== "a" &&
        !/^[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]$/u.test(
          cleanedSingleLetter
        ))
    ) {
      const idTok = `id:${cleanedSingleLetter.toLowerCase()}`;
      if (pendingNegation) {
        out.push(`not_${idTok}`);
        pendingNegation = false;
      } else if (out[out.length - 1] !== idTok) {
        out.push(idTok);
      }
      continue;
    }

    const subTokens = tokenizeForBm25(word);
    for (const st of subTokens) {
      const stemmed = stemToken(st);
      if (pendingNegation) {
        out.push(`not_${stemmed}`);
        pendingNegation = false;
      }
      if (out[out.length - 1] !== stemmed) {
        out.push(stemmed);
      }
    }
  }

  if (pendingNegation) {
    out.push("not_$");
  }

  return out;
}
