import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import env from "@/config/env";
import { AppError } from "@/utils/error";
import { parseMenuText, runOcr } from "./ocr";

describe("parseMenuText", () => {
  test("parses category headers, names and prices", () => {
    const items = parseMenuText(`STARTERS
Chicken Momo .... 250
Veg Momos - Rs 200
MAIN COURSE
Chicken Curry  420
Buffalo Wings  380`);
    expect(items).toHaveLength(4);
    expect(items[0]).toEqual(
      expect.objectContaining({ name: "Chicken Momo", price: 250, category: "Starters" }),
    );
    expect(items[1]).toEqual(expect.objectContaining({ name: "Veg Momos", price: 200 }));
    expect(items[2]).toEqual(
      expect.objectContaining({ name: "Chicken Curry", price: 420, category: "Main Course" }),
    );
    expect(items[3]).toEqual(expect.objectContaining({ name: "Buffalo Wings", price: 380 }));
  });

  test("attaches following line as description", () => {
    const items = parseMenuText(`DESSERTS
Gulab Jamun  180
Two pieces served hot`);
    expect(items).toHaveLength(1);
    expect(items[0]?.description).toBe("Two pieces served hot");
  });

  test("tolerates OCR confusions and currency marks", () => {
    const items = parseMenuText(`Drinks
Lassi  NPR 25O
Milk Tea ₹120
Coffee Rs. 150/-`);
    expect(items.map((i) => i.price)).toEqual([250, 120, 150]);
  });

  test("ignores lines without prices", () => {
    const items = parseMenuText(`Welcome to Hotel
Chicken Momo 250`);
    expect(items).toHaveLength(1);
    expect(items[0]?.name).toBe("Chicken Momo");
  });

  test("handles custom Title-Case and decorative categories", () => {
    const items = parseMenuText(`From Our Kitchen
Chicken Momo 250
--- MOMO ITEMS ---
Veg Momo 200
Cold Drinks:
Lassi 150
★ Desserts ★
Gulab Jamun 180`);
    expect(items.map((i) => [i.name, i.category])).toEqual([
      ["Chicken Momo", "From Our Kitchen"],
      ["Veg Momo", "Momo Items"],
      ["Lassi", "Cold Drinks"],
      ["Gulab Jamun", "Desserts"],
    ]);
  });

  test("does not turn the hotel banner into a category", () => {
    const items = parseMenuText(`Hotel Muktinath
Welcome to Hotel
Chicken Momo 250
MAIN COURSE
Chicken Curry 420`);
    expect(items[0]?.category).toBe("Uncategorized");
    expect(items[1]?.category).toBe("Main Course");
  });

  test("splits side-by-side items on the same line", () => {
    const items = parseMenuText(`Special Pasta $2 Spicy Burger $2 Special Pizza $2
Small Pasta $3 Small Burger $3 Small Pizza $3`);
    expect(items.map((i) => [i.name, i.price])).toEqual([
      ["Special Pasta", 2],
      ["Spicy Burger", 2],
      ["Special Pizza", 2],
      ["Small Pasta", 3],
      ["Small Burger", 3],
      ["Small Pizza", 3],
    ]);
  });

  test("splits bare multi-prices on the same line", () => {
    const items = parseMenuText(`Chicken Momo 250 Veg Momo 200`);
    expect(items.map((i) => [i.name, i.price])).toEqual([
      ["Chicken Momo", 250],
      ["Veg Momo", 200],
    ]);
  });

  test("ignores OCR gibberish lines as categories (first-element bug)", () => {
    const items = parseMenuText(`Zr Ci छा
FF छ
Special Pasta $2 Spicy Burger $2
Small Pasta $3`);
    expect(items.map((i) => [i.name, i.category])).toEqual([
      ["Special Pasta", "Uncategorized"],
      ["Spicy Burger", "Uncategorized"],
      ["Small Pasta", "Uncategorized"],
    ]);
  });

  test("keeps prose descriptions as descriptions, not categories", () => {
    const items = parseMenuText(`DESSERTS
Gulab Jamun 180
Two pieces served hot
Chicken Momo 250`);
    expect(items[0]?.description).toBe("Two pieces served hot");
    expect(items).toHaveLength(2);
  });
});

const SAMPLE_IMAGE_B64 = Buffer.from("fake-menu-image").toString("base64");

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

describe("runOcr", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    GOOGLE_VISION_API_KEY: env.GOOGLE_VISION_API_KEY,
    GOOGLE_VISION_TIMEOUT_MS: env.GOOGLE_VISION_TIMEOUT_MS,
    TYPESAFE_API_KEY: env.TYPESAFE_API_KEY,
    JEV_TIMEOUT_MS: env.JEV_TIMEOUT_MS,
    JEV_BATCH_SIZE: env.JEV_BATCH_SIZE,
    JEV_CONCURRENCY: env.JEV_CONCURRENCY,
  };

  beforeEach(() => {
    env.GOOGLE_VISION_API_KEY = "test-vision-key";
    env.TYPESAFE_API_KEY = "test-jev-key";
    env.GOOGLE_VISION_TIMEOUT_MS = 2000;
    env.JEV_TIMEOUT_MS = 2000;
    env.JEV_BATCH_SIZE = 8;
    env.JEV_CONCURRENCY = 4;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.assign(env, originalEnv);
  });

  test("starts checkMenuImage concurrently with Google Vision before OCR completes", async () => {
    const events: string[] = [];
    const signals: Array<AbortSignal | null | undefined> = [];
    let releaseVision!: () => void;
    const visionGateBarrier = new Promise<void>((resolve) => {
      releaseVision = resolve;
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal);
      const url = String(input);
      if (url.includes("vision.googleapis.com")) {
        events.push("vision:start");
        // Only resolve Vision AFTER checkMenuImage has started; a sequential
        // implementation waiting on Vision before calling checkMenuImage will time out.
        await Promise.race([
          visionGateBarrier,
          new Promise((_, reject) => setTimeout(() => reject(new Error("gate did not start concurrently")), 300)),
        ]);
        events.push("vision:end");
        return new Response(
          JSON.stringify({
            responses: [{ textAnnotations: [{ description: "STARTERS\nChicken Momo 250\nLassi 150" }] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.questions?.isMenu) {
        events.push("gate:start");
        releaseVision();
        events.push("gate:end");
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: {
              isMenu: { type: "noul", noul: 0.96 },
              hasPrices: { type: "noul", noul: 0.91 },
              menuBox: { type: "box", box: { top: 0.1, bottom: 0.9, left: 0.1, right: 0.9 } },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            category_0: { type: "choice", choice: "momo_dumplings", confidence: 0.92 },
            isVeg_0: { type: "noul", noul: 0.1 },
            category_1: { type: "choice", choice: "drinks", confidence: 0.95 },
            isVeg_1: { type: "noul", noul: 0.95 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await runOcr(SAMPLE_IMAGE_B64);

    expect(events.indexOf("gate:start")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("vision:start")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("gate:start")).toBeLessThan(events.indexOf("vision:end"));
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(result.engine).toBe("google-vision");
    expect(result.gate.isMenu).toBe(true);
    expect(result.gate.skipped).toBe(false);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toEqual(
      expect.objectContaining({ name: "Chicken Momo", category: "Momo & Dumplings", isVeg: false }),
    );
    expect(result.items[1]).toEqual(
      expect.objectContaining({ name: "Lassi", category: "Drinks", isVeg: true }),
    );
  });

  test("aborts in-flight Google Vision immediately when checkMenuImage returns isMenu: false", async () => {
    let visionSignal: AbortSignal | null | undefined;
    let visionAborted = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("vision.googleapis.com")) {
        visionSignal = init?.signal;
        init?.signal?.addEventListener("abort", () => {
          visionAborted = true;
        });
        return hangUntilAborted(init?.signal);
      }

      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            isMenu: { type: "noul", noul: 0.12 },
            hasPrices: { type: "noul", noul: 0.05 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    let caught: unknown;
    try {
      await runOcr(SAMPLE_IMAGE_B64);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).status).toBe(422);
    expect((caught as AppError).message).toBe("This doesn't look like a menu photo");
    expect(visionSignal).toBeInstanceOf(AbortSignal);
    expect(visionSignal?.aborted).toBe(true);
    expect(visionAborted).toBe(true);
  });

  test("fails open on gate timeout and still returns OCR result", async () => {
    env.JEV_TIMEOUT_MS = 40;
    env.GOOGLE_VISION_TIMEOUT_MS = 1000;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("vision.googleapis.com")) {
        return new Response(
          JSON.stringify({
            responses: [{ textAnnotations: [{ description: "Drinks\nLassi 150" }] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Hang both gate and classification calls so they hit JEV_TIMEOUT_MS and fail open.
      return hangUntilAborted(init?.signal);
    }) as typeof fetch;

    const started = performance.now();
    const result = await runOcr(SAMPLE_IMAGE_B64);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(500);
    expect(result.gate).toEqual({
      isMenu: true,
      hasPrices: true,
      box: null,
      menuScore: null,
      skipped: true,
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toEqual(
      expect.objectContaining({ name: "Lassi", price: 150, category: "Drinks" }),
    );
  });

  test("throws 503 AppError when Google Vision times out", async () => {
    env.GOOGLE_VISION_TIMEOUT_MS = 40;
    env.JEV_TIMEOUT_MS = 1000;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("vision.googleapis.com")) {
        return hangUntilAborted(init?.signal);
      }
      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            isMenu: { type: "noul", noul: 0.95 },
            hasPrices: { type: "noul", noul: 0.9 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const started = performance.now();
    let caught: unknown;
    try {
      await runOcr(SAMPLE_IMAGE_B64);
    } catch (err) {
      caught = err;
    }
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(500);
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).status).toBe(503);
    expect((caught as AppError).code).toBe("SERVICE_UNAVAILABLE");
  });
});
