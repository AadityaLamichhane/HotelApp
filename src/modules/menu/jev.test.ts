import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import env from "@/config/env";
import {
  CANONICAL_CATEGORIES,
  checkMenuImage,
  classifyItemsWithJev,
  classifyItemWithJev,
} from "./jev";
import type { OcrItem } from "./ocr";

const item = (name: string, category = "Uncategorized"): OcrItem => ({
  name,
  price: 250,
  category,
  description: null,
  confidence: null,
  isVeg: null,
});

describe("classifyItemsWithJev", () => {
  test("fails open or classifies via Jev (never throws)", async () => {
    const items = [item("Chicken Momo"), item("Lassi", "Cold Drinks")];
    const out = await classifyItemsWithJev(items);
    expect(out).toHaveLength(2);
    expect(out[0]?.name).toBe("Chicken Momo");
    // With a key the category may be canonicalized; without it stays as-is.
    expect(typeof out[0]?.category).toBe("string");
  });

  test("canonical taxonomy exists", () => {
    expect(Object.keys(CANONICAL_CATEGORIES).length).toBeGreaterThan(5);
    expect(CANONICAL_CATEGORIES.Drinks).toBeDefined();
  });
});

const hangUntilAborted = (signal?: AbortSignal | null): Promise<Response> =>
  new Promise((_resolve, reject) => {
    const onAbort = () => {
      const reason = signal?.reason;
      reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });

describe("classifyItemsWithJev batching, concurrency & timeouts", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    TYPESAFE_API_KEY: env.TYPESAFE_API_KEY,
    JEV_MODEL: env.JEV_MODEL,
    JEV_TIMEOUT_MS: env.JEV_TIMEOUT_MS,
    JEV_BATCH_SIZE: env.JEV_BATCH_SIZE,
    JEV_CONCURRENCY: env.JEV_CONCURRENCY,
  };

  beforeEach(() => {
    env.TYPESAFE_API_KEY = "test-jev-key";
    env.JEV_MODEL = "jev-latest";
    env.JEV_TIMEOUT_MS = 2000;
    env.JEV_BATCH_SIZE = 8;
    env.JEV_CONCURRENCY = 4;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.assign(env, originalEnv);
  });

  test("batches N items into ceil(N / batchSize) requests, preserves order, and matches single-item mapping", async () => {
    const items = Array.from({ length: 50 }, (_, idx) =>
      item(`Dish ${idx}`, idx % 2 === 0 ? "Uncategorized" : "From Our Kitchen"),
    );
    let batchRequests = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(String(init?.body ?? "{}"));

      if (Array.isArray(body.state?.items)) {
        batchRequests++;
        const answers: Record<string, unknown> = {};
        for (const entry of body.state.items as Array<{ index: number; name: string }>) {
          const dishNum = Number(entry.name.replace("Dish ", ""));
          answers[`category_${entry.index}`] = {
            type: "choice",
            choice: dishNum % 3 === 0 ? "drinks" : dishNum % 3 === 1 ? "momo_dumplings" : "uncategorized",
            confidence: dishNum % 5 === 0 ? 0.4 : 0.85,
          };
          answers[`isVeg_${entry.index}`] = {
            type: "noul",
            noul: dishNum % 2 === 0 ? 0.9 : 0.2,
          };
        }
        return new Response(JSON.stringify({ model: "jev-latest", answers }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Single-item call for equivalence check
      const dishNum = Number(String(body.state?.name ?? "").replace("Dish ", ""));
      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            category: {
              type: "choice",
              choice: dishNum % 3 === 0 ? "drinks" : dishNum % 3 === 1 ? "momo_dumplings" : "uncategorized",
              confidence: dishNum % 5 === 0 ? 0.4 : 0.85,
            },
            isVeg: {
              type: "noul",
              noul: dishNum % 2 === 0 ? 0.9 : 0.2,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const batched = await classifyItemsWithJev(items);
    expect(batchRequests).toBe(Math.ceil(50 / 8));
    expect(batched).toHaveLength(50);

    // Compare representative items against single-item classifyItemWithJev
    for (const checkIdx of [0, 1, 2, 5, 10, 25, 49]) {
      const single = await classifyItemWithJev(items[checkIdx]!);
      expect(batched[checkIdx]).toEqual(single);
    }
  });

  test("preserves category override rules (confidence >= 0.5 and valid non-Uncategorized mapping)", async () => {
    const items = [
      item("Lassi", "Cold Drinks"),
      item("Mystery Dish", "From Our Kitchen"),
      item("Low Confidence Soup", "Soups"),
      item("Unknown Key Dish", "Chef Special"),
    ];

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            category_0: { type: "choice", choice: "drinks", confidence: 0.9 },
            isVeg_0: { type: "noul", noul: 0.95 },
            category_1: { type: "choice", choice: "uncategorized", confidence: 0.8 },
            isVeg_1: { type: "noul", noul: 0.2 },
            category_2: { type: "choice", choice: "soup_salad", confidence: 0.49 },
            isVeg_2: { type: "noul", noul: 0.6 },
            category_3: { type: "choice", choice: "nonexistent_category", confidence: 0.99 },
            isVeg_3: { type: "noul", noul: 0.1 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    const out = await classifyItemsWithJev(items);
    expect(out[0]).toEqual(expect.objectContaining({ category: "Drinks", isVeg: true, confidence: 0.9 }));
    expect(out[1]).toEqual(expect.objectContaining({ category: "From Our Kitchen", isVeg: false, confidence: 0.8 }));
    expect(out[2]).toEqual(expect.objectContaining({ category: "Soups", isVeg: true, confidence: 0.49 }));
    expect(out[3]).toEqual(expect.objectContaining({ category: "Chef Special", isVeg: false, confidence: 0.99 }));
  });

  test("bounds concurrent batch workers to configured concurrency", async () => {
    env.JEV_BATCH_SIZE = 2;
    env.JEV_CONCURRENCY = 4;
    const items = Array.from({ length: 20 }, (_, i) => item(`Item ${i}`));

    let inFlight = 0;
    let maxInFlight = 0;
    let totalCalls = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      totalCalls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight--;
      const body = JSON.parse(String(init?.body ?? "{}"));
      const answers: Record<string, unknown> = {};
      for (const entry of body.state.items as Array<{ index: number }>) {
        answers[`category_${entry.index}`] = { type: "choice", choice: "starters", confidence: 0.8 };
        answers[`isVeg_${entry.index}`] = { type: "noul", noul: 0.7 };
      }
      return new Response(JSON.stringify({ model: "jev-latest", answers }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const out = await classifyItemsWithJev(items);
    expect(out).toHaveLength(20);
    expect(totalCalls).toBe(10);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  test("fails open per failed batch and per missing/malformed answer key", async () => {
    env.JEV_BATCH_SIZE = 5;
    env.JEV_CONCURRENCY = 2;
    const items = Array.from({ length: 10 }, (_, i) => item(`Item ${i}`, `Cat ${i}`));

    let callNum = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const firstName = body.state.items[0]?.name as string;
      callNum++;

      if (firstName === "Item 0") {
        return new Response("upstream error", { status: 500 });
      }

      // Batch 2 (items 5..9): item 6 missing keys, item 7 malformed keys
      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            category_0: { type: "choice", choice: "drinks", confidence: 0.9 },
            isVeg_0: { type: "noul", noul: 0.9 },
            // index 1 (Item 6) omitted intentionally
            category_2: null,
            isVeg_2: { type: "noul", noul: "bad" },
            category_3: { type: "choice", choice: "desserts", confidence: 0.85 },
            isVeg_3: { type: "noul", noul: 0.8 },
            category_4: { type: "choice", choice: "starters", confidence: 0.75 },
            isVeg_4: { type: "noul", noul: 0.1 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const out = await classifyItemsWithJev(items);
    expect(callNum).toBe(2);
    expect(out).toHaveLength(10);

    // Batch 1 failed -> original parsed items preserved in order
    for (let i = 0; i < 5; i++) {
      expect(out[i]).toEqual(items[i]);
    }
    // Batch 2 healthy items classified, missing/malformed items failed open
    expect(out[5]).toEqual(expect.objectContaining({ name: "Item 5", category: "Drinks", isVeg: true }));
    expect(out[6]).toEqual(items[6]);
    expect(out[7]).toEqual(items[7]);
    expect(out[8]).toEqual(expect.objectContaining({ name: "Item 8", category: "Desserts", isVeg: true }));
    expect(out[9]).toEqual(expect.objectContaining({ name: "Item 9", category: "Starters", isVeg: false }));
  });

  test("fails open within timeout budget when Jev hangs on batch or gate calls", async () => {
    env.JEV_TIMEOUT_MS = 40;
    const items = [item("Chicken Momo", "Starters"), item("Lassi", "Drinks")];

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return hangUntilAborted(init?.signal);
    }) as typeof fetch;

    const started = performance.now();
    const [classified, gate] = await Promise.all([
      classifyItemsWithJev(items),
      checkMenuImage(Buffer.from("fake-image").toString("base64")),
    ]);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(500);
    expect(classified).toEqual(items);
    expect(gate).toEqual({
      isMenu: true,
      hasPrices: true,
      box: null,
      menuScore: null,
      skipped: true,
    });
  });

  test("classifyItemWithJev passes AbortSignal timeout and aborts when upstream hangs", async () => {
    env.JEV_TIMEOUT_MS = 40;
    let sawSignal = false;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sawSignal = init?.signal instanceof AbortSignal;
      return hangUntilAborted(init?.signal);
    }) as typeof fetch;

    const started = performance.now();
    await expect(classifyItemWithJev(item("Chicken Momo"))).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(500);
    expect(sawSignal).toBe(true);
  });
});
