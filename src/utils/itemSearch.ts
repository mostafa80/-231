import { ReturnItem } from '../types';

export interface SearchMatchResult {
  item: ReturnItem;
  source: 'invoice' | 'master';
  matchReasons: ('barcode_ends_with' | 'barcode_contains' | 'price' | 'name' | 'category')[];
  invoiceQty?: number;
  highlightDigits?: string;
  score: number;
}

interface IndexedItem {
  item: ReturnItem;
  codeUpper: string;
  codeLower: string;
  itemDigits: string;
  normName: string;
  normCat: string;
  priceStr: string;
}

// WeakMap cache so each invoiceMap or masterCatalog is indexed ONCE instead of on every keystroke
const indexCache = new WeakMap<Record<string, ReturnItem>, IndexedItem[]>();

/**
 * Normalizes Arabic text for flexible matching:
 * - Unifies Alef shapes (أ, إ, آ -> ا)
 * - Unifies Taa Marbuta (ة -> ه)
 * - Unifies Yaa (ى -> ي)
 * - Strips diacritics / tashkeel
 */
export function normalizeArabic(text: string): string {
  if (!text) return '';
  return text
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/[ة]/g, 'ه')
    .replace(/[ى]/g, 'ي')
    .replace(/[\u064B-\u065F]/g, '')
    .trim();
}

function getIndexedItems(map: Record<string, ReturnItem> | undefined | null): IndexedItem[] {
  if (!map) return [];
  const cached = indexCache.get(map);
  if (cached) return cached;

  const values = Object.values(map);
  const indexed: IndexedItem[] = new Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const item = values[i];
    const code = item.code || '';
    const codeUpper = code.toUpperCase();
    indexed[i] = {
      item,
      codeUpper,
      codeLower: code.toLowerCase(),
      itemDigits: codeUpper.replace(/\D/g, ''),
      normName: normalizeArabic(item.itemName || ''),
      normCat: normalizeArabic(item.fullCategory || item.category || ''),
      priceStr: String(item.price || 0),
    };
  }
  indexCache.set(map, indexed);
  return indexed;
}

/**
 * High-speed multi-criteria search with WeakMap pre-indexing and absolute priority
 * for Active Invoice items first, followed by Master Catalog items.
 */
export function searchItemsWithPriority(
  query: string,
  invoiceMap: Record<string, ReturnItem> | undefined | null,
  masterCatalog: Record<string, ReturnItem> | undefined | null,
  limit: number = 25
): SearchMatchResult[] {
  const cleanQ = query.trim();
  if (!cleanQ || cleanQ.length < 1) return [];

  const lowerQ = cleanQ.toLowerCase();
  const normQ = normalizeArabic(cleanQ);
  const queryWords = normQ.split(/\s+/).filter(Boolean);
  const digitsOnly = cleanQ.replace(/\D/g, '');
  const isNumeric = !isNaN(Number(cleanQ)) && cleanQ.length > 0;
  const numericQ = isNumeric ? Number(cleanQ) : null;

  const invoiceIndexed = getIndexedItems(invoiceMap);
  const masterIndexed = getIndexedItems(masterCatalog);

  const invoiceResults: SearchMatchResult[] = [];
  const masterResults: SearchMatchResult[] = [];
  const seenCodes = new Set<string>();

  const evaluateIndexed = (entry: IndexedItem, source: 'invoice' | 'master'): SearchMatchResult | null => {
    const { item, codeLower, itemDigits, normName, normCat, priceStr } = entry;
    const reasons: ('barcode_ends_with' | 'barcode_contains' | 'price' | 'name' | 'category')[] = [];
    let score = source === 'invoice' ? (item.systemQty > 0 ? 5000 : 2500) : 0;

    // 1. Check exact, ends-with, or partial barcode
    if (codeLower === lowerQ || (digitsOnly.length >= 4 && itemDigits === digitsOnly)) {
      reasons.push('barcode_ends_with');
      score += 600;
    } else if (digitsOnly.length >= 2) {
      if (itemDigits.endsWith(digitsOnly) || codeLower.endsWith(lowerQ)) {
        reasons.push('barcode_ends_with');
        score += 350;
      } else if (itemDigits.includes(digitsOnly) || codeLower.includes(lowerQ)) {
        reasons.push('barcode_contains');
        score += 100;
      }
    } else if (codeLower.includes(lowerQ)) {
      reasons.push('barcode_contains');
      score += 120;
    }

    // 2. Check Selling Price
    if (isNumeric && numericQ !== null) {
      if (Math.abs((item.price || 0) - numericQ) < 0.01) {
        reasons.push('price');
        score += 280;
      } else if (priceStr.startsWith(cleanQ)) {
        reasons.push('price');
        score += 80;
      }
    }

    // 3. Check Product Name
    if (normName.includes(normQ)) {
      reasons.push('name');
      if (normName === normQ) {
        score += 450;
      } else if (normName.startsWith(normQ)) {
        score += 300;
      } else {
        score += 180;
      }
    } else if (queryWords.length > 1 && queryWords.every((w) => normName.includes(w) || codeLower.includes(w))) {
      reasons.push('name');
      score += 150;
    }

    // 4. Check Category / Subcategory
    if (normCat && normCat.includes(normQ)) {
      reasons.push('category');
      score += 50;
    }

    if (reasons.length === 0) return null;

    return {
      item,
      source,
      matchReasons: reasons,
      invoiceQty: source === 'invoice' ? item.systemQty : undefined,
      highlightDigits: digitsOnly.length >= 2 && reasons.includes('barcode_ends_with') ? digitsOnly : undefined,
      score,
    };
  };

  // 1. Process Invoice items first (Priority 1)
  for (let i = 0; i < invoiceIndexed.length; i++) {
    const entry = invoiceIndexed[i];
    if (!entry.codeUpper || seenCodes.has(entry.codeUpper)) continue;
    const isTrueInvoiceItem = (entry.item.systemQty || 0) > 0;
    const res = evaluateIndexed(entry, isTrueInvoiceItem ? 'invoice' : 'master');
    if (res) {
      seenCodes.add(entry.codeUpper);
      if (isTrueInvoiceItem) {
        invoiceResults.push(res);
      } else {
        masterResults.push(res);
      }
    }
  }

  // 2. Process Master items second (Priority 2)
  for (let i = 0; i < masterIndexed.length; i++) {
    const entry = masterIndexed[i];
    if (!entry.codeUpper || seenCodes.has(entry.codeUpper)) continue;
    const res = evaluateIndexed(entry, 'master');
    if (res) {
      seenCodes.add(entry.codeUpper);
      masterResults.push(res);
    }
  }

  invoiceResults.sort((a, b) => b.score - a.score);
  masterResults.sort((a, b) => b.score - a.score);

  const combined = [...invoiceResults, ...masterResults];
  return combined.slice(0, limit);
}
