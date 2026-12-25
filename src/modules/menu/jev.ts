import env from "@/config/env";
import type { OcrItem } from "./ocr";

const DEFAULT_CATEGORY = "Uncategorized";
const DEFAULT_JEV_TIMEOUT_MS = 10000;
const DEFAULT_JEV_BATCH_SIZE = 8;
const DEFAULT_JEV_CONCURRENCY = 4;

// Canonical taxonomy so headings like "From Our Kitchen" / "MOMO ITEMS"
// collapse into one clean group in the UI.
export const CANONICAL_CATEGORIES: Record<string, string> = {
  Starters: "Small appetizers and snacks to start a meal (momo as snack, wings, fries)",
  "Momo & Dumplings": "Momo, dumplings, dim sum, wontons",
  "Soup & Salad": "Soups, salads, pickles",
  "Main Course": "Curries, thali, paneer, chicken/buff/mutton dishes, main dishes",
  "Rice & Breads": "Rice, fried rice, roti, naan, breads, sel roti",
  "Chinese & Noodles": "Chowmein, noodles, Chinese dishes",
  "Pizza & Pasta": "Pizza, pasta, spaghetti",
  "Burgers & Sandwiches": "Burgers, sandwiches, rolls",
  "BBQ & Grill": "BBQ, grill, kebab, tandoor",
  Drinks: "Tea, coffee, juices, lassi, shakes, soft drinks, beer",
  Desserts: "Sweets, desserts, gulab jamun, ice cream",
  Uncategorized: "Does not fit any of the other categories",
};

const normalizeCategoryKey = (key: string): string =>
  key.toLowerCase().replace(/[^a-z0-9]+/g, "_");

const CATEGORY_CRITERIA: Record<string, string> = Object.fromEntries(
  Object.entries(CANONICAL_CATEGORIES).map(([k, v]) => [normalizeCategoryKey(k), v]),
);

const CATEGORY_KEY_TO_DISPLAY: Record<string, string> = Object.fromEntries(
  Object.keys(CANONICAL_CATEGORIES).map((k) => [normalizeCategoryKey(k), k]),
);

type JevChoiceAnswer = {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities?: Record<string, number>;
};
type JevNoulAnswer = { type: "noul"; noul: number };
type JevResponse = {
  model: string;
  answers?: {
    category?: JevChoiceAnswer;
    isVeg?: JevNoulAnswer;
  };
  usage?: { input_tokens: number; output_tokens: number };
};
type JevBatchResponse = {
  model: string;
  answers?: Record<string, JevChoiceAnswer | JevNoulAnswer | undefined>;
  usage?: { input_tokens: number; output_tokens: number };
};

const getApiKey = (): string =>
  (env as Record<string, string>).TYPESAFE_API_KEY ??
  process.env.TYPESAFE_API_KEY ??
  "";

const getModel = (): string =>
  (env as Record<string, string>).JEV_MODEL ?? process.env.JEV_MODEL ?? "jev-latest";

const getPositiveIntConfig = (key: string, fallback: number): number => {
  const raw = (env as Record<string, unknown>)[key] ?? process.env[key];
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const getJevTimeoutMs = (): number =>
  getPositiveIntConfig("JEV_TIMEOUT_MS", DEFAULT_JEV_TIMEOUT_MS);

const getJevBatchSize = (): number =>
  getPositiveIntConfig("JEV_BATCH_SIZE", DEFAULT_JEV_BATCH_SIZE);

const getJevConcurrency = (): number =>
  getPositiveIntConfig("JEV_CONCURRENCY", DEFAULT_JEV_CONCURRENCY);

const applyJevClassification = (
  item: OcrItem,
  cat?: JevChoiceAnswer,
  veg?: JevNoulAnswer,
): OcrItem => {
  let category = item.category;
  const hasValidCat =
    cat !== undefined &&
    cat !== null &&
    typeof cat.choice === "string" &&
    typeof cat.confidence === "number";

  if (hasValidCat && cat.confidence >= 0.5) {
    const display = CATEGORY_KEY_TO_DISPLAY[cat.choice] ?? null;
    // Only override Uncategorized / low-quality headings; keep the
    // restaurant's own headings when Jev agrees or is unsure.
    if (display && display !== "Uncategorized") category = display;
    else if (item.category === DEFAULT_CATEGORY && display) category = display;
  }

  const hasValidVeg = veg !== undefined && veg !== null && typeof veg.noul === "number";
  const isVeg = hasValidVeg ? veg.noul >= 0.5 : item.isVeg;

  return {
    ...item,
    category,
    isVeg,
    confidence: hasValidCat ? cat.confidence : item.confidence,
  };
};

export const classifyItemWithJev = async (item: OcrItem): Promise<OcrItem> => {
  const apiKey = getApiKey();
  if (!apiKey) return item;

  const model = getModel();

  const res = await fetch("https://api.typesafe.ai/v1/systemone", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(getJevTimeoutMs()),
    body: JSON.stringify({
      model,
      state: {
        name: item.name,
        description: item.description ?? "",
        parsedCategory: item.category,
      },
      questions: {
        category: {
          type: "choice",
          instructions:
            "Which menu category does this dish belong to? Choose the best fit from the criteria. If unsure, choose Uncategorized.",
          criteria: CATEGORY_CRITERIA,
        },
        isVeg: {
          type: "noul",
          instructions: "Is this dish vegetarian (contains no meat, fish, egg, or chicken)?",
        },
      },
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Jev failed (${res.status}): ${body.slice(0, 300)}`);
  }

  const json = (await res.json()) as JevResponse;
  return applyJevClassification(item, json?.answers?.category, json?.answers?.isVeg);
};

const classifyBatchWithJev = async (batch: OcrItem[], apiKey: string): Promise<OcrItem[]> => {
  const model = getModel();
  const questions: Record<
    string,
    | { type: "choice"; instructions: string; criteria: Record<string, string> }
    | { type: "noul"; instructions: string }
  > = {};

  for (let i = 0; i < batch.length; i++) {
    const item = batch[i]!;
    questions[`category_${i}`] = {
      type: "choice",
      instructions: `Which menu category does item ${i} ("${item.name}") belong to? Choose the best fit from the criteria. If unsure, choose Uncategorized.`,
      criteria: CATEGORY_CRITERIA,
    };
    questions[`isVeg_${i}`] = {
      type: "noul",
      instructions: `Is item ${i} ("${item.name}") vegetarian (contains no meat, fish, egg, or chicken)?`,
    };
  }

  const res = await fetch("https://api.typesafe.ai/v1/systemone", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(getJevTimeoutMs()),
    body: JSON.stringify({
      model,
      state: {
        items: batch.map((item, index) => ({
          index,
          name: item.name,
          description: item.description ?? "",
          parsedCategory: item.category,
        })),
      },
      questions,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Jev batch failed (${res.status}): ${body.slice(0, 300)}`);
  }

  const json = (await res.json()) as JevBatchResponse | null;
  const answers = json && typeof json === "object" && json.answers && typeof json.answers === "object"
    ? json.answers
    : null;
  if (!answers) return batch;

  return batch.map((item, i) => {
    const cat = answers[`category_${i}`] as JevChoiceAnswer | undefined;
    const veg = answers[`isVeg_${i}`] as JevNoulAnswer | undefined;
    return applyJevClassification(item, cat, veg);
  });
};

export const classifyItemsWithJev = async (items: OcrItem[]): Promise<OcrItem[]> => {
  const apiKey = getApiKey();
  if (!apiKey || items.length === 0) return items;

  const batchSize = getJevBatchSize();
  const concurrency = getJevConcurrency();
  const batches: Array<{ startIndex: number; items: OcrItem[] }> = [];
  for (let startIndex = 0; startIndex < items.length; startIndex += batchSize) {
    batches.push({ startIndex, items: items.slice(startIndex, startIndex + batchSize) });
  }

  const out: OcrItem[] = new Array(items.length);
  let batchIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (batchIdx < batches.length) {
      const current = batches[batchIdx++]!;
      try {
        const classified = await classifyBatchWithJev(current.items, apiKey);
        for (let i = 0; i < current.items.length; i++) {
          out[current.startIndex + i] = classified[i] ?? current.items[i]!;
        }
      } catch (e) {
        // Fail open: keep the parser result for this batch. Jev is an
        // enhancement, not a hard dependency of the OCR route.
        console.warn("[jev] batch classify failed", e);
        for (let i = 0; i < current.items.length; i++) {
          out[current.startIndex + i] = current.items[i]!;
        }
      }
    }
  });
  await Promise.all(workers);
  return out;
};

export interface MenuGate {
  isMenu: boolean;
  hasPrices: boolean;
  box: { top: number; bottom: number; left: number; right: number } | null;
  menuScore: number | null;
  skipped: boolean;
}

// Gate check: given the photo, does it look like a menu with prices?
// Uses an image asset + a Noul question and a Box question (Jev Box is
// experimental; we never hard-block the scan — we return the gate for
// the UI and fail open to full-image OCR).
export const checkMenuImage = async (imageBase64: string): Promise<MenuGate> => {
  const apiKey = getApiKey();
  if (!apiKey) return { isMenu: true, hasPrices: true, box: null, menuScore: null, skipped: true };

  const clean = imageBase64.includes(",") ? imageBase64.split(",").pop()! : imageBase64;
  const model = getModel();

  try {
    const res = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "TypeSafe-Danger-Zone-Images": "true",
      },
      signal: AbortSignal.timeout(getJevTimeoutMs()),
      body: JSON.stringify({
        model,
        state: "Check if this is a menu photograph.",
        assets: {
          photo: { type: "image", format: "jpg", data_base64: clean },
        },
        questions: {
          isMenu: {
            type: "noul",
            instructions: "Is <photo> a menu photo?",
          },
          hasPrices: {
            type: "noul",
            instructions: "Does <photo> show prices next to dish names?",
          },
          menuBox: {
            type: "box",
            instructions: "Locate the large region covering the menu price list in <photo>",
          },
        },
      }),
    });
    if (!res.ok) throw new Error(`Jev gate failed (${res.status})`);

    const json = (await res.json()) as {
      answers?: {
        isMenu?: JevNoulAnswer;
        hasPrices?: JevNoulAnswer;
        menuBox?: { type: "box"; box?: { top: number; bottom: number; left: number; right: number } };
      };
    };
    const menuScore = json.answers?.isMenu?.noul ?? null;
    const hasPrices = (json.answers?.hasPrices?.noul ?? 0) >= 0.5;
    const box = json.answers?.menuBox?.box ?? null;
    return {
      isMenu: menuScore !== null && menuScore >= 0.5,
      hasPrices,
      box,
      menuScore,
      skipped: false,
    };
  } catch (e) {
    console.warn("[jev] gate check failed (fail open)", e);
    return { isMenu: true, hasPrices: true, box: null, menuScore: null, skipped: true };
  }
};

export default { classifyItemsWithJev, classifyItemWithJev, checkMenuImage };
