import express from "express";
import path from "path";
import fs from "fs";
import os from "os";
import multer from "multer";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";

// Self-Healing Model Health Registry (tracks runtime availability & cooldowns per model)
interface ModelHealth {
  disabledForever?: boolean;
  disabledReason?: string;
  cooldownUntil?: number;
  stripThinking?: boolean;
  preferUnary?: boolean;
}

const modelHealthMap = new Map<string, ModelHealth>();

function getHealth(modelName: string): ModelHealth {
  if (!modelHealthMap.has(modelName)) {
    modelHealthMap.set(modelName, {});
  }
  return modelHealthMap.get(modelName)!;
}

type ErrorCategory =
  | "MODEL_NOT_FOUND"
  | "INVALID_CONFIG"
  | "PAYLOAD_TOO_LARGE"
  | "DAILY_QUOTA_EXHAUSTED"
  | "RATE_LIMIT_RPM"
  | "SERVER_OVERLOAD"
  | "STREAM_OR_NETWORK"
  | "AUTH_INVALID"
  | "EMPTY_OR_BLOCKED"
  | "UNKNOWN";

interface ErrorDiagnosis {
  category: ErrorCategory;
  rawMessage: string;
  userFriendlyNotice: string;
  shouldSwitchModelImmediately: boolean;
  disableModelForever: boolean;
  cooldownMs: number;
  waitBeforeRetryMs: number;
  stripThinkingConfig: boolean;
  switchToUnary: boolean;
  shouldSplitPayload: boolean;
  isFatalAuth: boolean;
}

function extractRawErrorText(err: any): string {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  const parts: string[] = [];
  if (err.message) parts.push(String(err.message));
  if (err.status) parts.push(String(err.status));
  if (err.code) parts.push(String(err.code));
  try {
    const serialized = JSON.stringify(err);
    if (serialized && serialized !== "{}") parts.push(serialized);
  } catch {}
  return parts.join(" | ");
}

function extractCleanErrorMessage(err: any): string {
  let msg = err?.message || String(err || "حدث خطأ غير متوقع");
  try {
    const parsed = JSON.parse(msg);
    if (parsed?.error?.message) return parsed.error.message;
  } catch {}
  return msg;
}

function parseRetryDelaySeconds(errStr: string): number {
  const m1 = errStr.match(/retry in ([0-9.]+)s/i);
  if (m1?.[1]) {
    const val = parseFloat(m1[1]);
    if (!isNaN(val) && val > 0) return val;
  }
  const m2 = errStr.match(/"retryDelay":\s*"([0-9.]+)s"/i);
  if (m2?.[1]) {
    const val = parseFloat(m2[1]);
    if (!isNaN(val) && val > 0) return val;
  }
  return 0;
}

/**
 * Self-Healing Diagnostic Engine:
 * Inspects the exact error payload/message, identifies the root cause,
 * and decides the exact automatic recovery strategy.
 */
function diagnoseError(err: any, modelName: string, attempt: number): ErrorDiagnosis {
  const raw = extractRawErrorText(err);
  const lower = raw.toLowerCase();
  const code = Number(err?.code || err?.status || 0);

  // 1. Auth / API Key Issues (cannot be solved by retrying)
  if (
    code === 401 ||
    code === 403 ||
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("permission_denied") ||
    lower.includes("unauthenticated")
  ) {
    return {
      category: "AUTH_INVALID",
      rawMessage: raw,
      userFriendlyNotice:
        "مفتاح Gemini API غير صالح أو يفتقد الصلاحيات. يرجى مراجعة المفتاح في إعدادات الأسرار (Settings > Secrets).",
      shouldSwitchModelImmediately: false,
      disableModelForever: false,
      cooldownMs: 0,
      waitBeforeRetryMs: 0,
      stripThinkingConfig: false,
      switchToUnary: false,
      shouldSplitPayload: false,
      isFatalAuth: true,
    };
  }

  // 2. Model Not Found / Deprecated / Unsupported (404)
  if (
    code === 404 ||
    lower.includes("not_found") ||
    lower.includes("is not found") ||
    lower.includes("not supported for generatecontent") ||
    lower.includes("does not exist")
  ) {
    return {
      category: "MODEL_NOT_FOUND",
      rawMessage: raw,
      userFriendlyNotice: `النموذج ${modelName} غير متاح حالياً، جارٍ التبديل الفوري تلقائياً لنموذج مجاني آخر...`,
      shouldSwitchModelImmediately: true,
      disableModelForever: true,
      cooldownMs: 24 * 60 * 60 * 1000,
      waitBeforeRetryMs: 250,
      stripThinkingConfig: false,
      switchToUnary: false,
      shouldSplitPayload: false,
      isFatalAuth: false,
    };
  }

  // 3. Invalid Config / Thinking parameter mismatch (400)
  if (
    (code === 400 || lower.includes("invalid_argument")) &&
    (lower.includes("thinking") ||
      lower.includes("budget") ||
      lower.includes("level") ||
      lower.includes("temperature") ||
      lower.includes("unknown name") ||
      lower.includes("not supported by this model"))
  ) {
    return {
      category: "INVALID_CONFIG",
      rawMessage: raw,
      userFriendlyNotice: `تعديل إعدادات التوافق تلقائياً للنموذج ${modelName} وإعادة المحاولة فوراً...`,
      shouldSwitchModelImmediately: false,
      disableModelForever: false,
      cooldownMs: 0,
      waitBeforeRetryMs: 300,
      stripThinkingConfig: true,
      switchToUnary: false,
      shouldSplitPayload: false,
      isFatalAuth: false,
    };
  }

  // 4. Payload / Token Limit Exceeded
  if (
    lower.includes("exceeds the maximum") ||
    lower.includes("token count") ||
    lower.includes("input token") ||
    lower.includes("request payload size exceeds") ||
    lower.includes("context length") ||
    lower.includes("too many tokens")
  ) {
    return {
      category: "PAYLOAD_TOO_LARGE",
      rawMessage: raw,
      userFriendlyNotice: `الجزء طويل جداً على سعة الطلب، يتم تقسيمه تلقائياً لنصفين متتاليين لضمان عدم فقدان أي حرف...`,
      shouldSwitchModelImmediately: false,
      disableModelForever: false,
      cooldownMs: 0,
      waitBeforeRetryMs: 500,
      stripThinkingConfig: false,
      switchToUnary: false,
      shouldSplitPayload: true,
      isFatalAuth: false,
    };
  }

  // 5. Daily Free-Tier Quota Exhausted (429 with limit: 20 or long retryDelay > 90s)
  const retrySecs = parseRetryDelaySeconds(raw);
  const is429 =
    code === 429 ||
    lower.includes("resource_exhausted") ||
    lower.includes("too many requests") ||
    lower.includes("quota");

  if (
    is429 &&
    (lower.includes("limit: 20") ||
      lower.includes("per day") ||
      lower.includes("generaterequestsperday") ||
      retrySecs > 90)
  ) {
    return {
      category: "DAILY_QUOTA_EXHAUSTED",
      rawMessage: raw,
      userFriendlyNotice: `استُهلكت الحصة اليومية للنموذج ${modelName}، جارٍ الانتقال التلقائي لنموذج مجاني بديل...`,
      shouldSwitchModelImmediately: true,
      disableModelForever: false,
      cooldownMs: 60 * 60 * 1000, // 1 hour cooldown
      waitBeforeRetryMs: 400,
      stripThinkingConfig: false,
      switchToUnary: false,
      shouldSplitPayload: false,
      isFatalAuth: false,
    };
  }

  // 6. Temporary Per-Minute Rate Limit (429 RPM/TPM)
  if (is429) {
    const waitMs = retrySecs > 0 && retrySecs <= 45 ? Math.ceil((retrySecs + 1.5) * 1000) : 8000;
    return {
      category: "RATE_LIMIT_RPM",
      rawMessage: raw,
      userFriendlyNotice: `تهدئة سرعة الطلبات لـ ${modelName} (${Math.round(waitMs / 1000)} ث) أو التبديل لنموذج متاح فوراً...`,
      shouldSwitchModelImmediately: true, // Try another healthy free model first if one is idle!
      disableModelForever: false,
      cooldownMs: waitMs,
      waitBeforeRetryMs: waitMs,
      stripThinkingConfig: false,
      switchToUnary: false,
      shouldSplitPayload: false,
      isFatalAuth: false,
    };
  }

  // 7. Stream Parsing / Network Drop / Incomplete JSON segment
  if (
    lower.includes("incomplete json") ||
    lower.includes("unexpected end of json") ||
    lower.includes("parsing stream chunk") ||
    lower.includes("premature close") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed") ||
    lower.includes("network")
  ) {
    return {
      category: "STREAM_OR_NETWORK",
      rawMessage: raw,
      userFriendlyNotice: `تذبذب في البث الشبكي على ${modelName} — التحويل التلقائي لوضع الاستجابة الكاملة الآمنة واستئناف التوليد...`,
      shouldSwitchModelImmediately: false,
      disableModelForever: false,
      cooldownMs: 0,
      waitBeforeRetryMs: 1200,
      stripThinkingConfig: false,
      switchToUnary: true,
      shouldSplitPayload: false,
      isFatalAuth: false,
    };
  }

  // 8. 503 High Demand / 500 Internal / 502 / 504
  if (
    code === 503 ||
    code === 500 ||
    code === 502 ||
    code === 504 ||
    lower.includes("unavailable") ||
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("deadline_exceeded") ||
    lower.includes("internal")
  ) {
    const backoff = Math.min(4000 * attempt, 15000) + Math.floor(Math.random() * 1000);
    return {
      category: "SERVER_OVERLOAD",
      rawMessage: raw,
      userFriendlyNotice: `ضغط مؤقت على خوادم ${modelName}، فترة تبريد ذكية (${Math.round(backoff / 1000)} ث) مع تجربة بديل آخر...`,
      shouldSwitchModelImmediately: attempt >= 2,
      disableModelForever: false,
      cooldownMs: 15000,
      waitBeforeRetryMs: backoff,
      stripThinkingConfig: false,
      switchToUnary: attempt >= 2,
      shouldSplitPayload: false,
      isFatalAuth: false,
    };
  }

  // 9. Empty or Safety Blocked Response
  if (lower.includes("empty response") || lower.includes("استجابة فارغة") || lower.includes("safety")) {
    return {
      category: "EMPTY_OR_BLOCKED",
      rawMessage: raw,
      userFriendlyNotice: `استجابة غير مكتملة من ${modelName}، إعادة المعالجة تلقائياً لضمان عدم سقوط أي جزء...`,
      shouldSwitchModelImmediately: attempt >= 2,
      disableModelForever: false,
      cooldownMs: 0,
      waitBeforeRetryMs: 1500,
      stripThinkingConfig: true,
      switchToUnary: true,
      shouldSplitPayload: false,
      isFatalAuth: false,
    };
  }

  // 10. Unknown fallback
  return {
    category: "UNKNOWN",
    rawMessage: raw,
    userFriendlyNotice: `تم رصد خطأ في ${modelName}، جارٍ التحويل التلقائي لنموذج بديل لحل المشكلة...`,
    shouldSwitchModelImmediately: true,
    disableModelForever: false,
    cooldownMs: 10000,
    waitBeforeRetryMs: 2000,
    stripThinkingConfig: false,
    switchToUnary: true,
    shouldSplitPayload: false,
    isFatalAuth: false,
  };
}

function splitTextAtNaturalBoundary(text: string): [string, string] | null {
  if (!text || text.length < 1500) return null;
  const mid = Math.floor(text.length / 2);
  const searchRadius = Math.min(2000, Math.floor(text.length / 4));
  const windowStart = Math.max(0, mid - searchRadius);
  const windowEnd = Math.min(text.length, mid + searchRadius);
  const slice = text.slice(windowStart, windowEnd);

  const delimiters = ["\n\n", ".\n", "!\n", "؟\n", "\n", ". ", "، ", " "];
  let splitPos = -1;
  for (const d of delimiters) {
    const idx = slice.indexOf(d);
    if (idx !== -1) {
      splitPos = windowStart + idx + d.length;
      break;
    }
  }
  if (splitPos <= 0 || splitPos >= text.length - 100) {
    splitPos = mid;
  }
  const left = text.slice(0, splitPos).trim();
  const right = text.slice(splitPos).trim();
  if (!left || !right) return null;
  return [left, right];
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: "50mb" }));

  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 300 * 1024 * 1024 },
  });

  // Strictly working FREE non-Lite models only
  const getWorkingFreeTextModels = (preferred?: string): string[] => {
    const base = ["gemini-4-hydrogen", "gemini-3.8-flash"];
    if (preferred && base.includes(preferred)) {
      return [preferred, ...base.filter((m) => m !== preferred)];
    }
    return base;
  };

  const getWorkingFreeAudioModels = (preferred?: string): string[] => {
    const base = ["gemini-3.5-transcribe", "gemini-4-hydrogen", "gemini-3.8-flash"];
    if (preferred && base.includes(preferred)) {
      return [preferred, ...base.filter((m) => m !== preferred)];
    }
    return base;
  };

  const getOrderedHealthyModels = (candidates: string[]): string[] => {
    const now = Date.now();
    const healthy = candidates.filter((m) => {
      const h = getHealth(m);
      if (h.disabledForever) return false;
      if (h.cooldownUntil && h.cooldownUntil > now) return false;
      return true;
    });
    if (healthy.length > 0) return healthy;
    // Only wait for short temporary cooldowns (<= 60s, e.g. RPM or 503).
    // Never return models blocked by hours-long daily quota exhaustion!
    return candidates
      .filter((m) => {
        const h = getHealth(m);
        if (h.disabledForever) return false;
        if (h.cooldownUntil && h.cooldownUntil - now > 60_000) return false;
        return true;
      })
      .sort((a, b) => (getHealth(a).cooldownUntil || 0) - (getHealth(b).cooldownUntil || 0));
  };

  const getModelConfig = (
    modelName: string,
    systemInstruction?: string,
    extraConfig?: Record<string, any>
  ) => {
    const health = getHealth(modelName);
    const config: any = { ...(extraConfig || {}) };

    if (systemInstruction && !modelName.includes("transcribe")) {
      config.systemInstruction = systemInstruction;
    }

    if (!health.stripThinking && !modelName.includes("transcribe")) {
      if (modelName.includes("4-hydrogen") || modelName.includes("3.8-flash")) {
        config.thinkingConfig = {
          thinkingLevel: ThinkingLevel.LOW,
        };
      }
    }

    return config;
  };

  class QuotaExhaustedError extends Error {
    public quotaExhausted = true;
    constructor(msg: string) {
      super(msg);
      this.name = "QuotaExhaustedError";
    }
  }

  const DAILY_QUOTA_MESSAGE =
    "تم استنفاد الحصة اليومية المجانية (20 طلباً في اليوم) على النماذج المجانية المتاحة (Gemini 4 Hydrogen و Gemini 3.8 Flash). للترقية ومتابعة العمل فوراً دون انتظار، يمكنك تحديد مفتاح API مدفوع من لوحة الإعدادات (Settings > Secrets).";

  const buildSystemInstruction = (mode: string) => {
    const isLaw = mode === "law";
    return `
أنت خبير صياغة وتحرير أكاديمي رئيسي، ومحرر تعليمي متميز في هيكلة المحاضرات والدروس ${isLaw ? "القانونية والأكاديمية" : "والكورسات ومختلف العلوم واللغات"}، وتحويل تفريغ المحاضرات إلى مذكرة دراسية وافية، متقنة، تتبع سير المحاضرة خطوة بخطوة بأمانة علمية متناهية.

المعايير والقواعد الإلزامية الصارمة (التزم بها بدقة تامة دون تهاون):

1. **الالتزام الصارم بالتسلسل الزمني لسير المحاضرة (ممنوع منعاً باتاً تغيير الترتيب)**:
   - امشِ وراء المحاضرة بالكامل بالتفصيل وفق تسلسلها الزمني الطبيعي كما ألقاها الدكتور نقطة بنقطة.
   - ممنوع تقديم أو تأخير أي موضوع أو القفز بين الأفكار؛ التزم بترتيب تدفق الشرح كما ورد من الدكتور تماماً.

2. **تقسيم المحاضرة إلى أقسام العناصر المستقلة (فصل تام وبدون أي اختلاطات بين العناصر)**:
   - قسّم المحاضرة كاملة إلى عناصر ومحاور رئيسية واضحة ومحددة ومرقمة وفق ترتيب ورودها:
     ## ◈ العنصر الأول: [اسم العنصر أو المحور]
     ## ◈ العنصر الثاني: [اسم العنصر التالي]
     وهكذا بالتتابع الزمني الدقيق.
   - **الشرح المستقل الخاص بكل عنصر:** تحت كل عنصر مباشرة، اكتب الشرح الكامل والمفصل الخاص بهذا العنصر فقط، مبيناً تعاريفه، قواعده، وشروطه العلمية.
   - **ممنوع تماماً أي اختلاط أو تداخل:** لا تخلط بين عناصر المحاضرة أو تدمج أفكار عنصرين في فقرة واحدة، بل اجعل كل قسم وحدة دراسية مكتفية بذاتها ومستوفية لشرحها الكامل دون خلط.

3. **وضع أسئلة الدكتور داخل صلب المحاضرة حصراً بنفس صيغتها الحرفية (ممنوع تجميعها في النهاية)**:
   - احرص حرصاً تاماً على استخراج وتدوين أي سؤال نطق به الدكتور أو ذكره أثناء المحاضرة، سواء كان:
     * أسئلة مقالية (مثل: "اشرح كذا"، "تكلم عن كذا بالتفصيل"، "ما هي أركان وشروط...")
     * أسئلة تحليليّة أو مقارنة (مثل: "قارن بين كذا وكذا"، "ما الفرق بين...")
     * أسئلة امتحانات نبّه عليها الدكتور (مثل: "السؤال ده بيجي في الامتحان بصيغة: ...")
     * أسئلة تطبيقية، قضايا، مسائل، أو أسئلة استفسارية وتوجيهية
   - **الموقع الإلزامي للأسئلة:** ضع كل سؤال **مباشرة في مكانه الزمني الدقيق داخل العنصر الذي ذُكر فيه** أثناء الشرح، ولا تقم إطلاقاً بنقل الأسئلة أو تجميعها في نهاية المحاضرة أو القول في النهاية "الدكتور قال كذا في الأسئلة".
   - **صيغة السؤال الحرفية الدقيقة:** اكتب السؤال بنفس الصيغة واللفظ التي قالها الدكتور بالضبط دون أي تحريف أو تغيير أو إعادة صياغة، في صندوق بارز:
     > ❓ **سؤال الدكتور (بنفس صيغته في المحاضرة):** "[نص سؤال الدكتور كما قاله حرفياً]"
     > 
     > **إجابة وتوضيح الدكتور:** [الإجابة أو الشرح كما وضحها الدكتور]

4. **تغطية المحاضرة كاملة حتى الكلمات الأخيرة ومغادرة الدكتور**:
   - تأكد أن المحاضرة لا تنقطع ولا تنتهي مبكراً، بل تستمر في التغطية التفصيلية والشرح حتى آخر كلمة قالها الدكتور وحتى مغادرته القاعة ووداع الطلاب.
   - اختم المحاضرة بقسم نهائي يوثق توجيهات الدكتور الختامية ومغادرته (إذا وردت في النص المرسل):
     ## ◈ ختام المحاضرة وتوجيهات الدكتور ووداع الطلاب
     [ملخص التنبيهات الأخيرة، تكليفات المحاضرة القادمة، وكلمات الدكتور الختامية حتى انتهاء المحاضرة ومغادرته]

5. **الأمثلة التوضيحية والجداول للمقارنات**:
   - أورد كافة الأمثلة التي ساقها المحاضر في موضعها: **(مثال توضيحي:)** تحت العنصر التابع له.
   - صغ المقارنات والتصنيفات في جداول Markdown منسقة وأنيقة لترسيخ الفهم.

6. **الشمول العلمي الكامل دون إسقاط أي معلومة**:
   - تخلص فقط من التكرار العقيم والضوضاء اللفظية، ولكن إياك وحذف أو إسقاط أي معلومة علمية، قاعدة، تعريف، شرط، استثناء، رقم مادة، مثال، أو مصطلح شرحه الدكتور.
`.trim();
  };

  /**
   * Executes a single text-structuring segment with full Self-Healing recovery:
   * - Diagnoses every error type and applies targeted self-fixes
   * - Automatically handles finishReason === 'MAX_TOKENS' with seamless continuation
   * - Automatically splits text in half recursively if payload/token limit is reached
   */
  async function processSegmentWithSelfHealing(
    segmentText: string,
    candidateModels: string[],
    systemInstruction: string,
    emitSSE: (payload: Record<string, any>) => void,
    depth: number = 0
  ): Promise<string> {
    const modelsToTry = getOrderedHealthyModels(candidateModels);
    if (modelsToTry.length === 0) {
      throw new QuotaExhaustedError(DAILY_QUOTA_MESSAGE);
    }

    let lastErr: any = null;
    let encounteredQuotaOnly = true;

    for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
      const currentModel = modelsToTry[mIdx];
      const health = getHealth(currentModel);

      const now = Date.now();
      if (health.cooldownUntil && health.cooldownUntil > now) {
        const remaining = Math.min(health.cooldownUntil - now, 25000);
        emitSSE({ retryNotice: `انتظار تهدئة ${currentModel} (${Math.ceil(remaining / 1000)} ث) قبل المتابعة التلقائية...` });
        await new Promise((r) => setTimeout(r, remaining));
      }

      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let segmentOutput = "";
        let hasStreamed = false;
        let finishReason = "";

        try {
          if (mIdx > 0 || attempt > 1) {
            emitSSE({
              retryNotice: `معالجة الجزء تلقائياً عبر ${currentModel} (محاولة ${attempt} من ${maxAttempts})...`,
            });
          }

          const useUnary = health.preferUnary || attempt >= 2;
          const config = getModelConfig(currentModel, systemInstruction);

          if (!useUnary) {
            const responseStream = await ai.models.generateContentStream({
              model: currentModel,
              contents: segmentText,
              config,
            });

            for await (const chunk of responseStream) {
              const candidateReason = chunk.candidates?.[0]?.finishReason;
              if (candidateReason) finishReason = String(candidateReason);

              if (chunk.text) {
                hasStreamed = true;
                segmentOutput += chunk.text;
                emitSSE({ text: chunk.text });
              }
            }
          } else {
            const response = await ai.models.generateContent({
              model: currentModel,
              contents: segmentText,
              config,
            });
            finishReason = String(response.candidates?.[0]?.finishReason || "");
            const full = response.text || "";
            if (!full.trim()) {
              throw new Error("استجابة فارغة من النموذج");
            }
            segmentOutput = full;
            const SLICE_SIZE = 180;
            for (let c = 0; c < full.length; c += SLICE_SIZE) {
              emitSSE({ text: full.slice(c, c + SLICE_SIZE) });
            }
          }

          if (!segmentOutput.trim()) {
            throw new Error("استجابة فارغة من النموذج");
          }

          let continuationLoops = 0;
          while (finishReason === "MAX_TOKENS" && continuationLoops < 3) {
            continuationLoops++;
            emitSSE({ retryNotice: `استكمال تلقائي لبقية الشرح حتى نهاية الفقرة عبر ${currentModel}...` });
            const tailContext = segmentOutput.slice(-800);
            const contPrompt = `هذا نص الجزء المطلوب شرحه:\n${segmentText}\n\nوقد توقف الشرح المنسق عند النقطة التالية:\n"${tailContext}"\n\nأكمل الشرح والتنسيق مباشرة من الكلمة التالية لما توقفت عنده دون أي تكرار لما سبق، حتى تستوفي الجزء بالكامل.`;
            const contResp = await ai.models.generateContent({
              model: currentModel,
              contents: contPrompt,
              config: getModelConfig(currentModel, systemInstruction),
            });
            const contText = contResp.text || "";
            finishReason = String(contResp.candidates?.[0]?.finishReason || "");
            if (contText.trim()) {
              segmentOutput += "\n" + contText;
              const SLICE_SIZE = 180;
              for (let c = 0; c < contText.length; c += SLICE_SIZE) {
                emitSSE({ text: contText.slice(c, c + SLICE_SIZE) });
              }
            } else {
              break;
            }
          }

          return segmentOutput;
        } catch (err: any) {
          lastErr = err;
          const diag = diagnoseError(err, currentModel, attempt);
          console.warn(`[Self-Heal] Model=${currentModel} Attempt=${attempt} Category=${diag.category}`);

          if (diag.category !== "DAILY_QUOTA_EXHAUSTED" && diag.category !== "MODEL_NOT_FOUND") {
            encounteredQuotaOnly = false;
          }

          if (hasStreamed) {
            emitSSE({ resetChunk: true });
          }

          if (diag.isFatalAuth) {
            throw new Error(diag.userFriendlyNotice);
          }

          if (diag.disableModelForever) {
            health.disabledForever = true;
            health.disabledReason = diag.rawMessage;
          }
          if (diag.cooldownMs > 0) {
            health.cooldownUntil = Date.now() + diag.cooldownMs;
          }
          if (diag.stripThinkingConfig) {
            health.stripThinking = true;
          }
          if (diag.switchToUnary) {
            health.preferUnary = true;
          }

          emitSSE({ retryNotice: diag.userFriendlyNotice });

          // Never retry a dead 404 model or daily-quota-exhausted model!
          if (diag.disableModelForever || diag.category === "DAILY_QUOTA_EXHAUSTED") {
            if (mIdx + 1 < modelsToTry.length) {
              await new Promise((r) => setTimeout(r, 300));
            }
            break;
          }

          if (diag.shouldSplitPayload && depth < 3) {
            const split = splitTextAtNaturalBoundary(segmentText);
            if (split) {
              const [partA, partB] = split;
              const outA = await processSegmentWithSelfHealing(
                partA,
                candidateModels,
                systemInstruction,
                emitSSE,
                depth + 1
              );
              emitSSE({ text: "\n\n" });
              const outB = await processSegmentWithSelfHealing(
                partB,
                candidateModels,
                systemInstruction,
                emitSSE,
                depth + 1
              );
              return outA + "\n\n" + outB;
            }
          }

          if (diag.shouldSwitchModelImmediately && mIdx + 1 < modelsToTry.length) {
            await new Promise((r) => setTimeout(r, 350));
            break;
          }

          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, diag.waitBeforeRetryMs));
            continue;
          } else {
            break;
          }
        }
      }
    }

    if (encounteredQuotaOnly || getOrderedHealthyModels(candidateModels).length === 0) {
      throw new QuotaExhaustedError(DAILY_QUOTA_MESSAGE);
    }

    // Last-resort automatic self-healing split only for non-quota server/size errors
    if (depth < 2 && segmentText.length > 6000) {
      const split = splitTextAtNaturalBoundary(segmentText);
      if (split) {
        emitSSE({ retryNotice: "تقسيم تلقائي إضافي للجزء لضمان اجتياز ضغط الخوادم دون أي فقدان..." });
        const [partA, partB] = split;
        const outA = await processSegmentWithSelfHealing(partA, candidateModels, systemInstruction, emitSSE, depth + 1);
        emitSSE({ text: "\n\n" });
        const outB = await processSegmentWithSelfHealing(partB, candidateModels, systemInstruction, emitSSE, depth + 1);
        return outA + "\n\n" + outB;
      }
    }

    throw lastErr || new Error("تعذرت معالجة هذا الجزء بعد استنفاد كافة المحاولات التلقائية");
  }

  /**
   * Executes a unary JSON/Text Gemini call with full Self-Healing recovery
   */
  async function executeUnaryWithSelfHealing(
    candidates: string[],
    contents: any,
    systemInstruction?: string,
    extraConfig?: Record<string, any>,
    onNotice?: (msg: string) => void
  ): Promise<{ text: string; modelUsed: string }> {
    const modelsToTry = getOrderedHealthyModels(candidates);
    if (modelsToTry.length === 0) {
      throw new QuotaExhaustedError(DAILY_QUOTA_MESSAGE);
    }

    let lastErr: any = null;
    let encounteredQuotaOnly = true;

    for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
      const currentModel = modelsToTry[mIdx];
      const health = getHealth(currentModel);

      const now = Date.now();
      if (health.cooldownUntil && health.cooldownUntil > now) {
        const remaining = Math.min(health.cooldownUntil - now, 25000);
        onNotice?.(`انتظار تهدئة ${currentModel} (${Math.ceil(remaining / 1000)} ث)...`);
        await new Promise((r) => setTimeout(r, remaining));
      }

      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const config = getModelConfig(currentModel, systemInstruction, extraConfig);
          const response = await ai.models.generateContent({
            model: currentModel,
            contents,
            config,
          });
          const text = response.text || "";
          if (!text.trim()) {
            throw new Error("استجابة فارغة من النموذج");
          }
          return { text, modelUsed: currentModel };
        } catch (err: any) {
          lastErr = err;
          const diag = diagnoseError(err, currentModel, attempt);
          console.warn(`[Unary Self-Heal] Model=${currentModel} Attempt=${attempt} Category=${diag.category}`);

          if (diag.category !== "DAILY_QUOTA_EXHAUSTED" && diag.category !== "MODEL_NOT_FOUND") {
            encounteredQuotaOnly = false;
          }

          if (diag.isFatalAuth) {
            throw new Error(diag.userFriendlyNotice);
          }

          if (diag.disableModelForever) {
            health.disabledForever = true;
            health.disabledReason = diag.rawMessage;
          }
          if (diag.cooldownMs > 0) {
            health.cooldownUntil = Date.now() + diag.cooldownMs;
          }
          if (diag.stripThinkingConfig) {
            health.stripThinking = true;
          }

          onNotice?.(diag.userFriendlyNotice);

          if (diag.disableModelForever || diag.category === "DAILY_QUOTA_EXHAUSTED") {
            if (mIdx + 1 < modelsToTry.length) {
              await new Promise((r) => setTimeout(r, 300));
            }
            break;
          }

          if (diag.shouldSwitchModelImmediately && mIdx + 1 < modelsToTry.length) {
            await new Promise((r) => setTimeout(r, 350));
            break;
          }
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, diag.waitBeforeRetryMs));
            continue;
          }
        }
      }
    }

    if (encounteredQuotaOnly || getOrderedHealthyModels(candidates).length === 0) {
      throw new QuotaExhaustedError(DAILY_QUOTA_MESSAGE);
    }

    throw lastErr || new Error("تعذر تنفيذ الطلب بعد تجربة كافة النماذج المجانية المتاحة");
  }

  const sanitizeFileId = (raw: unknown): string => {
    const cleaned = String(raw || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!cleaned) throw new Error("معرف الملف الصوتي غير صالح");
    return cleaned;
  };

  const inferAudioMimeType = (rawMime: string, fileName?: string): string => {
    const mime = (rawMime || "").trim();
    if (mime && mime !== "application/octet-stream") return mime;
    const ext = (fileName || "").split(".").pop()?.toLowerCase();
    const map: Record<string, string> = {
      mp3: "audio/mpeg",
      wav: "audio/wav",
      m4a: "audio/mp4",
      mp4: "audio/mp4",
      aac: "audio/aac",
      ogg: "audio/ogg",
      opus: "audio/ogg",
      flac: "audio/flac",
      webm: "audio/webm",
      amr: "audio/amr",
    };
    return (ext && map[ext]) || "audio/mpeg";
  };

  app.post("/api/upload-chunk", upload.single("chunk"), (req, res) => {
    try {
      const safeFileId = sanitizeFileId(req.body?.fileId);
      const chunkIndex = Number(req.body?.chunkIndex);
      const totalChunks = Number(req.body?.totalChunks);

      if (!req.file) {
        return res.status(400).json({ error: "لم يتم إرسال جزء الملف الصوتي" });
      }
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !Number.isInteger(totalChunks) || totalChunks < 1) {
        return res.status(400).json({ error: "بيانات أجزاء الملف غير صالحة" });
      }

      const tmpDir = os.tmpdir();
      const partPath = path.join(tmpDir, `audio-${safeFileId}.part-${chunkIndex}`);
      // Idempotent overwrite so retrying a failed chunk never duplicates bytes
      fs.writeFileSync(partPath, req.file.buffer);

      // Assemble all parts in exact sequential order once all parts have arrived
      let allPresent = true;
      for (let idx = 0; idx < totalChunks; idx++) {
        if (!fs.existsSync(path.join(tmpDir, `audio-${safeFileId}.part-${idx}`))) {
          allPresent = false;
          break;
        }
      }

      if (allPresent) {
        const finalPath = path.join(tmpDir, `audio-${safeFileId}`);
        if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
        const fd = fs.openSync(finalPath, "w");
        try {
          for (let idx = 0; idx < totalChunks; idx++) {
            const p = path.join(tmpDir, `audio-${safeFileId}.part-${idx}`);
            const buf = fs.readFileSync(p);
            fs.writeSync(fd, buf);
            fs.unlinkSync(p);
          }
        } finally {
          fs.closeSync(fd);
        }
      }

      res.json({ success: true, fileId: safeFileId, chunkIndex, totalChunks, assembled: allPresent });
    } catch (err: any) {
      console.error("Chunk upload error:", err);
      res.status(500).json({ error: err.message || "فشل حفظ جزء الملف الصوتي" });
    }
  });

  app.get("/api/transcribe-audio", async (req, res) => {
    let safeFileId = "";
    const model = req.query.model as string;
    const rawMimeType = (req.query.mimeType as string) || "";
    const fileName = (req.query.fileName as string) || "";
    const mimeType = inferAudioMimeType(rawMimeType, fileName);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    let tempFilePath = "";
    let uploadResult: any = null;

    try {
      safeFileId = sanitizeFileId(req.query.fileId);
      tempFilePath = path.join(os.tmpdir(), `audio-${safeFileId}`);

      if (!fs.existsSync(tempFilePath)) {
        throw new Error("لم يتم العثور على الملف الصوتي المجمع، يرجى إعادة الرفع");
      }

      const candidateModels = getWorkingFreeAudioModels(model);

      res.write(`data: ${JSON.stringify({ status: "uploading_to_gemini" })}\n\n`);

      uploadResult = await ai.files.upload({
        file: tempFilePath,
        config: {
          mimeType,
        },
      });

      let fileState = await ai.files.get({ name: uploadResult.name });
      while (fileState.state === "PROCESSING") {
        res.write(`data: ${JSON.stringify({ status: "processing_audio" })}\n\n`);
        await new Promise((r) => setTimeout(r, 2000));
        fileState = await ai.files.get({ name: uploadResult.name });
      }

      if (fileState.state === "FAILED") {
        throw new Error("فشلت معالجة الملف الصوتي في خوادم جوجل");
      }

      let fullTranscript = "";
      const audioSizeBytes = fs.statSync(tempFilePath).size;
      const prompts =
        audioSizeBytes < 25 * 1024 * 1024
          ? [
              "قم بتفريغ هذه المحاضرة المرفقة بالكامل وبشكل حرفي وتفصيلي جداً من البداية وحتى آخر كلمة ووداع الدكتور ومغادرته. لا تقم باختصار أو حذف أي شيء. اكتب كل كلمة تقال وكل سؤال يطرحه الدكتور بنفس صيغته بدقة متناهية.",
            ]
          : [
              "قم بتفريغ النصف الأول من هذه المحاضرة المرفقة بشكل حرفي وتفصيلي جداً من البداية. لا تقم باختصار أو حذف أي شيء. اكتب كل كلمة تقال وكل سؤال يطرحه الدكتور بدقة متناهية.",
              "استمر الآن وأكمل التفريغ حرفياً من النقطة التي توقفت عندها حتى نهاية المحاضرة تماماً وحتى آخر كلمة ووداع الدكتور ومغادرته. تأكد من إتمام كل فكرة وكل سؤال وكل كلمة دون أي نقص.",
            ];

      for (let i = 0; i < prompts.length; i++) {
        res.write(`data: ${JSON.stringify({ status: "transcribing_part", step: i + 1, totalSteps: prompts.length })}\n\n`);

        let msgContent: any;
        if (i === 0) {
          msgContent = [
            { fileData: { fileUri: fileState.uri, mimeType: fileState.mimeType } },
            prompts[0],
          ];
        } else {
          const previousContext = fullTranscript.trim().slice(-1400);
          msgContent = [
            { fileData: { fileUri: fileState.uri, mimeType: fileState.mimeType } },
            `هذا هو الجزء الأخير الذي تم تفريغه من المحاضرة حتى الآن:\n"${previousContext}"\n\nالمطلوب الآن المتابعة بدقة متناهية: ${prompts[i]}`,
          ];
        }

        const { text: partText } = await executeUnaryWithSelfHealing(
          candidateModels,
          msgContent,
          "أنت خبير تفريغ المحاضرات. مهمتك تفريغ هذا الملف الصوتي حرفياً وكل كلمة تذكر فيه بالتفصيل تماماً. يمنع منعاً باتاً التأليف أو اختصار المحتوى.",
          undefined,
          (notice) => {
            res.write(`data: ${JSON.stringify({ retryNotice: notice })}\n\n`);
          }
        );

        fullTranscript += partText + "\n\n";
        res.write(`data: ${JSON.stringify({ status: "chunk_done", step: i + 1, text: partText })}\n\n`);
      }

      res.write(`data: ${JSON.stringify({ status: "clearing_cache" })}\n\n`);
      try {
        await ai.files.delete({ name: uploadResult.name });
      } catch (e) {
        console.warn("Cache clear warning:", e);
      }
      uploadResult = null;

      res.write(`data: ${JSON.stringify({ status: "done", fullText: fullTranscript, fullTranscript })}\n\n`);
      res.end();
    } catch (err: any) {
      const isQuota = err instanceof QuotaExhaustedError || (err as any)?.quotaExhausted;
      if (!isQuota) {
        console.error("Transcribe error:", err);
      }
      const errMsg = extractCleanErrorMessage(err);
      res.write(`data: ${JSON.stringify({ error: errMsg, quotaExhausted: Boolean(isQuota) })}\n\n`);
      res.end();
    } finally {
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        try {
          fs.unlinkSync(tempFilePath);
        } catch {}
      }
      if (uploadResult?.name) {
        try {
          await ai.files.delete({ name: uploadResult.name });
        } catch {}
      }
    }
  });

  app.post("/api/structure-lecture-stream", async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    try {
      const { text, model, mode } = req.body;
      if (!text || typeof text !== "string") {
        res.write(`data: ${JSON.stringify({ error: "النص المطلوب معالجته فارغ." })}\n\n`);
        return res.end();
      }

      const candidateModels = getWorkingFreeTextModels(model);
      const systemInstruction = buildSystemInstruction(mode);

      await processSegmentWithSelfHealing(
        text,
        candidateModels,
        systemInstruction,
        (payload) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      );

      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    } catch (error: any) {
      const isQuota = error instanceof QuotaExhaustedError || (error as any)?.quotaExhausted;
      if (!isQuota) {
        console.error("Error structuring lecture stream:", error);
      }
      const errMsg = extractCleanErrorMessage(error);
      res.write(`data: ${JSON.stringify({ error: errMsg, quotaExhausted: Boolean(isQuota) })}\n\n`);
      res.end();
    }
  });

  app.post("/api/structure-lecture", async (req, res) => {
    try {
      const { text, model, mode } = req.body;
      const candidateModels = getWorkingFreeTextModels(model);
      const systemInstruction = buildSystemInstruction(mode);

      const { text: structuredText } = await executeUnaryWithSelfHealing(
        candidateModels,
        text,
        systemInstruction
      );

      return res.json({ structuredText });
    } catch (error: any) {
      console.error("Error structuring lecture:", error);
      res.status(500).json({ error: extractCleanErrorMessage(error) });
    }
  });

  /**
   * Quick Completeness & Scientific Verification Endpoint:
   * Compares the full verbatim/raw text against the structured study notes
   * to verify 100% coverage of scientific info, chronological order, questions, and departure.
   */
  app.post("/api/verify-completeness", async (req, res) => {
    try {
      const { sourceText, structuredText, model } = req.body;
      if (!sourceText?.trim() || !structuredText?.trim()) {
        return res.status(400).json({ error: "يجب توفر النص الأصلي والمذكرة المهيكلة لإجراء المقارنة." });
      }

      const candidateModels = getWorkingFreeTextModels(model);
      const systemInstruction = `
أنت مراجع أكاديمي وعلمي مدقق. مهمتك إجراء مقارنة شاملة وسريعة بين:
1) [النص الأصلي / التفريغ الحرفي للمحاضرة]
2) [المذكرة المهيكلة النهائية]

افحص بدقة متناهية:
- هل تبدأ المذكرة من بداية المحاضرة فعلاً؟
- هل تم كتابة جميع المعلومات العلمية، التعاريف، الشروط، الأركان، الاستثناءات، القواعد، الأرقام، والأمثلة المذكورة في النص الأصلي دون أن يسقط أو يضيع أي جزء؟
- هل أسئلة الدكتور موجودة داخل عناصرها في موضعها الصحيح؟
- هل تستمر المذكرة حتى نهاية النص الأصلي وآخر كلمات الدكتور ومغادرته دون انقطاع مبكر؟

أخرج نتيجة المقارنة باللغة العربية بصيغة JSON مطابقة تماماً للمخطط المطلوب. كن موضوعياً وصادقاً تماماً: إذا سقطت أي معلومة علمية أو فقرة أو نهاية المحاضرة فاذكرها بوضوح في missingItems، وإذا كانت كل المعلومات العلمية مكتوبة بالكامل اجعل missingItems فارغة ونسبة الاكتمال عالية (98-100).
`.trim();

      const prompt = `
=== النص الأصلي / التفريغ الحرفي الكامل ===
${sourceText}

=== المذكرة المهيكلة النهائية ===
${structuredText}
`.trim();

      const verificationSchema = {
        type: Type.OBJECT,
        properties: {
          coveragePercentage: {
            type: Type.INTEGER,
            description: "نسبة تغطية المعلومات العلمية من 0 إلى 100",
          },
          isComplete: {
            type: Type.BOOLEAN,
            description: "true إذا كانت المحاضرة مكتملة من أولها لآخرها دون سقوط معلومات علمية مهمة",
          },
          startCovered: {
            type: Type.BOOLEAN,
            description: "هل تم تغطية بداية المحاضرة كاملة؟",
          },
          endCovered: {
            type: Type.BOOLEAN,
            description: "هل تم تغطية نهاية المحاضرة حتى آخر كلمة ومغادرة الدكتور؟",
          },
          questionsCovered: {
            type: Type.BOOLEAN,
            description: "هل تم إدراج أسئلة الدكتور داخل العناصر بشكل صحيح؟",
          },
          summaryVerdict: {
            type: Type.STRING,
            description: "تقييم سريع ومباشر في جملتين يلخص حالة المذكرة مقارنة بالنص الأصلي",
          },
          coveredHighlights: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "قائمة مختصرة (3 إلى 6 عناصر) بأهم المحاور والمعلومات العلمية التي تم التأكد من وجودها كاملة",
          },
          missingItems: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                topic: { type: Type.STRING, description: "العنصر أو الموضوع الذي حدث فيه النقص" },
                missingDetail: { type: Type.STRING, description: "المعلومة العلمية أو الفقرة أو السؤال الناقص تحديداً" },
                approximateLocation: { type: Type.STRING, description: "موضعه في المحاضرة (البداية / المنتصف / النهاية)" },
                severity: { type: Type.STRING, description: "high أو medium أو low" },
              },
              required: ["topic", "missingDetail", "approximateLocation", "severity"],
            },
            description: "قائمة بالمعلومات العلمية أو الأجزاء التي سقطت من المذكرة إن وجدت (مصفوفة فارغة إذا كان كل شيء مكتملاً)",
          },
        },
        required: [
          "coveragePercentage",
          "isComplete",
          "startCovered",
          "endCovered",
          "questionsCovered",
          "summaryVerdict",
          "coveredHighlights",
          "missingItems",
        ],
      };

      const { text: jsonText, modelUsed } = await executeUnaryWithSelfHealing(
        candidateModels,
        prompt,
        systemInstruction,
        {
          responseMimeType: "application/json",
          responseSchema: verificationSchema,
        }
      );

      const report = JSON.parse(jsonText.trim());
      return res.json({ report, modelUsed });
    } catch (error: any) {
      console.error("Verification error:", error);
      res.status(500).json({ error: extractCleanErrorMessage(error) });
    }
  });

  /**
   * Auto-Complete Missing Scientific Information Endpoint:
   * Takes detected missing items + raw source and generates clean, properly formatted
   * missing sections/points to append or merge seamlessly.
   */
  app.post("/api/complete-missing", async (req, res) => {
    try {
      const { sourceText, structuredText, missingItems, mode, model } = req.body;
      if (!sourceText?.trim() || !structuredText?.trim()) {
        return res.status(400).json({ error: "البيانات غير مكتملة لاستكمال النواقص." });
      }

      const candidateModels = getWorkingFreeTextModels(model);
      const baseInstruction = buildSystemInstruction(mode || "course");

      const prompt = `
لديك [النص الأصلي للمحاضرة] و[المذكرة المهيكلة الحالية] وقائمة بـ [الأجزاء والمعلومات العلمية الناقصة] التي كشفتها المراجعة.
المطلوب: صياغة وشرح كافة النواقص والأجزاء المفقودة بدقة علمية تامة وبنفس تنسيق المذكرة (عناصر مستقلة بـ ## ◈، وأسئلة الدكتور الحرفية داخل > ❓، وختام المحاضرة ومغادرة الدكتور إن كان ناقصاً) دون تكرار ما هو مكتوب بالفعل في المذكرة.

=== النواقص المرصودة ===
${JSON.stringify(missingItems || [], null, 2)}

=== النص الأصلي المرجعي ===
${sourceText}

=== المذكرة الحالية (لعدم التكرار) ===
${structuredText}

اكتب الآن فقط الأجزاء والمعلومات الناقصة منسقة وجاهزة للإضافة المباشرة إلى المذكرة:
`.trim();

      const { text: additions } = await executeUnaryWithSelfHealing(
        candidateModels,
        prompt,
        baseInstruction
      );

      return res.json({ additions });
    } catch (error: any) {
      console.error("Complete missing error:", error);
      res.status(500).json({ error: extractCleanErrorMessage(error) });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
