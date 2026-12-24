import { deriveCardLearningStatus } from "@lf/core/text/cardLearningStatus.js";
import { clozeProgress, practiceTotals, recordClozeAttempt } from "@lf/core/text/clozeProgress.js";
import { parseVideoUrl } from "@lf/core/text/videoLink.js";
import { TUTORIAL_CLIENT_ID, tutorialPractice } from "./cardTutorial.js";
import { countGraphemes, isUtf16GraphemeBoundary, truncateGraphemes } from "@lf/core/text/grapheme.js";
import {
  countCardCharacters,
  DEFAULT_CARD_CONTENT_MAX_CHARS,
  DEFAULT_CARD_IMAGES_MAX_PER_CARD,
  DEFAULT_CARD_TITLE_MAX_CHARS,
  normalizeCardBodyText,
  normalizeCardLineEndings,
  normalizeCardTitleText,
} from "@lf/core/text/cardText.js";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import type { CardRepository, CardEntryEntity, CardLearningContentType, CardPracticeStateEntity, CardSegmentEntity } from "@lf/core/ports/repository/CardRepository.js";
import type { UserPreferenceRepository } from "@lf/core/ports/repository/UserPreferenceRepository.js";
import type {
  CreateCardEntryInput,
  CardRecordDetailView,
  CardRecordSummaryView,
  CardPracticeQueueItemView,
  CardMemoryRoundCandidateView,
  CardPracticeResult,
  CardClozeState,
  UpdateCardClozeInput,
  UpdateCardContentInput,
  SaveCardContentInput,
  CardTaskStatusView,
  CardPhraseRecommendationItemView,
  CardPhraseRecommendationView,
} from "@lf/core/types/cardRecord.js";
import { cardRecordId, parseCardRecordId } from "@lf/core/types/cardRecord.js";
import type { EntitlementService } from "../entitlement/EntitlementService.js";
import type { ContentSafetyService } from "../contentSafety/ContentSafetyService.js";
import type { ChatGenerationTaskGuard } from "../chat/ChatGenerationTaskGuard.js";
import { formatDateKeyInTimeZone } from "../time/businessClock.js";
import type { CardImageService } from "./CardImageService.js";
import { buildCardExpressionPrompt, CARD_EXPRESSION_PROMPT_VERSION, CARD_TOPIC_MAX_CHARS, parseCardExpressionOutput } from "@lf/core/Prompts/cardExpressionPrompt.js";
import { normalizePhraseSurface, PHRASE_NORMALIZER_VERSION } from "@lf/core/text/phraseNormalization.js";
import type { AIProvider } from "@lf/core/ports/ai/AIProvider.js";
import { ResourceLimitedError, type ResourceGovernor } from "../resource/ResourceGovernor.js";
import {
  buildCardContentGenerationPrompt,
  CARD_CONTENT_AUXILIARY_PROMPT_VERSION,
  CARD_REPLY_AUXILIARY_PROMPT_VERSION,
  cardContentMaxOutputTokens,
  parseCardAuxiliaryOutput,
  type CardGeneratedContentTarget,
} from "@lf/core/Prompts/cardContentGenerationPrompt.js";
import { buildCardContentSegments } from "./cardContentSegments.js";
import type { ChatTextGenerationStreamEvent } from "@lf/core/ports/ai/AIProvider.js";
import type { UsageV2Service } from "../usage/UsageV2Service.js";
import type { SystemEventLogRepository } from "@lf/core/ports/repository/SystemEventLogRepository.js";
import type { AiUsageEventRepository } from "@lf/core/ports/repository/AiUsageEventRepository.js";
import { isTargetLanguageCode } from "@lf/core/language/targetLanguages.js";
import {
  LEARNING_SENTENCE_SEGMENTER_VERSION,
  segmentLearningSentences,
} from "../text/learningSentenceSegmenter.js";
import {
  buildCardInspirationPrompt,
  defaultCardInspirationQuestions,
  parseCardInspirationOutput,
} from "@lf/core/Prompts/cardInspirationPrompt.js";
import {
  buildCardPhraseRecommendationPrompt,
  CARD_PHRASE_RECOMMENDATION_PROMPT_VERSION,
  parseCardPhraseRecommendationOutput,
} from "@lf/core/Prompts/cardPhraseRecommendationPrompt.js";
import {
  autoClozeFrequencyLimit,
  buildCardAutoClozePrompt,
  CARD_AUTO_CLOZE_PROMPT_VERSION,
  parseCardAutoClozeOutput,
} from "@lf/core/Prompts/cardAutoClozePrompt.js";
import { findTargetLanguageRanges, isEntireTargetLanguageText } from "@lf/core/text/targetLanguageRanges.js";
import { extractTargetLanguageCorpus } from "@lf/core/text/corpusText.js";
import { inferLearningTextLanguage } from "@lf/core/text/learningText.js";
import {
  buildCardImageDescriptionPrompt,
  CARD_IMAGE_DESCRIPTION_PROMPT_VERSION,
  CARD_IMAGE_DESCRIPTION_RESULT_VERSION,
  parseCardImageDescriptionOutput,
} from "@lf/core/Prompts/cardImageDescriptionPrompt.js";
import { safeEnrichmentErrorMetadata } from "./EnrichmentJobRetry.js";

const PREVIEW_GRAPHEMES = 240;
const CARD_IMAGE_AUXILIARY_PROMPT_VERSION = "card_image_auxiliary_v1";
const FOREGROUND_LLM_RETRY_DELAYS_MS = [750, 1_500, 3_000] as const;
export const CARD_PROMPT_VERSION = CARD_EXPRESSION_PROMPT_VERSION;

export type CardServiceLimits = {
  titleMaxChars: number;
  topicMaxChars?: number;
  contentMaxChars: number;
  imagesMaxPerCard: number;
};

const DEFAULT_CARD_SERVICE_LIMITS: CardServiceLimits = {
  titleMaxChars: DEFAULT_CARD_TITLE_MAX_CHARS,
  topicMaxChars: CARD_TOPIC_MAX_CHARS,
  contentMaxChars: DEFAULT_CARD_CONTENT_MAX_CHARS,
  imagesMaxPerCard: DEFAULT_CARD_IMAGES_MAX_PER_CARD,
};

export class CardValidationError extends Error {
  readonly code = "CARD_VALIDATION_FAILED";
}

export class CardTaskInProgressError extends Error {
  readonly code = "TASK_IN_PROGRESS";
}

export class CardImageNotReadyError extends Error {
  readonly code = "CARD_IMAGE_NOT_READY";
}

export class CardImageLimitExceededError extends Error {
  readonly code = "CARD_IMAGE_QUOTA_EXCEEDED";
}

export class CardClientIdConsumedError extends Error {
  readonly code = "CARD_CLIENT_ID_CONSUMED";
}

export class CardContentConflictError extends Error {
  readonly code = "CARD_CONTENT_CONFLICT";
}

export class CardNotFoundError extends Error {
  readonly code = "CARD_NOT_FOUND";
}

export class CardPracticeConflictError extends Error {
  readonly code = "CARD_PRACTICE_CONFLICT";
}

export class CardLearningAccessError extends Error {
  readonly code = "CARD_LEARNING_ACCESS_DENIED";
}

export class CardService {
  constructor(
    private readonly repository: CardRepository,
    private readonly userPreferenceRepository: UserPreferenceRepository,
    private readonly entitlementService: EntitlementService,
    private readonly taskGuard: ChatGenerationTaskGuard,
    private readonly taskTtlMs: number,
    private readonly contentSafetyService?: ContentSafetyService,
    private readonly imageService?: CardImageService,
    private readonly aiProvider?: AIProvider,
    private readonly resourceGovernor?: ResourceGovernor,
    private readonly listPageSizeMax = 50,
    private readonly limits: CardServiceLimits = DEFAULT_CARD_SERVICE_LIMITS,
    private readonly usageV2Service?: UsageV2Service,
    private readonly systemEventLogRepository?: SystemEventLogRepository,
    private readonly aiUsageEventRepository?: AiUsageEventRepository,
  ) {}

  async inspirationQuestions(input: { userId: string; requestId: string; appLocale?: "zh-CN" | "zh-TW" | "en-US" | "ja-JP" }): Promise<{
    questions: string[];
    source: "personalized" | "starter";
    expiresInSeconds: number;
  }> {
    const preference = await this.userPreferenceRepository.getByUserId(input.userId);
    const appLocale = input.appLocale ?? preference.appLocale;
    const fallback = defaultCardInspirationQuestions(appLocale);
    if (!this.aiProvider) return { questions: fallback, source: "starter", expiresInSeconds: 86_400 };
    const recent = await this.repository.listByUser(input.userId, undefined, 20);
    const themes = [...new Set(recent
      .filter((card) => !card.isSample && card.status === "completed")
      .map((card) => card.topic?.trim() || card.title?.trim() || "")
      .filter(Boolean))]
      .slice(0, 12);
    if (themes.length < 3) return { questions: fallback, source: "starter", expiresInSeconds: 86_400 };

    const prompt = buildCardInspirationPrompt({ themes, appLocale });
    let output = "";
    try {
      await this.executeForegroundLlm(input.userId, input.requestId, "card.inspiration", () => this.aiProvider!.generateChatTextStream({
        userId: input.userId,
        text: prompt.userPrompt,
        appLocale,
        languageCode: preference.learningLanguage,
        promptDifficulty: preference.promptDifficulty,
        companionMode: "platform_inspiration",
        systemPrompt: prompt.systemPrompt,
        rawUserPrompt: true,
        maxOutputTokens: 240,
      }, (event) => {
        if (event.type === "delta") output += event.text;
      }));
      const questions = parseCardInspirationOutput(output);
      const moderatedText = questions.join("\n");
      this.contentSafetyService?.assertAllowed(moderatedText, "output");
      await this.contentSafetyService?.assertAllowedRemote({
        text: moderatedText,
        stage: "output",
        requestId: input.requestId,
        userId: input.userId,
      });
      return { questions, source: "personalized", expiresInSeconds: 86_400 };
    } catch (error) {
      console.warn("[card] inspiration generation fell back to starter questions", error);
      return { questions: fallback, source: "starter", expiresInSeconds: 3_600 };
    }
  }

  async generatePhraseRecommendation(input: {
    userId: string;
    requestId: string;
    recordId: string;
    contentType?: CardLearningContentType;
  }): Promise<CardRecordDetailView> {
    if (!this.aiProvider) throw new CardValidationError("Card recommendation is unavailable");
    const parsed = parseCardRecordId(input.recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    let current = await this.repository.findByIdForUser(parsed.sourceId, input.userId);
    if (!current || current.status !== "completed" || current.isSample) throw new CardNotFoundError();
    const contentType: CardLearningContentType = input.contentType ?? (current.rewrittenText
      ? "rewrite"
      : current.images.find((image) => image.descriptionText)
        ? imageDescriptionContentType(current.images.find((image) => image.descriptionText)!.id)
        : "original");
    const sourceText = contentText(current, contentType);
    if (!sourceText) throw new CardValidationError("Learning content is required");
    if (contentType === "original" && !(await this.entitlementService.getCurrentEntitlement(input.userId)).isPro) {
      throw new CardLearningAccessError("Original text practice requires Pro");
    }
    if (contentType === "original" && !isEntireTargetLanguageText(sourceText, contentLanguageCode(current, contentType))) {
      throw new CardValidationError("Original text must be entirely in the learning language");
    }
    current = await this.repository.markPhraseRecommendationSeen(current.id, input.userId) ?? current;
    // Legacy callers have one active learning source. New clients bind the
    // request explicitly, so exhaustion of another source must not block it.
    if (!input.contentType && current.phraseRecommendationExhaustedAt) return this.detail(input.userId, input.recordId, contentType);
    const languageCode = contentLanguageCode(current, contentType);
    const segments = current.contentSegments
      .filter((segment) => segment.contentType === contentType)
      .sort((left, right) => left.ordinal - right.ordinal);
    if (!segments.length) throw new CardValidationError("Learning content segments are unavailable");
    const promptSegments = segments.map((segment) => ({ ordinal: segment.ordinal, text: segment.text }));
    const contentVersion = segments[0]!.contentVersion;
    if (segments.some((segment) => segment.contentVersion !== contentVersion)) {
      throw new CardContentConflictError("The Card expression changed while preparing a recommendation");
    }
    if (!promptSegments.length) {
      const saved = await this.repository.appendPhraseRecommendation({
        entryId: current.id,
        userId: input.userId,
        contentType,
        expectedSourceText: sourceText,
        recommendation: null,
        promptVersion: CARD_PHRASE_RECOMMENDATION_PROMPT_VERSION,
      });
      if (!saved) throw new CardContentConflictError("The Card expression changed while checking recommendations");
      return this.detail(input.userId, input.recordId, contentType);
    }
    const [recommendedPhrases, contentPracticeState, legacyPracticeState] = await Promise.all([
      this.repository.listRecentPhraseRecommendationTexts(input.userId, 100),
      this.repository.findContentPracticeState(input.userId, current.id, contentType),
      contentType === "rewrite" ? this.repository.findPracticeState(input.userId, current.id) : Promise.resolve(null),
    ]);
    const existingClozeRanges = recommendationClozeRanges({
      segments,
      legacySegments: current.segments,
      contentState: contentPracticeState?.contentVersion === contentVersion ? contentPracticeState.clozeState : null,
      legacyState: legacyPracticeState?.clozeState,
    });
    const excludedPhrases = [...new Set([
      ...existingClozeRanges.map((range) => range.text),
      ...recommendedPhrases,
    ])];
    const prompt = buildCardPhraseRecommendationPrompt({
      segments: promptSegments,
      languageCode,
      appLocale: current.appLocaleSnapshot,
      difficulty: current.promptDifficultySnapshot,
      excludedPhrases,
      sourceMayBeMixed: false,
    });
    let output = "";
    await this.executeForegroundLlm(input.userId, input.requestId, "card.phrase_recommendation", () => this.aiProvider!.generateChatTextStream({
      userId: input.userId,
      text: prompt.userPrompt,
      languageCode,
      appLocale: current!.appLocaleSnapshot,
      promptDifficulty: current!.promptDifficultySnapshot,
      companionMode: "platform_inspiration",
      systemPrompt: prompt.systemPrompt,
      rawUserPrompt: true,
      maxOutputTokens: 240,
    }, (event) => {
      if (event.type === "delta") output += event.text;
    }));
    const selected = parseCardPhraseRecommendationOutput(output);
    let recommendation: CardPhraseRecommendationItemView | null = null;
    if (selected) {
      const segment = segments.find((candidate) => candidate.ordinal === selected.ordinal);
      const startUtf16 = segment?.text.indexOf(selected.phrase) ?? -1;
      const selectedKey = normalizePhraseSurface(selected.phrase, languageCode);
      const excludedKeys = new Set(excludedPhrases.map((phrase) => normalizePhraseSurface(phrase, languageCode)));
      if (!segment || startUtf16 < 0 || selected.phrase === segment.text.trim() || !selectedKey || excludedKeys.has(selectedKey)) {
        throw new Error("CARD_PHRASE_RECOMMENDATION_SOURCE_MISMATCH");
      }
      const endUtf16 = startUtf16 + selected.phrase.length;
      if (!isUtf16GraphemeBoundary(segment.text, startUtf16) || !isUtf16GraphemeBoundary(segment.text, endUtf16)) {
        throw new Error("CARD_PHRASE_RECOMMENDATION_SOURCE_MISMATCH");
      }
      if (contentType === "original" && !findTargetLanguageRanges(segment.text, languageCode).some((range) =>
        startUtf16 >= range.startUtf16 && endUtf16 <= range.endUtf16
      )) {
        throw new Error("CARD_PHRASE_RECOMMENDATION_LANGUAGE_BOUNDARY_MISMATCH");
      }
      const [latestContentPracticeState, latestLegacyPracticeState] = await Promise.all([
        this.repository.findContentPracticeState(input.userId, current.id, contentType),
        contentType === "rewrite" ? this.repository.findPracticeState(input.userId, current.id) : Promise.resolve(null),
      ]);
      const latestClozeRanges = recommendationClozeRanges({
        segments,
        legacySegments: current.segments,
        contentState: latestContentPracticeState?.contentVersion === contentVersion ? latestContentPracticeState.clozeState : null,
        legacyState: latestLegacyPracticeState?.clozeState,
      });
      if (latestClozeRanges.some((range) =>
        range.segmentId === segment.id
        && startUtf16 < range.endUtf16
        && endUtf16 > range.startUtf16,
      )) {
        throw new Error("CARD_PHRASE_RECOMMENDATION_ALREADY_CLOZED");
      }
      const moderatedText = `${selected.phrase}\n${selected.meaning}\n${selected.distractors.join("\n")}`;
      this.contentSafetyService?.assertAllowed(moderatedText, "output");
      await this.contentSafetyService?.assertAllowedRemote({
        text: moderatedText,
        stage: "output",
        requestId: input.requestId,
        userId: input.userId,
      });
      recommendation = {
        id: randomUUID(),
        contentType,
        contentVersion,
        segmentId: segment.id,
        ordinal: segment.ordinal,
        startUtf16,
        endUtf16,
        text: selected.phrase,
        meaning: selected.meaning,
        distractors: selected.distractors,
        createdAt: new Date().toISOString(),
      };
    }
    const saved = await this.repository.appendPhraseRecommendation({
      entryId: current.id,
      userId: input.userId,
      contentType,
      expectedSourceText: sourceText,
      recommendation,
      promptVersion: CARD_PHRASE_RECOMMENDATION_PROMPT_VERSION,
    });
    if (!saved) throw new CardContentConflictError("The Card expression changed while generating a recommendation");
    return this.detail(input.userId, input.recordId, contentType);
  }

  async generateAutomaticCloze(input: {
    userId: string;
    requestId: string;
    recordId: string;
    contentTypes: CardLearningContentType[];
  }): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(input.recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const entry = await this.repository.findByIdForUser(parsed.sourceId, input.userId);
    if (!entry || entry.status !== "completed" || entry.isSample) throw new CardNotFoundError();
    const preference = await this.userPreferenceRepository.getByUserId(input.userId);
    if (preference.autoClozeEnabled === false) return this.detail(input.userId, input.recordId);
    if (!this.aiProvider) throw new CardValidationError("Automatic cloze is unavailable");
    let detail = await this.detail(input.userId, input.recordId);
    const requested = [...new Set(input.contentTypes)].slice(0, 8);
    const globallyRecommended = await this.repository.listRecentPhraseRecommendationTexts(input.userId, 100);

    for (const contentType of requested) {
      detail = await this.detail(input.userId, input.recordId, contentType);
      const block = detail.contentBlocks.find((candidate) => candidate.contentType === contentType);
      if (!block || !block.segments.length || normalizeClozeState(block.practice?.clozeState).blanks.length) continue;
      if (contentType === "original" && !(await this.entitlementService.getCurrentEntitlement(input.userId)).isPro) continue;
      if (contentType === "original" && !isEntireTargetLanguageText(block.text, block.languageCode)) continue;
      const existingForBlock = normalizePhraseRecommendations(
        (await this.repository.findByIdForUser(parsed.sourceId, input.userId))?.phraseRecommendations,
      ).filter((item) => item.contentType === contentType && item.contentVersion === block.contentVersion);
      const excludedPhrases = [...new Set([...globallyRecommended, ...existingForBlock.map((item) => item.text)])];
      const promptSegments = block.segments.map((segment) => ({ ordinal: segment.ordinal, text: segment.text }));
      if (!promptSegments.length) continue;
      const maxCandidates = autoClozeFrequencyLimit(promptSegments.length, preference.autoClozeFrequency);
      if (!maxCandidates) continue;
      const prompt = buildCardAutoClozePrompt({
        segments: promptSegments,
        languageCode: block.languageCode,
        appLocale: entry.appLocaleSnapshot,
        difficulty: entry.promptDifficultySnapshot,
        maxCandidates,
        excludedPhrases,
        sourceMayBeMixed: false,
      });
      let output = "";
      await this.executeForegroundLlm(input.userId, `${input.requestId}:${contentType}`, "card.auto_cloze", () => this.aiProvider!.generateChatTextStream({
        userId: input.userId,
        text: prompt.userPrompt,
        languageCode: block.languageCode,
        appLocale: entry.appLocaleSnapshot,
        promptDifficulty: entry.promptDifficultySnapshot,
        companionMode: "platform_inspiration",
        systemPrompt: prompt.systemPrompt,
        rawUserPrompt: true,
        maxOutputTokens: 900,
      }, (event) => { if (event.type === "delta") output += event.text; }));
      const candidates = parseCardAutoClozeOutput(output, maxCandidates);
      const acceptedOrdinals = new Set<number>();
      const acceptedCandidates = candidates.filter((selected) => {
        if (isInvalidAutoClozeCandidate(selected.ordinal, selected.phrase, block, contentType, excludedPhrases)) return false;
        if (acceptedOrdinals.has(selected.ordinal)) return false;
        acceptedOrdinals.add(selected.ordinal);
        return true;
      });
      if (acceptedCandidates.length) {
        const moderatedText = acceptedCandidates
          .flatMap((candidate) => [candidate.phrase, candidate.meaning, ...candidate.distractors])
          .join("\n");
        this.contentSafetyService?.assertAllowed(moderatedText, "output");
        await this.contentSafetyService?.assertAllowedRemote({
          text: moderatedText,
          stage: "output",
          requestId: input.requestId,
          userId: input.userId,
        });
      }
      let version = block.practice?.clozeVersion ?? 0;
      for (const selected of acceptedCandidates) {
        const segment = block.segments.find((candidate) => candidate.ordinal === selected.ordinal)!;
        const startUtf16 = segment.text.indexOf(selected.phrase);
        const endUtf16 = startUtf16 + selected.phrase.length;
        const recommendation = {
          id: randomUUID(), contentType, contentVersion: block.contentVersion,
          segmentId: segment.id, ordinal: segment.ordinal, startUtf16, endUtf16,
          text: selected.phrase, meaning: selected.meaning, distractors: selected.distractors,
          createdAt: new Date().toISOString(),
        };
        let practice: CardRecordDetailView["practice"];
        try {
          practice = await this.updateCloze(input.userId, input.recordId, {
            contentType, contentVersion: block.contentVersion, baseVersion: version,
            operation: { type: "add", segmentId: segment.id, startUtf16, endUtf16 },
          });
        } catch (error) {
          if (error instanceof CardPracticeConflictError) break;
          throw error;
        }
        version = practice?.clozeVersion ?? version + 1;
        excludedPhrases.push(selected.phrase);
        const saved = await this.repository.appendPhraseRecommendation({
          entryId: parsed.sourceId, userId: input.userId, contentType,
          expectedSourceText: block.text, recommendation,
          promptVersion: CARD_AUTO_CLOZE_PROMPT_VERSION,
        });
        if (!saved) break;
      }
    }
    return this.detail(input.userId, input.recordId);
  }

  async bootstrap(userId: string, tutorial = false): Promise<CardRecordSummaryView[]> {
    if (!tutorial) {
      await this.repository.hideSamplesIfRealCardExists(userId, new Date());
      if (await this.repository.hasAnyByUser(userId)) return [];
    }
    const preference = await this.userPreferenceRepository.getByUserId(userId);
    const entries = await this.repository[tutorial ? "createTutorial" : "createSamples"]({
      userId,
      dateKey: formatDateKeyInTimeZone(new Date()),
      languageCode: preference.learningLanguage,
      appLocaleSnapshot: preference.appLocale,
      promptDifficultySnapshot: preference.promptDifficulty,
      promptVersion: CARD_PROMPT_VERSION,
    });
    return entries.map((entry) => toSummary(entry, this.limits.topicMaxChars));
  }

  async restoreTutorial(userId: string): Promise<CardRecordSummaryView[]> {
    await this.bootstrap(userId, true);
    const entry = await this.repository.findByUserClientId(userId, TUTORIAL_CLIENT_ID);
    if (entry?.status === "deleted") await this.repository.restoreDeleted(entry.id, userId);
    return this.bootstrap(userId, true);
  }

  async create(input: {
    userId: string;
    requestId: string;
    body: CreateCardEntryInput;
    trustedSource?: { dateKey: string; createdAt: Date };
  }): Promise<CardRecordSummaryView> {
    const clientId = input.body.clientId.trim();
    if (clientId.startsWith("sample:")) throw new CardValidationError("Reserved client id");
    const mode = input.body.mode === "corpus" ? "corpus" : "rewrite";
    const title = normalizeTitle(input.body.title, this.limits.titleMaxChars);
    let originalText = normalizeCardBodyText(input.body.originalText);
    const rewrittenText = mode === "corpus" ? "" : normalizeCardBodyText(input.body.rewrittenText);
    const translationText = mode === "corpus" ? "" : normalizeCardBodyText(input.body.translationText);
    const replyText = mode === "corpus" ? "" : normalizeCardBodyText(input.body.replyText);
    const collectionId = input.body.collectionId?.trim() || null;
    const requestedRewrite = mode !== "corpus" && input.body.generateRewrite !== false;
    const generateImageDescription = input.body.generateImageDescription !== false;
    const imageUploadId = input.body.imageUploadId?.trim() || null;
    const imageUploadIds = Array.from(new Set([
      ...(Array.isArray(input.body.imageUploadIds) ? input.body.imageUploadIds : []),
      ...(imageUploadId ? [imageUploadId] : []),
    ].map((value) => value.trim()).filter(Boolean)));
    if (!clientId || clientId.length > 128) throw new CardValidationError("Invalid client id");
    const inputChars = countCardCharacters(originalText || rewrittenText);
    if ((inputChars < 1 && imageUploadIds.length < 1) || inputChars > this.limits.contentMaxChars) {
      throw new CardValidationError(`A Card must contain a record, expression, or image and no more than ${this.limits.contentMaxChars} characters`);
    }
    if (requestedRewrite && !originalText) throw new CardValidationError("Original text is required for AI rewrite");
    const link = input.body.link ? parseVideoUrl(String(input.body.link.url ?? "").trim()) : null;
    if (input.body.link && !link) throw new CardValidationError("Only YouTube and Bilibili video links are supported");
    const linkTitle = link ? (typeof input.body.link?.title === "string" ? input.body.link.title.trim().slice(0, 200) || null : null) : null;
    const attachLink = async (cardId: string) => {
      if (link) await this.repository.setLink(input.userId, cardId, { url: link.url, provider: link.provider, title: linkTitle });
    };
    if (imageUploadIds.length > this.limits.imagesMaxPerCard) {
      throw new CardValidationError(`A Card can contain up to ${this.limits.imagesMaxPerCard} images`);
    }
    const duplicate = await this.repository.findByUserClientId(input.userId, clientId);
    if (duplicate) {
      if (duplicate.status === "failed" || duplicate.status === "deleted") {
        throw new CardClientIdConsumedError("Client id belongs to a terminal task");
      }
      return this.summaryWithImage(duplicate);
    }
    if (mode === "corpus" && !(await this.entitlementService.getCurrentEntitlement(input.userId)).isPro) {
      throw new CardLearningAccessError("Importing external material requires Pro");
    }

    const allContent = [originalText, rewrittenText, translationText, replyText].filter(Boolean).join("\n");
    this.contentSafetyService?.assertAllowed(allContent, "input");
    await this.contentSafetyService?.assertAllowedRemote({
      text: allContent,
      stage: "input",
      requestId: input.requestId,
      userId: input.userId,
    });

    const preference = await this.userPreferenceRepository.getByUserId(input.userId);
    if (mode === "corpus" && originalText) {
      originalText = extractTargetLanguageCorpus(originalText, preference.learningLanguage).text;
    }
    const primaryText = rewrittenText || originalText;
    if (!primaryText && !imageUploadIds.length) {
      throw new CardValidationError("Imported material does not contain the selected learning language");
    }
    if (countCardCharacters(primaryText) > this.limits.contentMaxChars) {
      throw new CardValidationError(`A Card must contain no more than ${this.limits.contentMaxChars} characters`);
    }
    const originalLanguageCode = preference.learningLanguage;
    // Rewrite-mode cards always create a real rewrite layer when requested,
    // even when the source already uses the learning language. Corpus-mode
    // cards are the only cards that intentionally learn from the original.
    const generateRewrite = requestedRewrite;
    const dateKey = input.trustedSource?.dateKey ?? formatDateKeyInTimeZone(new Date());
    const originalContentHash = originalText ? cardContentHash(originalText) : null;
    if (!generateRewrite) {
      let created;
      try { created = await this.repository.createDirect({
        userId: input.userId,
        mode,
        collectionId,
        dateKey,
        title,
        originalText: originalText || null,
        originalContentHash,
        rewrittenText: rewrittenText || null,
        rewrittenLanguageCode: rewrittenText ? preference.learningLanguage : null,
        rewrittenSourceHash: rewrittenText ? originalContentHash : null,
        translationText: translationText || null,
        translationLanguageCode: translationText ? preference.appLocale : null,
        translationSourceHash: translationText ? originalContentHash : null,
        replyText: replyText || null,
        replyLanguageCode: replyText ? preference.learningLanguage : null,
        replySourceHash: replyText ? originalContentHash : null,
        languageCode: preference.learningLanguage,
        appLocaleSnapshot: preference.appLocale,
        promptDifficultySnapshot: preference.promptDifficulty,
        promptVersion: CARD_PROMPT_VERSION,
        clientId,
        imageUploadIds,
        generateImageDescription,
        segments: buildSegments(primaryText, rewrittenText ? preference.learningLanguage : originalLanguageCode),
        contentSegments: buildCardContentSegments([
          { contentType: "original", text: originalText || null, languageCode: originalLanguageCode, sourceHash: originalContentHash },
          { contentType: "rewrite", text: rewrittenText || null, languageCode: preference.learningLanguage, sourceHash: originalContentHash },
          { contentType: "reply", text: replyText || null, languageCode: preference.learningLanguage, sourceHash: originalContentHash },
        ]),
        createdAt: input.trustedSource?.createdAt,
      }); } catch (error) {
        if (error instanceof Error && error.message === "CARD_COLLECTION_NOT_FOUND") throw new CardNotFoundError();
        // An upload id that expired (24 h) or was already claimed: a client
        // error the app can recover from by uploading again, not a 500.
        if (error instanceof Error && error.message === "CARD_IMAGE_NOT_READY") throw new CardImageNotReadyError("Image upload is not ready");
        throw error;
      }
      await attachLink(created.id);
      return this.summaryWithImage(created);
    }
    await this.entitlementService.assertCanUse(input.userId, inputChars, { dateKey });
    if (await this.repository.findActiveByUser(input.userId)) {
      throw new CardTaskInProgressError("A card task is already running");
    }

    const taskId = taskGuardId(clientId);
    const acquired = await this.taskGuard.acquire(input.userId, taskId, this.taskTtlMs);
    if (!acquired) throw new CardTaskInProgressError("An AI task is already running");

    try {
      const created = await this.repository.createQueued({
        userId: input.userId,
        mode,
        collectionId,
        dateKey,
        title,
        originalText,
        originalContentHash: originalContentHash!,
        languageCode: preference.learningLanguage,
        appLocaleSnapshot: preference.appLocale,
        promptDifficultySnapshot: preference.promptDifficulty,
        promptVersion: CARD_PROMPT_VERSION,
        clientId,
        inputChars,
        imageUploadId,
        generateImageDescription,
      });
      await attachLink(created.id);
      return this.summaryWithImage(created);
    } catch (error) {
      await this.taskGuard.release(input.userId, taskId);
      if (error instanceof Error && error.message === "CARD_COLLECTION_NOT_FOUND") throw new CardNotFoundError();
      const racedDuplicate = await this.repository.findByUserClientId(input.userId, clientId);
      if (racedDuplicate) {
        if (racedDuplicate.status === "failed" || racedDuplicate.status === "deleted") {
          throw new CardClientIdConsumedError("Client id belongs to a terminal task");
        }
        return this.summaryWithImage(racedDuplicate);
      }
      if (await this.repository.findActiveByUser(input.userId)) {
        throw new CardTaskInProgressError("A card task is already running");
      }
      if (error instanceof Error && error.message === "CARD_IMAGE_NOT_READY") {
        throw new CardImageNotReadyError("Image upload is not ready");
      }
      if (error instanceof Error && error.message === "CARD_IMAGE_QUOTA_EXCEEDED") {
        throw new CardImageLimitExceededError("Cloud image quota exceeded");
      }
      throw error;
    }
  }

  async updateContent(
    userId: string,
    recordId: string,
    patch: UpdateCardContentInput,
    generated?: { target: CardGeneratedContentTarget; languageCode: string; sourceHash: string },
  ): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const current = await this.repository.findByIdForUser(parsed.sourceId, userId);
    if (!current || current.clientId === TUTORIAL_CLIENT_ID || current.status !== "completed") throw new CardNotFoundError();
    const currentOriginalContentHash = current.originalContentHash ?? (current.originalText ? cardContentHash(current.originalText) : null);
    if (generated && generated.sourceHash !== currentOriginalContentHash) {
      throw new CardContentConflictError("The original Card content changed while AI generation was running");
    }
    const title = Object.prototype.hasOwnProperty.call(patch, "title") ? normalizeTitle(patch.title, this.limits.titleMaxChars) : current.title;
    let originalText = normalizePatchedText(patch, "originalText", current.originalText, this.limits.contentMaxChars);
    if (current.mode === "corpus" && Object.prototype.hasOwnProperty.call(patch, "originalText") && originalText) {
      originalText = extractTargetLanguageCorpus(originalText, current.languageCode).text;
    }
    const originalChanged = normalizeCardContent(originalText) !== normalizeCardContent(current.originalText);
    const originalContentHash = originalChanged
      ? (originalText ? cardContentHash(originalText) : null)
      : currentOriginalContentHash;
    const rewrittenText = current.mode === "corpus" ? null : originalChanged ? null : normalizePatchedText(patch, "rewrittenText", current.rewrittenText, this.limits.contentMaxChars);
    // Hand-editing the AI rewrite is a Plus/Pro feature; AI-generated writes
    // (`generated`) and clearing it are always allowed.
    if (!generated && rewrittenText && rewrittenText !== current.rewrittenText
      && Object.prototype.hasOwnProperty.call(patch, "rewrittenText")
      && (await this.entitlementService.getCurrentEntitlement(userId)).tier === "free") {
      throw new CardLearningAccessError("Editing the rewrite requires Plus or Pro");
    }
    const translationText = current.mode === "corpus" ? null : originalChanged ? null : normalizePatchedText(patch, "translationText", current.translationText, this.limits.contentMaxChars);
    const replyText = originalChanged ? null : normalizePatchedText(patch, "replyText", current.replyText, this.limits.contentMaxChars);
    const collectionId = Object.prototype.hasOwnProperty.call(patch, "collectionId") ? patch.collectionId?.trim() || null : current.collectionId;
    const hasRecordedAt = Object.prototype.hasOwnProperty.call(patch, "recordedAt");
    const hasDateKey = Object.prototype.hasOwnProperty.call(patch, "dateKey");
    if (hasRecordedAt !== hasDateKey) throw new CardValidationError("Card record time and date must be updated together");
    const recordedAt = hasRecordedAt ? parseCardRecordedAt(patch.recordedAt) : current.recordedAt;
    const dateKey = hasDateKey ? String(patch.dateKey ?? "") : current.dateKey;
    if (hasDateKey) assertDateKey(dateKey);
    const rewrittenLanguageCode = resolveContentLanguage({
      patch,
      key: "rewrittenText",
      nextText: rewrittenText,
      currentText: current.rewrittenText,
      currentLanguageCode: current.rewrittenLanguageCode,
      defaultLanguageCode: current.languageCode,
      generated,
      target: "expression",
    });
    const translationLanguageCode = resolveContentLanguage({
      patch,
      key: "translationText",
      nextText: translationText,
      currentText: current.translationText,
      currentLanguageCode: current.translationLanguageCode,
      defaultLanguageCode: current.appLocaleSnapshot,
      generated,
      target: "translation",
    });
    const replyLanguageCode = resolveContentLanguage({
      patch,
      key: "replyText",
      nextText: replyText,
      currentText: current.replyText,
      currentLanguageCode: current.replyLanguageCode,
      defaultLanguageCode: current.languageCode,
      generated,
      target: "reply",
    });
    const rewrittenSourceHash = resolveSourceHash({
      patch,
      key: "rewrittenText",
      nextText: rewrittenText,
      currentSourceHash: current.rewrittenSourceHash,
      sourceHash: originalContentHash,
      originalChanged,
    });
    const translationSourceHash = resolveSourceHash({
      patch,
      key: "translationText",
      nextText: translationText,
      currentSourceHash: current.translationSourceHash,
      sourceHash: originalContentHash,
      originalChanged,
    });
    const replySourceHash = resolveSourceHash({
      patch,
      key: "replyText",
      nextText: replyText,
      currentSourceHash: current.replySourceHash,
      sourceHash: originalContentHash,
      originalChanged,
    });
    const primaryText = rewrittenText || originalText;
    const originalLanguageCode = current.languageCode;
    if (!primaryText && !current.images.length) throw new CardValidationError("A Card must contain a record, expression, or image");
    const allContent = [originalText, rewrittenText, translationText, replyText].filter(Boolean).join("\n");
    this.contentSafetyService?.assertAllowed(allContent, "input");
    const clearPractice = originalChanged || current.rewrittenText !== rewrittenText;
    let updated;
    try { updated = await this.repository.updateContent({
      entryId: parsed.sourceId,
      userId,
      collectionId,
      dateKey,
      recordedAt,
      expectedOriginalContentHash: current.originalContentHash,
      title,
      originalText,
      originalContentHash,
      rewrittenText,
      rewrittenLanguageCode,
      rewrittenSourceHash,
      translationText,
      translationLanguageCode,
      translationSourceHash,
      replyText,
      replyLanguageCode,
      replySourceHash,
      segments: primaryText ? buildSegments(primaryText, rewrittenText ? current.languageCode : originalLanguageCode) : [],
      contentSegments: buildCardContentSegments([
        { contentType: "original", text: originalText, languageCode: originalLanguageCode, sourceHash: originalContentHash },
        { contentType: "rewrite", text: rewrittenText, languageCode: rewrittenLanguageCode ?? current.languageCode, sourceHash: rewrittenSourceHash },
        { contentType: "reply", text: replyText, languageCode: replyLanguageCode ?? current.languageCode, sourceHash: replySourceHash },
        ...current.images.map((image) => ({
          contentType: imageDescriptionContentType(image.id),
          text: image.descriptionText,
          languageCode: image.descriptionLanguageCode ?? current.languageCode,
          sourceHash: image.descriptionText ? cardContentHash(image.descriptionText) : null,
        })),
      ]),
      clearPractice,
    }); } catch (error) {
      if (error instanceof Error && error.message === "CARD_COLLECTION_NOT_FOUND") throw new CardNotFoundError();
      throw error;
    }
    if (!updated) throw new CardContentConflictError("The Card was changed by another request");
    if (Object.prototype.hasOwnProperty.call(patch, "capturedAt")) {
      await this.repository.setCapturedAt(userId, parsed.sourceId, patch.capturedAt ? parseCardRecordedAt(patch.capturedAt) : null);
    }
    return this.detail(userId, recordId);
  }

  async generateContent(input: {
    userId: string;
    requestId: string;
    recordId: string;
    target: CardGeneratedContentTarget;
    usageApiVersion: "v2";
    billingMode?: "user" | "platform";
    auxiliaryContentType?: CardLearningContentType;
  }): Promise<CardRecordDetailView> {
    if (!this.aiProvider) throw new CardValidationError("Card generation is unavailable");
    const parsed = parseCardRecordId(input.recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const current = await this.repository.findByIdForUser(parsed.sourceId, input.userId);
    if (!current || current.clientId === TUTORIAL_CLIENT_ID || current.status !== "completed") throw new CardNotFoundError();
    if (current.mode === "corpus" && input.target !== "auxiliary" && input.target !== "reply") {
      throw new CardValidationError("Imported material does not generate rewritten content");
    }
    if (current.mode === "corpus" && !(await this.entitlementService.getCurrentEntitlement(input.userId)).isPro) {
      throw new CardLearningAccessError("Imported material learning requires Pro");
    }
    const auxiliaryContentType = input.auxiliaryContentType ?? "rewrite";
    const auxiliaryContentSegments = current.contentSegments.filter((segment) => segment.contentType === auxiliaryContentType);
    const auxiliarySourceSegments = input.target === "auxiliary"
      ? auxiliaryContentSegments.map((segment) => ({ ordinal: segment.ordinal, text: segment.text }))
      : [];
    const sourceText = input.target === "auxiliary"
      ? JSON.stringify(auxiliarySourceSegments)
      : input.target === "reply"
        ? current.rewrittenText || current.originalText
        : current.originalText;
    if (!sourceText) throw new CardValidationError("No source content to generate from");
    if (input.target === "auxiliary" && auxiliaryContentType === "original") {
      if (!isEntireTargetLanguageText(current.originalText ?? "", current.languageCode)) {
        throw new CardValidationError("Original text must be entirely in the learning language");
      }
    }
    const sourceHash = input.target === "auxiliary"
      ? auxiliaryContentSegments[0]?.contentVersion ?? null
      : current.originalContentHash ?? (current.originalText ? cardContentHash(current.originalText) : null);
    if (!sourceHash) throw new CardValidationError("No original content version is available");
    if (input.usageApiVersion !== "v2") {
      await this.entitlementService.assertCanUse(input.userId, 1, { dateKey: current.dateKey });
    }
    const preference = await this.userPreferenceRepository.getByUserId(input.userId);
    const generationLanguageCode = input.target === "auxiliary"
      ? current.appLocaleSnapshot
      : input.target === "translation"
        ? preference.appLocale
        : preference.learningLanguage;
    const prompt = input.target === "expression"
      ? buildCardExpressionPrompt({
          text: sourceText,
          languageCode: current.languageCode,
          appLocale: current.appLocaleSnapshot,
          difficulty: current.promptDifficultySnapshot,
          topicMaxChars: CARD_TOPIC_MAX_CHARS,
        })
      : buildCardContentGenerationPrompt({
          target: input.target,
          sourceText,
          languageCode: input.target === "auxiliary"
            ? contentLanguageCode(current, auxiliaryContentType)
            : preference.learningLanguage,
          appLocale: input.target === "auxiliary" ? current.appLocaleSnapshot : preference.appLocale,
          difficulty: current.promptDifficultySnapshot,
          auxiliaryPurpose: input.target === "auxiliary" && auxiliaryContentType === "reply"
            ? "reply_translation"
            : "supporting_text",
        });
    const maxOutputTokens = cardContentMaxOutputTokens(input.target, sourceText);
    const meteredPrompt = `${prompt.systemPrompt}\n${prompt.userPrompt}`;
    let output = "";
    let usage: Extract<ChatTextGenerationStreamEvent, { type: "done" }>["usage"];
    if (input.usageApiVersion === "v2") {
      if (!this.usageV2Service) throw new CardValidationError("V2 usage is unavailable");
      await this.usageV2Service.reserveTokens({
        userId: input.userId,
        requestId: input.requestId,
        feature: cardUsageFeature(input.target),
        estimatedTokens: estimateTokenReservation(meteredPrompt, maxOutputTokens),
        provider: this.aiProvider.providerName,
        model: this.aiProvider.modelName,
      });
    }
    const generate = () => this.aiProvider!.generateChatTextStream({
        userId: input.userId,
        text: prompt.userPrompt,
        // The provider prompt profile only accepts learning-language codes.
        // The explicit system prompt above controls the generated language;
        // translation/organization output is still stored with appLocale.
        languageCode: input.target === "auxiliary"
          ? contentLanguageCode(current, auxiliaryContentType)
          : preference.learningLanguage,
        appLocale: input.target === "auxiliary" ? current.appLocaleSnapshot : preference.appLocale,
        promptDifficulty: current.promptDifficultySnapshot,
        companionMode: "rewrite_only",
        systemPrompt: prompt.systemPrompt,
        rawUserPrompt: true,
        maxOutputTokens,
      }, (event) => {
        if (event.type === "delta") output += event.text;
        if (event.type === "done") usage = event.usage;
      });
    try {
      if (this.resourceGovernor) {
        await this.executeForegroundLlm(input.userId, input.requestId, `card.generate.${input.target}`, generate);
      }
      else await generate();
    } catch (error) {
      if (input.usageApiVersion === "v2") {
        if (output.length > 0) {
          await settleGeneratedUsage(this.usageV2Service!, input.userId, input.requestId, usage, meteredPrompt, output, this.aiProvider)
            .catch(async () => this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined));
        } else {
          await this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined);
        }
      }
      throw error;
    }
    if (input.usageApiVersion === "v2") {
      await settleGeneratedUsage(this.usageV2Service!, input.userId, input.requestId, usage, meteredPrompt, output, this.aiProvider);
    }
    output = output.trim();
    if (!output) {
      if (input.usageApiVersion === "v2") await this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined);
      throw new CardValidationError("Generated content is empty");
    }
    try {
      this.contentSafetyService?.assertAllowed(output, "output");
      await this.contentSafetyService?.assertAllowedRemote({
        text: output,
        stage: "output",
        requestId: input.requestId,
        userId: input.userId,
      });
    } catch (error) {
      if (input.usageApiVersion === "v2") {
        if (output.length > 0) {
          await settleGeneratedUsage(this.usageV2Service!, input.userId, input.requestId, usage, meteredPrompt, output, this.aiProvider)
            .catch(async () => this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined));
        } else {
          await this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined);
        }
      }
      throw error;
    }
    if (input.usageApiVersion !== "v2") {
      await this.entitlementService.consumeUpToLimit(
        input.userId,
        countCardCharacters(output),
        { dateKey: current.dateKey },
      );
    }
    if (input.target === "auxiliary") {
      if (!sourceHash || !auxiliarySourceSegments.length) throw new CardValidationError("No finalized learning content is available");
      let auxiliarySegments: Array<{ ordinal: number; text: string }>;
      try {
        auxiliarySegments = parseCardAuxiliaryOutput(output, auxiliarySourceSegments.map((segment) => segment.ordinal));
      } catch {
        throw new CardValidationError("Generated auxiliary content does not match the finalized expression segments");
      }
      let updated = await this.repository.saveContentAuxiliarySegments({
        entryId: current.id,
        userId: input.userId,
        contentType: auxiliaryContentType,
        contentVersion: sourceHash,
        auxiliarySegments,
        auxiliaryLanguageCode: generationLanguageCode,
        auxiliaryPromptVersion: auxiliaryContentType === "reply"
          ? CARD_REPLY_AUXILIARY_PROMPT_VERSION
          : CARD_CONTENT_AUXILIARY_PROMPT_VERSION,
      });
      if (!updated) throw new CardContentConflictError("The Card expression changed while auxiliary text was being generated");
      // Keep the legacy rewrite fields in sync so already released clients
      // continue to receive auxiliary Chinese while they migrate to blocks.
      if (auxiliaryContentType === "rewrite" && current.rewrittenText) {
        updated = await this.repository.saveAuxiliarySegments({
          entryId: current.id,
          userId: input.userId,
          expectedRewrittenText: current.rewrittenText,
          auxiliarySegments,
          auxiliaryLanguageCode: generationLanguageCode,
          auxiliarySourceHash: cardContentHash(current.rewrittenText),
        });
        if (!updated) throw new CardContentConflictError("The Card expression changed while auxiliary text was being generated");
      }
      return this.detail(input.userId, input.recordId);
    }
    let generatedContent = output;
    if (input.target === "expression") {
      try {
        generatedContent = parseCardExpressionOutput(output, CARD_TOPIC_MAX_CHARS).expression;
      } catch {
        throw new CardValidationError("Generated expression does not match the Card expression format");
      }
    }
    const patch: UpdateCardContentInput = input.target === "expression"
      ? { rewrittenText: generatedContent }
      : input.target === "translation"
        ? { translationText: generatedContent }
        : { replyText: generatedContent };
    const updated = await this.updateContent(input.userId, input.recordId, patch, {
      target: input.target,
      languageCode: generationLanguageCode,
      sourceHash,
    });
    if (input.target === "expression" || !updated.replyText) return updated;
    try {
      return await this.generateContent({
        ...input,
        requestId: `${input.requestId}_auxiliary`,
        target: "auxiliary",
        auxiliaryContentType: input.target === "reply" ? "reply" : "rewrite",
      });
    } catch (error) {
      console.warn("[card] automatic auxiliary generation failed", error);
      return updated;
    }
  }

  async generateImageDescriptions(input: {
    userId: string;
    requestId: string;
    recordId: string;
    imageId?: string;
    usageApiVersion: "v2";
    billingMode?: "user" | "platform";
    forceRegenerate?: boolean;
  }): Promise<CardRecordDetailView> {
    if (!this.aiProvider || !this.imageService) throw new CardValidationError("Image description generation is unavailable");
    if (this.aiProvider.supportsImageInput === false) throw new CardValidationError("The configured AI model does not support image input");
    const parsed = parseCardRecordId(input.recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const current = await this.repository.findByIdForUser(parsed.sourceId, input.userId);
    if (!current || current.clientId === TUTORIAL_CLIENT_ID || current.status !== "completed") throw new CardNotFoundError();
    const requestedImage = input.imageId
      ? current.images.find((image) => image.id === input.imageId)
      : undefined;
    if (input.imageId && !requestedImage) throw new CardNotFoundError();
    if (requestedImage?.descriptionStatus === "completed" && !input.forceRegenerate) return this.detail(input.userId, input.recordId);
    const images = requestedImage
      ? [requestedImage]
      : current.images.filter((image) => input.forceRegenerate || image.descriptionStatus !== "completed");
    if (!images.length) {
      return this.detail(input.userId, input.recordId);
    }
    if (!await this.repository.markImageDescriptionsPending(current.id, input.userId, images.map((image) => image.id))) {
      throw new CardTaskInProgressError("Image descriptions are already being generated");
    }
    type StagedDescription = {
      imageId: string;
      text: string;
      languageCode: string;
      segments: Array<{ ordinal: number; text: string }>;
    };
    const staged = images.flatMap((image): StagedDescription[] => !input.forceRegenerate && image.descriptionText?.trim()
      ? [{
          imageId: image.id,
          text: image.descriptionText.trim(),
          languageCode: image.descriptionLanguageCode ?? current.languageCode,
          segments: buildSegments(image.descriptionText.trim(), image.descriptionLanguageCode ?? current.languageCode)
            .map((segment) => ({ ordinal: segment.ordinal, text: segment.text })),
        }]
      : []);
    const failedImageIds: string[] = [];
    let firstFailure: unknown = null;
    const missing = input.forceRegenerate ? images : images.filter((image) => !image.descriptionText?.trim());

    const persistDescriptionTexts = async (descriptions: StagedDescription[]): Promise<void> => {
      if (input.forceRegenerate || !descriptions.length) return;
      const contentSegments = buildCardContentSegments(descriptions.map((description) => ({
        contentType: imageDescriptionContentType(description.imageId),
        text: description.text,
        languageCode: description.languageCode,
        sourceHash: cardContentHash(description.text),
      })));
      const saved = await this.repository.saveImageDescriptionTexts({
        entryId: current.id,
        userId: input.userId,
        descriptions: descriptions.map(({ imageId, text, languageCode }) => {
          const image = current.images.find((candidate) => candidate.id === imageId)!;
          return {
            imageId,
            text,
            languageCode,
            sourceHash: image.fileMd5 ?? cardContentHash(image.originalObjectKey),
            promptVersion: CARD_IMAGE_DESCRIPTION_PROMPT_VERSION,
            resultVersion: CARD_IMAGE_DESCRIPTION_RESULT_VERSION,
          };
        }),
        contentSegments,
      });
      if (!saved) throw new CardContentConflictError("The Card images changed while descriptions were being saved");
    };

    // Existing main descriptions (for example an auxiliary-only retry) remain
    // visible while the supporting text is regenerated.
    await persistDescriptionTexts(staged);

    if (missing.length) {
      // Generate at most two images at once. Each successful image is persisted
      // immediately, so a multi-image Card becomes useful progressively without
      // consuming every per-user LLM slot.
      for (let offset = 0; offset < missing.length; offset += 2) {
        const results = await Promise.all(missing.slice(offset, offset + 2).map(async (image, chunkIndex) => {
          try {
            const [description] = await this.generateImageDescriptionTexts({
              userId: input.userId,
              requestId: `${input.requestId}:descriptions:single:${offset + chunkIndex}`,
              operation: "card.generate.image_descriptions.single",
              images: [image],
              card: current,
              billingMode: input.billingMode,
            });
            if (!description) throw new CardValidationError("Generated image description is empty");
            await persistDescriptionTexts([description]);
            return { description, imageId: image.id, error: null };
          } catch (error) {
            return { description: null, imageId: image.id, error };
          }
        }));
        for (const result of results) {
          if (result.description) staged.push(result.description);
          else {
            firstFailure ??= result.error;
            failedImageIds.push(result.imageId);
          }
        }
      }
    }

    const stagedIds = new Set(staged.map((description) => description.imageId));
    for (const image of images) {
      if (!stagedIds.has(image.id) && !failedImageIds.includes(image.id)) failedImageIds.push(image.id);
    }
    const descriptionByImageId = new Map(staged.map((description) => [description.imageId, description]));
    const contentSegments = buildCardContentSegments([
        { contentType: "original", text: current.originalText, languageCode: current.languageCode, sourceHash: current.originalContentHash },
        { contentType: "rewrite", text: current.rewrittenText, languageCode: current.rewrittenLanguageCode ?? current.languageCode, sourceHash: current.rewrittenSourceHash },
        { contentType: "reply", text: current.replyText, languageCode: current.replyLanguageCode ?? current.languageCode, sourceHash: current.replySourceHash },
        ...current.images.map((image) => {
          const next = descriptionByImageId.get(image.id);
          const text = next?.text ?? image.descriptionText;
          return {
            contentType: imageDescriptionContentType(image.id),
            text,
            languageCode: next?.languageCode ?? image.descriptionLanguageCode ?? current.languageCode,
            sourceHash: text ? cardContentHash(text) : null,
          };
        }),
      ]);

    if (failedImageIds.length) {
      const failureMessage = firstFailure instanceof Error ? firstFailure.message : "IMAGE_DESCRIPTION_GENERATION_FAILED";
      await (input.forceRegenerate
        ? this.repository.restoreImageDescriptionsAfterRefreshFailure(current.id, input.userId, failedImageIds, failureMessage)
        : this.repository.markImageDescriptionsFailed(current.id, input.userId, failedImageIds, failureMessage)
      ).catch(() => null);
    }

    if (!staged.length) throw firstFailure ?? new CardValidationError("Generated image descriptions are empty");
    const flattened = staged.flatMap((description, imageIndex) => description.segments.map((segment) => ({
      imageIndex,
      localOrdinal: segment.ordinal,
      ordinal: 0,
      text: segment.text,
    }))).map((segment, ordinal) => ({ ...segment, ordinal }));
    try {
      const auxiliaryPrompt = buildCardContentGenerationPrompt({
        target: "auxiliary",
        sourceText: JSON.stringify(flattened.map(({ ordinal, text }) => ({ ordinal, text }))),
        languageCode: current.languageCode,
        appLocale: current.appLocaleSnapshot,
        difficulty: current.promptDifficultySnapshot,
      });
      const auxiliaryOutput = await this.generateMeteredText({
        userId: input.userId,
        requestId: `${input.requestId}:auxiliary`,
        operation: "card.generate.image_description_auxiliary",
        feature: "organization",
        systemPrompt: auxiliaryPrompt.systemPrompt,
        userPrompt: auxiliaryPrompt.userPrompt,
        languageCode: current.languageCode,
        appLocale: current.appLocaleSnapshot,
        difficulty: current.promptDifficultySnapshot,
        maxOutputTokens: cardContentMaxOutputTokens("auxiliary", auxiliaryPrompt.userPrompt),
        temperature: 0.2,
        usageMetadata: {
          stage: "image_auxiliary",
          descriptionCount: staged.length,
          sentenceCount: flattened.length,
        },
        billingMode: input.billingMode,
      });
      const auxiliary = parseCardAuxiliaryOutput(auxiliaryOutput, flattened.map((segment) => segment.ordinal));
      const auxiliaryByOrdinal = new Map(auxiliary.map((segment) => [segment.ordinal, segment.text]));
      const completed = staged.map((description, imageIndex) => ({
        imageId: description.imageId,
        text: description.text,
        languageCode: description.languageCode,
        sourceHash: current.images.find((image) => image.id === description.imageId)?.fileMd5
          ?? cardContentHash(current.images.find((image) => image.id === description.imageId)!.originalObjectKey),
        promptVersion: CARD_IMAGE_DESCRIPTION_PROMPT_VERSION,
        resultVersion: CARD_IMAGE_DESCRIPTION_RESULT_VERSION,
        auxiliarySegments: flattened
          .filter((segment) => segment.imageIndex === imageIndex)
          .map((segment) => ({ ordinal: segment.localOrdinal, text: auxiliaryByOrdinal.get(segment.ordinal) ?? "" }))
          .filter((segment) => segment.text),
        auxiliaryLanguageCode: current.appLocaleSnapshot,
        auxiliaryPromptVersion: CARD_IMAGE_AUXILIARY_PROMPT_VERSION,
      }));
      const saved = await this.repository.saveImageDescriptions({
        entryId: current.id,
        userId: input.userId,
        descriptions: completed,
        contentSegments,
      });
      if (!saved) throw new CardContentConflictError("The Card images changed while auxiliary text was being saved");
    } catch (error) {
      const failureMessage = error instanceof Error ? error.message : "IMAGE_DESCRIPTION_AUXILIARY_FAILED";
      await (input.forceRegenerate
        ? this.repository.restoreImageDescriptionsAfterRefreshFailure(
            current.id,
            input.userId,
            staged.map((description) => description.imageId),
            failureMessage,
          )
        : this.repository.markImageDescriptionAuxiliaryFailed(
            current.id,
            input.userId,
            staged.map((description) => description.imageId),
            failureMessage,
          )
      ).catch(() => null);
      throw error;
    }
    if (failedImageIds.length) throw firstFailure ?? new Error("IMAGE_DESCRIPTION_PARTIAL_FAILURE");
    return this.detail(input.userId, input.recordId);
  }

  private async generateImageDescriptionTexts(input: {
    userId: string;
    requestId: string;
    operation: string;
    images: CardEntryEntity["images"];
    card: CardEntryEntity;
    billingMode?: "user" | "platform";
  }): Promise<Array<{ imageId: string; text: string; languageCode: string; segments: Array<{ ordinal: number; text: string }> }>> {
    // Send image bytes to the provider instead of asking it to fetch a private COS URL.
    // Some inference regions cannot reach COS reliably, while data URLs are supported by
    // all image-capable providers used here. Prefer the already-generated thumbnail to
    // keep request size and visual-token cost bounded.
    const imageInputs = await Promise.all(input.images.map((image) => this.imageService!.aiInputDataUrl(image)));
    const prompt = buildCardImageDescriptionPrompt({
      imageCount: input.images.length,
      languageCode: input.card.languageCode,
      difficulty: input.card.promptDifficultySnapshot,
      userText: input.card.originalText,
    });
    const output = await this.generateMeteredText({
      userId: input.userId,
      requestId: input.requestId,
      operation: input.operation,
      feature: "organization",
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      languageCode: input.card.languageCode,
      appLocale: input.card.appLocaleSnapshot,
      difficulty: input.card.promptDifficultySnapshot,
      maxOutputTokens: Math.min(1_200, Math.max(320, input.images.length * 220)),
      temperature: 0.2,
      imageUrls: imageInputs,
      usageMetadata: {
        stage: "image_description",
        imageDescriptionMode: input.images.length > 1 ? "batch" : "single",
        totalImagePixels: input.images.reduce((total, image) => total + image.width * image.height, 0),
        maxImageLongEdge: Math.max(...input.images.map((image) => Math.max(image.width, image.height))),
      },
      billingMode: input.billingMode,
    });
    return parseCardImageDescriptionOutput(output, input.images.length, input.card.languageCode).map((description) => ({
      imageId: input.images[description.index]!.id,
      text: description.text,
      languageCode: input.card.languageCode,
      segments: description.segments,
    }));
  }

  private async generateMeteredText(input: {
    userId: string;
    requestId: string;
    operation: string;
    feature: "rewrite" | "organization";
    systemPrompt: string;
    userPrompt: string;
    languageCode: string;
    appLocale: string;
    difficulty: string;
    maxOutputTokens: number;
    temperature?: number;
    imageUrls?: string[];
    usageMetadata?: Record<string, string | number | boolean | null>;
    billingMode?: "user" | "platform";
  }): Promise<string> {
    if (!this.aiProvider || (input.billingMode !== "platform" && !this.usageV2Service)) throw new CardValidationError("Card generation is unavailable");
    const meteredPrompt = `${input.systemPrompt}\n${input.userPrompt}`;
    if (input.billingMode !== "platform") await this.usageV2Service!.reserveTokens({
      userId: input.userId,
      requestId: input.requestId,
      feature: input.feature,
      estimatedTokens: estimateTokenReservation(meteredPrompt, input.maxOutputTokens),
      provider: this.aiProvider.providerName,
      model: this.aiProvider.modelName,
      metadata: {
        operation: input.operation,
        imageCount: input.imageUrls?.length ?? 0,
        ...input.usageMetadata,
      },
    });
    let output = "";
    let usage: Extract<ChatTextGenerationStreamEvent, { type: "done" }>["usage"];
    let settled = false;
    let modelDurationMs: number | null = null;
    try {
      const modelStartedAt = Date.now();
      try {
        await this.executeForegroundLlm(input.userId, input.requestId, input.operation, () => this.aiProvider!.generateChatTextStream({
          userId: input.userId,
          text: input.userPrompt,
          languageCode: input.languageCode,
          appLocale: input.appLocale,
          promptDifficulty: input.difficulty,
          companionMode: "rewrite_only",
          systemPrompt: input.systemPrompt,
          rawUserPrompt: true,
          maxOutputTokens: input.maxOutputTokens,
          temperature: input.temperature,
          imageUrls: input.imageUrls,
        }, (event) => {
          if (event.type === "delta") output += event.text;
          if (event.type === "done") usage = event.usage;
        }));
      } finally {
        modelDurationMs = Date.now() - modelStartedAt;
      }
      output = output.trim();
      if (!output) throw new CardValidationError("Generated content is empty");
      this.contentSafetyService?.assertAllowed(output, "output");
      await this.contentSafetyService?.assertAllowedRemote({
        text: output,
        stage: "output",
        requestId: input.requestId,
        userId: input.userId,
      });
      if (input.billingMode !== "platform") await settleGeneratedUsage(
        this.usageV2Service!,
        input.userId,
        input.requestId,
        usage,
        meteredPrompt,
        output,
        this.aiProvider,
        (input.imageUrls?.length ?? 0) * 1_200,
        { operation: input.operation, imageCount: input.imageUrls?.length ?? 0, providerUsageReported: Boolean(usage), ...input.usageMetadata, modelDurationMs },
      ); else await this.logPlatformImageUsage({ ...input, usageMetadata: { ...input.usageMetadata, modelDurationMs } }, usage, meteredPrompt, output, "success");
      settled = true;
      return output;
    } catch (error) {
      if (!settled) {
        if (input.billingMode === "platform") {
          await this.logPlatformImageUsage({ ...input, usageMetadata: { ...input.usageMetadata, modelDurationMs } }, usage, meteredPrompt, output, "failed", error);
        } else if (output) {
          await settleGeneratedUsage(
            this.usageV2Service!,
            input.userId,
            input.requestId,
            usage,
            meteredPrompt,
            output,
            this.aiProvider,
            (input.imageUrls?.length ?? 0) * 1_200,
            { operation: input.operation, imageCount: input.imageUrls?.length ?? 0, providerUsageReported: Boolean(usage), ...input.usageMetadata, modelDurationMs },
          )
            .catch(async () => this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined));
        } else {
          await this.usageV2Service!.releaseTokens(input.userId, input.requestId).catch(() => undefined);
        }
      }
      throw error;
    }
  }

  private async logPlatformImageUsage(
    input: {
      userId: string;
      requestId: string;
      operation: string;
      feature: string;
      imageUrls?: string[];
      usageMetadata?: Record<string, string | number | boolean | null>;
    },
    usage: Extract<ChatTextGenerationStreamEvent, { type: "done" }>["usage"],
    prompt: string,
    output: string,
    status: "success" | "failed",
    error?: unknown,
  ): Promise<void> {
    const fallbackImageTokens = (input.imageUrls?.length ?? 0) * 1_200;
    const inputTokens = usage?.inputTokens ?? Math.ceil(Array.from(prompt).length / 2) + fallbackImageTokens;
    const outputTokens = usage?.outputTokens ?? Math.ceil(Array.from(output).length / 2);
    const metadata = {
      billingMode: "platform",
      operation: input.operation,
      imageCount: input.imageUrls?.length ?? 0,
      inputTokens,
      outputTokens,
      meteringSource: usage ? "provider" : "estimate",
      provider: this.aiProvider?.providerName,
      model: this.aiProvider?.modelName,
      ...input.usageMetadata,
      ...safeEnrichmentErrorMetadata(error),
    };
    await Promise.all([
      this.aiUsageEventRepository?.upsert({
        requestId: input.requestId,
        userId: input.userId,
        billingMode: "platform",
        operation: input.operation,
        feature: input.feature,
        status,
        inputTokens,
        outputTokens,
        imageCount: input.imageUrls?.length ?? 0,
        meteringSource: usage ? "provider" : "estimate",
        provider: this.aiProvider?.providerName ?? null,
        model: this.aiProvider?.modelName ?? null,
        metadata: input.usageMetadata,
        errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : null,
        errorMessage: platformAiErrorMessage(error),
      }) ?? Promise.resolve(),
      this.systemEventLogRepository?.create({
        requestId: input.requestId,
        userId: input.userId,
        module: "card",
        event: "card.image_ai_usage",
        level: status === "success" ? "info" : "warn",
        status,
        errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : null,
        errorMessage: platformAiErrorMessage(error),
        metadata,
      }) ?? Promise.resolve(),
    ]).catch(() => undefined);
  }

  async saveContent(input: {
    userId: string;
    requestId: string;
    recordId: string;
    body: SaveCardContentInput;
    usageApiVersion: "v2";
  }): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(input.recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const current = await this.repository.findByIdForUser(parsed.sourceId, input.userId);
    if (!current || current.clientId === TUTORIAL_CLIENT_ID || current.status !== "completed") throw new CardNotFoundError();

    const originalText = normalizeCardBodyText(input.body.originalText);
    if (!originalText || countCardCharacters(originalText) > this.limits.contentMaxChars) {
      throw new CardValidationError("Invalid original content");
    }
    const selectedTargets = current.mode === "corpus" ? [] : Array.from(new Set(input.body.selectedTargets));
    if (selectedTargets.some((target) => target !== "expression" && target !== "translation" && target !== "reply")) {
      throw new CardValidationError("Invalid generation target");
    }
    const originalChanged = normalizeCardContent(originalText) !== normalizeCardContent(current.originalText);
    const patch: UpdateCardContentInput = {
      ...(Object.prototype.hasOwnProperty.call(input.body, "title") ? { title: input.body.title } : {}),
      ...(Object.prototype.hasOwnProperty.call(input.body, "collectionId") ? { collectionId: input.body.collectionId } : {}),
      originalText,
      ...(!selectedTargets.includes("expression") ? { rewrittenText: null } : {}),
      ...(!selectedTargets.includes("translation") ? { translationText: null } : {}),
      ...(!selectedTargets.includes("reply") ? { replyText: null } : {}),
    };
    let detail = await this.updateContent(input.userId, input.recordId, patch);
    const existing = {
      expression: current.rewrittenText,
      translation: current.translationText,
      reply: current.replyText,
    };
    for (const target of selectedTargets) {
      if (!originalChanged && existing[target]) continue;
      detail = await this.generateContent({
        userId: input.userId,
        requestId: `${input.requestId}:${target}`,
        recordId: input.recordId,
        target,
        usageApiVersion: input.usageApiVersion,
      });
    }
    return detail;
  }

  async generateDraftContent(input: {
    userId: string;
    requestId: string;
    target: CardGeneratedContentTarget;
    sourceText: string;
    usageApiVersion: "v2";
  }): Promise<{ text: string }> {
    if (!this.aiProvider) throw new CardValidationError("Card generation is unavailable");
    const sourceText = normalizeCardBodyText(input.sourceText);
    if (!sourceText || countCardCharacters(sourceText) > this.limits.contentMaxChars) {
      throw new CardValidationError("Invalid generation source");
    }
    const preference = await this.userPreferenceRepository.getByUserId(input.userId);
    const dateKey = formatDateKeyInTimeZone(new Date());
    if (input.usageApiVersion !== "v2") {
      await this.entitlementService.assertCanUse(input.userId, 1, { dateKey });
    }
    const prompt = input.target === "expression"
      ? buildCardExpressionPrompt({
          text: sourceText,
          languageCode: preference.learningLanguage,
          appLocale: preference.appLocale,
          difficulty: preference.promptDifficulty,
          topicMaxChars: CARD_TOPIC_MAX_CHARS,
        })
      : buildCardContentGenerationPrompt({
          target: input.target,
          sourceText,
          languageCode: preference.learningLanguage,
          appLocale: preference.appLocale,
          difficulty: preference.promptDifficulty,
        });
    const maxOutputTokens = cardContentMaxOutputTokens(input.target, sourceText);
    const meteredPrompt = `${prompt.systemPrompt}\n${prompt.userPrompt}`;
    let output = "";
    let usage: Extract<ChatTextGenerationStreamEvent, { type: "done" }>["usage"];
    if (input.usageApiVersion === "v2") {
      if (!this.usageV2Service) throw new CardValidationError("V2 usage is unavailable");
      await this.usageV2Service.reserveTokens({
        userId: input.userId,
        requestId: input.requestId,
        feature: cardUsageFeature(input.target),
        estimatedTokens: estimateTokenReservation(meteredPrompt, maxOutputTokens),
        provider: this.aiProvider.providerName,
        model: this.aiProvider.modelName,
      });
    }
    const generate = () => this.aiProvider!.generateChatTextStream({
        userId: input.userId,
        text: prompt.userPrompt,
        languageCode: preference.learningLanguage,
        appLocale: preference.appLocale,
        promptDifficulty: preference.promptDifficulty,
        companionMode: "rewrite_only",
        systemPrompt: prompt.systemPrompt,
        rawUserPrompt: true,
        maxOutputTokens,
      }, (event) => {
        if (event.type === "delta") output += event.text;
        if (event.type === "done") usage = event.usage;
      });
    try {
      if (this.resourceGovernor) {
        await this.executeForegroundLlm(input.userId, input.requestId, `card.preview.${input.target}`, generate);
      }
      else await generate();
    } catch (error) {
      if (output.length > 0) {
        await settleGeneratedUsage(this.usageV2Service!, input.userId, input.requestId, usage, meteredPrompt, output, this.aiProvider)
          .catch(async () => this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined));
      } else {
        await this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined);
      }
      throw error;
    }
    if (input.usageApiVersion === "v2") {
      await settleGeneratedUsage(this.usageV2Service!, input.userId, input.requestId, usage, meteredPrompt, output, this.aiProvider);
    }
    output = output.trim();
    if (!output) {
      if (input.usageApiVersion === "v2") await this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined);
      throw new CardValidationError("Generated content is empty");
    }
    try {
      this.contentSafetyService?.assertAllowed(output, "output");
      await this.contentSafetyService?.assertAllowedRemote({ text: output, stage: "output", requestId: input.requestId, userId: input.userId });
    } catch (error) {
      if (input.usageApiVersion === "v2") await this.usageV2Service?.releaseTokens(input.userId, input.requestId).catch(() => undefined);
      throw error;
    }
    if (input.usageApiVersion !== "v2") {
      await this.entitlementService.consumeUpToLimit(input.userId, countCardCharacters(output), { dateKey });
    }
    if (input.target === "expression") {
      try {
        return { text: parseCardExpressionOutput(output, CARD_TOPIC_MAX_CHARS).expression };
      } catch {
        throw new CardValidationError("Generated expression does not match the Card expression format");
      }
    }
    return { text: output };
  }

  private async executeForegroundLlm<T>(
    userId: string,
    requestId: string,
    operation: string,
    task: () => Promise<T>,
  ): Promise<T> {
    if (!this.resourceGovernor) return task();
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.resourceGovernor.execute("llm", userId, task, { requestId, operation });
      } catch (error) {
        const retryDelayMs = FOREGROUND_LLM_RETRY_DELAYS_MS[attempt];
        const concurrencyLimited = error instanceof ResourceLimitedError
          && (error.scope === "user_concurrency" || error.scope === "global_concurrency");
        if (!concurrencyLimited || retryDelayMs === undefined) throw error;
        await delay(retryDelayMs);
      }
    }
  }

  async listDate(userId: string, dateKey: string): Promise<CardRecordSummaryView[]> {
    assertDateKey(dateKey);
    const entries = await this.repository.listByUserDate(userId, dateKey, 200);
    return Promise.all(entries.map((entry) => this.summaryWithImage(entry)));
  }

  async listLibrary(
    userId: string,
    collectionId: string | null | undefined,
    limit: number,
    offset = 0,
    fromDateKey?: string,
  ): Promise<CardRecordSummaryView[]> {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 100;
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    if (fromDateKey) assertDateKey(fromDateKey);
    const entries = await this.repository.listByUser(userId, collectionId, safeLimit, safeOffset, fromDateKey);
    return Promise.all(entries.map((entry) => this.summaryWithImage(entry)));
  }

  async listLibraryPage(userId: string, input: {
    collectionId: string | null | undefined;
    dateKey?: string;
    fromDateKey?: string;
    limit?: number;
    cursor?: string;
    sort?: "newest" | "oldest";
    shuffleSeed?: string;
    tutorial?: boolean;
    favoritesOnly?: boolean;
    media?: "with" | "without";
    /** Learning-progress filter (see cardMatchesPracticeFilter). */
    practice?: CardPracticeFilter;
  }) {
    if (input.shuffleSeed && !/^[a-zA-Z0-9-]{1,64}$/.test(input.shuffleSeed)) throw new CardValidationError("Invalid shuffle seed");
    if (input.dateKey) assertDateKey(input.dateKey);
    if (input.fromDateKey) assertDateKey(input.fromDateKey);
    if (input.dateKey && input.fromDateKey) throw new CardValidationError("Conflicting Card date filters");
    const configuredMax = Math.max(1, Math.min(50, Math.floor(this.listPageSizeMax)));
    const requestedLimit = Number.isFinite(input.limit) ? Math.floor(input.limit!) : configuredMax;
    const limit = Math.max(1, Math.min(configuredMax, requestedLimit));
    const filtered = Boolean(input.favoritesOnly || input.media || input.practice);
    const tutorial = input.tutorial && !input.cursor && input.collectionId === undefined && !input.dateKey && !input.fromDateKey && !filtered
      ? await this.bootstrap(userId, true) : [];
    const cursor = input.cursor ? decodeCardCursor(input.cursor) : undefined;
    if (cursor && cursor.shuffleSeed !== input.shuffleSeed) throw new CardValidationError("Card cursor belongs to a different shuffle round");
    const query = {
      userId,
      collectionId: input.collectionId,
      dateKey: input.dateKey,
      fromDateKey: input.fromDateKey,
      sortDirection: input.sort === "oldest" ? "asc" as const : "desc" as const,
      shuffleSeed: input.shuffleSeed,
      includeLegacySamples: !input.tutorial,
      favoritesOnly: input.favoritesOnly,
      media: input.media,
    };
    const toPage = async (pageEntries: CardEntryEntity[], last: CardEntryEntity | undefined) => ({
      items: [...tutorial, ...await Promise.all(pageEntries.map((entry) => this.summaryWithImage(entry)))],
      nextCursor: last ? encodeCardCursor(last.recordedAt, last.id, input.shuffleSeed) : null,
      shuffleSeed: input.shuffleSeed ?? null,
    });
    if (!input.practice) {
      const entries = await this.repository.listPageByUser({ ...query, limit: limit + 1, cursor });
      const hasMore = entries.length > limit;
      const pageEntries = entries.slice(0, limit);
      return toPage(pageEntries, hasMore ? pageEntries[pageEntries.length - 1] : undefined);
    }
    // Progress lives in practice JSON, so filter in the service: scan a few
    // bounded batches, then hand back a cursor after the last row examined.
    const practice = input.practice;
    const matches: CardEntryEntity[] = [];
    let scanCursor = cursor;
    let lastScanned: CardEntryEntity | undefined;
    let exhausted = false;
    for (let round = 0; round < 4 && matches.length <= limit; round += 1) {
      const batch = await this.repository.listPageByUser({ ...query, limit: PRACTICE_FILTER_BATCH, cursor: scanCursor });
      for (const entry of batch) {
        lastScanned = entry;
        if (cardMatchesPracticeFilter(cardPracticeSummary(entry), practice)) matches.push(entry);
        if (matches.length > limit) break;
      }
      if (batch.length < PRACTICE_FILTER_BATCH && matches.length <= limit) { exhausted = true; break; }
      if (lastScanned) scanCursor = { createdAt: lastScanned.recordedAt, id: lastScanned.id, shuffleSeed: input.shuffleSeed };
    }
    if (matches.length > limit) return toPage(matches.slice(0, limit), matches[limit - 1]);
    return toPage(matches, exhausted ? undefined : lastScanned);
  }

  async podcastRange(userId: string, fromDateKey: string, toDateKey: string) {
    assertDateKey(fromDateKey);
    assertDateKey(toDateKey);
    if (fromDateKey > toDateKey) throw new CardValidationError("Invalid podcast date range");
    const ids = await this.repository.listPodcastCardIds(userId, fromDateKey, toDateKey);
    return { recordIds: ids.map((id) => cardRecordId("card", id)) };
  }

  async listDateKeys(userId: string, fromDateKey: string, toDateKey: string): Promise<string[]> {
    assertDateKey(fromDateKey);
    assertDateKey(toDateKey);
    if (fromDateKey > toDateKey) throw new CardValidationError("Invalid date range");
    return this.repository.listDateKeysByUser(userId, fromDateKey, toDateKey);
  }

  async calendarSummary(userId: string, fromDateKey: string, toDateKey: string, includeLifetime = false, includePractice = false) {
    assertDateKey(fromDateKey);
    assertDateKey(toDateKey);
    if (fromDateKey > toDateKey) throw new CardValidationError("Invalid calendar range");
    if (dateRangeDays(fromDateKey, toDateKey) > 370) throw new CardValidationError("Calendar range is too large");
    const [aggregated, firstRecordDateKey, lifetimeTotals, practice, covers] = await Promise.all([
      this.repository.aggregateCalendarByDate(userId, fromDateKey, toDateKey),
      this.repository.findEarliestCompletedDateKey(userId),
      includeLifetime ? this.repository.calendarLifetimeTotals(userId) : undefined,
      includePractice ? this.repository.practiceHistory(userId).then(practiceTotals) : undefined,
      this.imageService ? this.repository.firstImageByDate(userId, fromDateKey, toDateKey).catch(() => []) : Promise.resolve([]),
    ]);
    // Each day's first photo, shown in the calendar instead of a plain heat cell.
    const coverUrls = new Map(await Promise.all(covers.map(async ({ dateKey, image }) => {
      try { return [dateKey, (await this.imageService!.views(image)).thumbnail.url] as const; } catch { return [dateKey, null] as const; }
    })));
    const days = aggregated.map((day) => ({ ...day, coverUrl: coverUrls.get(day.dateKey) ?? null }));
    return {
      fromDateKey,
      toDateKey,
      firstRecordDateKey,
      ...(lifetimeTotals ? { lifetimeTotals } : {}),
      ...(practice ? { practice } : {}),
      totals: {
        cardCount: days.reduce((sum, day) => sum + day.cardCount, 0),
        originalChars: days.reduce((sum, day) => sum + day.originalChars, 0),
        recordedDays: days.length,
      },
      days,
    };
  }

  async listRecent(userId: string, beforeDateKey: string, limit: number): Promise<CardRecordSummaryView[]> {
    assertDateKey(beforeDateKey);
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(2, Math.floor(limit)))
      : 2;
    const entries = await this.repository.listRecentCompleted(userId, beforeDateKey, safeLimit);
    const records = (await Promise.all(entries.map((entry) => this.summaryWithImage(entry))))
      .filter((entry) => !entry.isSample)
      .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt) || right.id.localeCompare(left.id))
      .slice(0, safeLimit);
    return records;
  }

  async detail(userId: string, recordId: string, phraseRecommendationContentType?: CardLearningContentType): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    let entry = await this.repository.findByIdForUser(parsed.sourceId, userId);
    if (!entry || entry.status !== "completed" || (!entry.originalText && !entry.rewrittenText && !entry.images.length)) {
      throw new CardNotFoundError();
    }
    if (entry.images.some((image) => image.descriptionStatus !== "completed" && image.descriptionStatus !== "not_requested")) {
      await this.repository.enqueueImageDescriptionJobs(entry.id, userId, 200).catch(() => undefined);
    }
    if (!contentSegmentsUseCurrentVersion(entry)) {
      const cardLanguageCode = entry.languageCode;
      const expectedContentSegments = buildCardContentSegments([
        {
          contentType: "original",
          text: entry.originalText,
          languageCode: entry.originalText
            ? inferLearningTextLanguage(entry.originalText, entry.appLocaleSnapshot)
            : entry.appLocaleSnapshot,
          sourceHash: entry.originalContentHash,
        },
        {
          contentType: "rewrite",
          text: entry.rewrittenText,
          languageCode: entry.rewrittenLanguageCode ?? entry.languageCode,
          sourceHash: entry.rewrittenSourceHash,
        },
        {
          contentType: "reply",
          text: entry.replyText,
          languageCode: entry.replyLanguageCode ?? entry.languageCode,
          sourceHash: entry.replySourceHash,
        },
        ...entry.images.map((image) => ({
          contentType: imageDescriptionContentType(image.id),
          text: image.descriptionText,
          languageCode: image.descriptionLanguageCode ?? cardLanguageCode,
          sourceHash: image.descriptionText ? cardContentHash(image.descriptionText) : null,
        })),
      ]);
      const refreshed = await this.repository.refreshContentSegments({
        entryId: entry.id,
        userId,
        contentSegments: expectedContentSegments,
      });
      if (!refreshed) throw new CardNotFoundError();
      entry = refreshed;
    }
    const [practiceState, entitlement] = await Promise.all([
      this.repository.findPracticeState(userId, entry.id),
      this.entitlementService.getCurrentEntitlement(userId),
    ]);
    const contentTypes: CardLearningContentType[] = [
      "original",
      "rewrite",
      "reply",
      ...entry.images.filter((image) => image.descriptionText).map((image) => imageDescriptionContentType(image.id)),
    ];
    const alignedOriginalGroups = rewriteAlignedOriginalGroups(entry);
    const alignedOriginalSegments = alignedOriginalGroups.map((group) => ({
      ordinal: group.targetOrdinals[group.targetOrdinals.length - 1]!,
      text: group.text,
      startUtf16: group.startUtf16,
      endUtf16: group.endUtf16,
    }));
    const alignedOriginalLanguageCode = entry.originalText
      ? inferLearningTextLanguage(entry.originalText, entry.appLocaleSnapshot)
      : null;
    const contentBlocks = await Promise.all(contentTypes.flatMap((typedContentType) => {
      const segments = entry.contentSegments.filter((segment) => segment.contentType === typedContentType);
      if (!segments.length) return [];
      const contentVersion = segments[0]!.contentVersion;
      const text = contentText(entry, typedContentType);
      if (!text) return [];
      const image = typedContentType.startsWith("image:")
        ? entry.images.find((candidate) => imageDescriptionContentType(candidate.id) === typedContentType)
        : null;
      const segmentAuxiliary = segments.flatMap((segment) => segment.auxiliaryText
        ? [{ ordinal: segment.ordinal, text: segment.auxiliaryText }]
        : []);
      const auxiliarySegments = segmentAuxiliary.length
        ? segmentAuxiliary
        : typedContentType === "rewrite"
          ? normalizeAuxiliarySegments(entry.auxiliarySegments)
          : image ? normalizeAuxiliarySegments(image.descriptionAuxiliarySegments) : [];
      const auxiliaryLanguageCode = segments.find((segment) => segment.auxiliaryLanguageCode)?.auxiliaryLanguageCode
        ?? (typedContentType === "rewrite" ? entry.auxiliaryLanguageCode : image?.descriptionAuxiliaryLanguageCode)
        ?? null;
      const learningAccess = typedContentType !== "original"
        ? "enabled" as const
        : !entitlement.isPro
          ? "pro_required" as const
          : isEntireTargetLanguageText(text, contentLanguageCode(entry, typedContentType))
            ? "enabled" as const
            : "language_mismatch" as const;
      return [this.repository.findContentPracticeState(userId, entry.id, typedContentType).then((state) => ({
        contentType: typedContentType,
        contentVersion,
        text,
        languageCode: contentLanguageCode(entry, typedContentType),
        segments: segments.map((segment) => ({
          id: segment.id,
          ordinal: segment.ordinal,
          text: segment.text,
          startUtf16: segment.startUtf16,
          endUtf16: segment.endUtf16,
        })),
        practice: entry.clientId === TUTORIAL_CLIENT_ID ? tutorialPractice(segments, entry.languageCode) : state?.contentVersion === contentVersion ? toPracticeView(state) : null,
        auxiliarySegments,
        auxiliaryLanguageCode,
        alignedOriginalSegments: typedContentType === "rewrite" ? alignedOriginalSegments : [],
        alignedOriginalGroups: typedContentType === "rewrite" ? alignedOriginalGroups : [],
        alignedOriginalLanguageCode: typedContentType === "rewrite" ? alignedOriginalLanguageCode : null,
        learningAccess,
      }))];
    }));
    const imageViews = this.imageService
      ? await Promise.all(entry.images.map((image) => this.imageService!.views(image)))
      : [];
    return {
      ...toSummary(entry, this.limits.topicMaxChars),
      mode: entry.mode,
      thumbnail: imageViews[0]?.thumbnail ?? null,
      status: "completed",
      link: entry.linkUrl && entry.linkProvider ? { url: entry.linkUrl, provider: entry.linkProvider, title: entry.linkTitle ?? null } : null,
      capturedAt: (entry.capturedAt ?? entry.images.find((image) => image.capturedAt)?.capturedAt ?? null)?.toISOString() ?? null,
      originalText: entry.originalText ?? "",
      rewrittenText: entry.rewrittenText,
      rewrittenLanguageCode: entry.rewrittenLanguageCode,
      translationText: entry.translationText,
      translationLanguageCode: entry.translationLanguageCode,
      auxiliarySegments: normalizeAuxiliarySegments(entry.auxiliarySegments),
      auxiliaryLanguageCode: entry.auxiliaryLanguageCode,
      replyText: entry.replyText,
      replyLanguageCode: entry.replyLanguageCode,
      phraseRecommendation: toPhraseRecommendationView(entry, contentBlocks, phraseRecommendationContentType),
      rewriteSegments: entry.segments.map((segment) => ({
        id: segment.id,
        ordinal: segment.ordinal,
        text: segment.text,
        startUtf16: segment.startUtf16,
        endUtf16: segment.endUtf16,
      })),
      contentBlocks,
      images: imageViews.map((views) => ({ ...views.image, thumbnail: views.thumbnail })),
      image: imageViews[0] ? { ...imageViews[0].image, thumbnail: imageViews[0].thumbnail } : null,
      practice: toPracticeView(practiceState),
    };
  }

  async taskStatus(userId: string, recordId: string): Promise<CardTaskStatusView> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const entry = await this.repository.findByIdForUser(parsed.sourceId, userId);
    if (!entry || entry.status === "deleted") throw new CardNotFoundError();
    return {
      recordId,
      status: entry.status,
      message: entry.status === "failed" ? "发送失败，请稍后重试" : null,
    };
  }

  /** The user opened ("met") this card again. Returns the new count. */
  async recordEncounter(userId: string, recordId: string): Promise<{ encounterCount: number }> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const count = await this.repository.recordEncounter(userId, parsed.sourceId, new Date());
    if (count === null) throw new CardNotFoundError();
    return { encounterCount: count };
  }

  async setFavorite(userId: string, recordId: string, favorited: boolean): Promise<{ favorited: boolean }> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const updated = await this.repository.setFavorite(userId, parsed.sourceId, favorited ? new Date() : null);
    if (!updated) throw new CardNotFoundError();
    return { favorited };
  }

  async delete(userId: string, recordId: string): Promise<void> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const deleted = await this.repository.markDeleted(parsed.sourceId, userId, new Date());
    if (!deleted) throw new CardNotFoundError();
  }

  async trash(userId: string): Promise<CardRecordSummaryView[]> {
    const expiresBefore = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    while (await this.repository.deleteExpiredTrash(expiresBefore) === 500) {
      // Expired cards are deleted in bounded batches to keep each transaction small.
    }
    const entries = await this.repository.listDeletedByUser(userId);
    return Promise.all(entries.map((entry) => {
      // Deleted cards are still valid, user-visible cards while they are in the
      // trash. The regular summary mapper intentionally rejects `deleted`, so
      // expose them as completed summaries without mutating the stored state.
      const visibleEntry: CardEntryEntity = { ...entry, status: "completed" };
      return this.summaryWithImage(visibleEntry)
        .catch(() => toSummary(visibleEntry, this.limits.topicMaxChars));
    }));
  }

  async restore(userId: string, recordId: string): Promise<void> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card" || !await this.repository.restoreDeleted(parsed.sourceId, userId)) throw new CardNotFoundError();
  }

  async permanentlyDelete(userId: string, recordId: string): Promise<void> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card" || !await this.repository.permanentlyDelete(parsed.sourceId, userId)) throw new CardNotFoundError();
  }

  async replaceImage(userId: string, recordId: string, imageUploadId: string | null): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    if (imageUploadId !== null && (!imageUploadId.trim() || imageUploadId.length > 128)) {
      throw new CardValidationError("Invalid image upload id");
    }
    if (imageUploadId !== null) {
      const current = await this.repository.findByIdForUser(parsed.sourceId, userId);
      if (!current || current.clientId === TUTORIAL_CLIENT_ID || current.status !== "completed") throw new CardNotFoundError();
    }
    try {
      const updated = await this.repository.replaceEntryImage({
        entryId: parsed.sourceId,
        userId,
        imageUploadId: imageUploadId?.trim() ?? null,
      });
      if (!updated) throw new CardNotFoundError();
    } catch (error) {
      if (error instanceof Error && error.message === "CARD_IMAGE_NOT_READY") {
        throw new CardImageNotReadyError("Image upload is not ready");
      }
      if (error instanceof Error && error.message === "CARD_IMAGE_QUOTA_EXCEEDED") {
        throw new CardImageLimitExceededError("Cloud image quota exceeded");
      }
      throw error;
    }
    return this.detail(userId, recordId);
  }

  async appendImage(userId: string, recordId: string, imageUploadId: string): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card" || !imageUploadId.trim()) throw new CardValidationError("Invalid image");
    const current = await this.repository.findByIdForUser(parsed.sourceId, userId);
    if (!current || current.clientId === TUTORIAL_CLIENT_ID || current.status !== "completed") throw new CardNotFoundError();
    const trimmedImageUploadId = imageUploadId.trim();
    if (!current.images.some((image) => image.id === trimmedImageUploadId) && current.images.length >= this.limits.imagesMaxPerCard) {
      throw new CardValidationError(`A Card can contain up to ${this.limits.imagesMaxPerCard} images`);
    }
    try {
      const updated = await this.repository.appendEntryImage({
        entryId: parsed.sourceId,
        userId,
        imageUploadId: trimmedImageUploadId,
      });
      if (!updated) throw new CardNotFoundError();
      return this.detail(userId, recordId);
    } catch (error) {
      if (error instanceof Error && error.message === "CARD_IMAGE_NOT_READY") throw new CardImageNotReadyError();
      throw error;
    }
  }

  async removeImage(userId: string, recordId: string, imageId: string): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card" || !imageId.trim()) throw new CardValidationError("Invalid image");
    const updated = await this.repository.removeEntryImage({
      entryId: parsed.sourceId,
      userId,
      imageId: imageId.trim(),
    });
    if (!updated) throw new CardNotFoundError();
    return this.detail(userId, recordId);
  }

  async updateCoverFocus(userId: string, recordId: string, imageId: string, focusX: number, focusY: number): Promise<CardRecordDetailView> {
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card" || !imageId.trim()) throw new CardValidationError("Invalid image");
    if (![focusX, focusY].every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) {
      throw new CardValidationError("Invalid cover position");
    }
    const updated = await this.repository.updateEntryCoverFocus({
      entryId: parsed.sourceId,
      userId,
      imageId: imageId.trim(),
      focusX,
      focusY,
    });
    if (!updated) throw new CardNotFoundError();
    return this.detail(userId, recordId);
  }

  async updateDictation(
    userId: string,
    recordId: string,
    result: CardPracticeResult,
    binding?: { contentType?: unknown; contentVersion?: unknown },
  ): Promise<CardRecordDetailView["practice"]> {
    if (result !== "correct" && result !== "incorrect" && result !== "revealed") {
      throw new CardValidationError("Invalid dictation result");
    }
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const entry = await this.repository.findByIdForUser(parsed.sourceId, userId);
    if (!entry || entry.clientId === TUTORIAL_CLIENT_ID || entry.status !== "completed") throw new CardNotFoundError();
    const contentBinding = resolveContentBinding(entry, binding);
    const entitlement = await this.entitlementService.getCurrentEntitlement(userId);
    if (!entitlement.isPro) throw new CardLearningAccessError("Dictation requires Pro");
    if (contentBinding?.contentType === "original" && !isEntireTargetLanguageText(entry.originalText ?? "", entry.languageCode)) {
      throw new CardValidationError("Original text must be entirely in the learning language");
    }
    if (contentBinding) {
      const current = await this.repository.findContentPracticeState(userId, parsed.sourceId, contentBinding.contentType);
      if (current && current.contentVersion !== contentBinding.contentVersion) throw new CardPracticeConflictError();
      const correctStreak = result === "correct" ? (current?.dictationCorrectStreak ?? 0) + 1 : 0;
      const practicedAt = new Date();
      const nextReviewAt = new Date(practicedAt.getTime() + reviewDelayDays(result, correctStreak) * 86_400_000);
      return toPracticeView(await this.repository.saveContentDictationResult({
        userId,
        cardId: parsed.sourceId,
        ...contentBinding,
        result,
        practicedAt,
        nextReviewAt,
        correctStreak,
      }));
    }
    const current = await this.repository.findPracticeState(userId, parsed.sourceId);
    const correctStreak = result === "correct" ? (current?.dictationCorrectStreak ?? 0) + 1 : 0;
    const practicedAt = new Date();
    const nextReviewAt = new Date(practicedAt.getTime() + reviewDelayDays(result, correctStreak) * 86_400_000);
    const saved = await this.repository.saveDictationResult({
      userId,
      cardId: parsed.sourceId,
      result,
      practicedAt,
      nextReviewAt,
      correctStreak,
    });
    return toPracticeView(saved);
  }

  async updateCloze(
    userId: string,
    recordId: string,
    input: UpdateCardClozeInput,
  ): Promise<CardRecordDetailView["practice"]> {
    if (!Number.isInteger(input.baseVersion) || input.baseVersion < 0 || !isClozeOperation(input.operation)) {
      throw new CardValidationError("Invalid cloze update");
    }
    if (input.result !== undefined && !isPracticeResult(input.result)) {
      throw new CardValidationError("Invalid cloze result");
    }
    if (input.operation.type === "memory_result" && input.result !== "correct" && input.result !== "incorrect") {
      throw new CardValidationError("Memory result requires a first-attempt result");
    }
    const parsed = parseCardRecordId(recordId);
    if (!parsed || parsed.source !== "card") throw new CardNotFoundError();
    const detail = await this.detail(userId, recordId);
    const entry = await this.repository.findByIdForUser(parsed.sourceId, userId);
    if (!entry) throw new CardNotFoundError();
    if (entry.clientId === TUTORIAL_CLIENT_ID) {
      const block = detail.contentBlocks.find((block) => block.contentType === (input.contentType ?? "rewrite"));
      if (!block || (input.contentVersion && input.contentVersion !== block.contentVersion)) throw new CardPracticeConflictError();
      const practice = tutorialPractice(block.segments, block.languageCode);
      const state = normalizeClozeState(practice.clozeState);
      if (input.operation.type === "master" || input.operation.type === "memory_result") {
        const operation = input.operation;
        state.blanks.forEach((blank) => {
          if (operation.type === "master" ? blank.id === operation.blankId : operation.blankIds.includes(blank.id)) blank.mastered = true;
        });
      } else if (input.operation.type === "remove") {
        const blankId = input.operation.blankId;
        state.blanks = state.blanks.filter((blank) => blank.id !== blankId);
      } else if (input.operation.type === "attempt") {
        recordClozeAttempt(state.blanks, input.operation.blankId, input.operation.correct);
      } else if (input.operation.type === "add") {
        throw new CardValidationError("Use the preset tutorial blank");
      }
      return { ...practice, clozeState: state, clozeVersion: input.baseVersion + 1 };
    }
    const contentBinding = resolveContentBinding(entry, input);
    const effectiveContentType = contentBinding?.contentType ?? (entry.rewrittenText ? "rewrite" : "original");
    if (effectiveContentType === "original" && !(await this.entitlementService.getCurrentEntitlement(userId)).isPro) {
      throw new CardLearningAccessError("Original text practice requires Pro");
    }
    if (effectiveContentType === "original" && !isEntireTargetLanguageText(entry.originalText ?? "", entry.languageCode)) {
      throw new CardValidationError("Original text must be entirely in the learning language");
    }
    if (contentBinding) {
      return this.updateContentCloze(userId, parsed.sourceId, detail, input, contentBinding);
    }
    const current = await this.repository.findPracticeState(userId, parsed.sourceId);
    if ((current?.clozeVersion ?? 0) !== input.baseVersion) throw new CardPracticeConflictError();
    const state = normalizeClozeState(current?.clozeState);
    const operation = input.operation;
    let phraseMutation: Parameters<CardRepository["saveClozeState"]>[0]["phraseMutation"];
    if (operation.type === "add") {
      const segment = detail.rewriteSegments.find((candidate) => candidate.id === operation.segmentId);
      if (!segment) throw new CardValidationError("Cloze segment does not exist");
      const { startUtf16, endUtf16 } = operation;
      if (
        startUtf16 >= endUtf16 ||
        !isUtf16GraphemeBoundary(segment.text, startUtf16) ||
        !isUtf16GraphemeBoundary(segment.text, endUtf16)
      ) throw new CardValidationError("Invalid cloze range");
      const answer = segment.text.slice(startUtf16, endUtf16);
      if (countGraphemes(answer) > 100 || !answer.trim()) throw new CardValidationError("Invalid cloze range");
      const overlaps = state.blanks.some((blank) => blank.segmentId === segment.id && startUtf16 < blank.endUtf16 && endUtf16 > blank.startUtf16);
      if (overlaps) throw new CardValidationError("Cloze ranges cannot overlap");
      const blank = { id: randomUUID(), segmentId: segment.id, startUtf16, endUtf16, answer };
      state.blanks.push(blank);
      const normalizedText = normalizePhraseSurface(answer, detail.languageCode);
      if (!normalizedText) throw new CardValidationError("Invalid phrase content");
      if (isTargetLanguageCode(detail.languageCode)) {
        phraseMutation = {
          type: "add",
          languageCode: detail.languageCode,
          cardCreatedAt: new Date(detail.recordedAt),
          segmentId: segment.id,
          startUtf16,
          endUtf16,
          surfaceText: answer,
          normalizedText,
          clozeBlankId: blank.id,
          normalizerVersion: PHRASE_NORMALIZER_VERSION,
          inputHash: createHash("sha256").update(`${detail.languageCode}\n${normalizedText}`).digest("hex"),
        };
      }
    } else if (operation.type === "remove") {
      const index = state.blanks.findIndex((blank) => blank.id === operation.blankId);
      if (index < 0) throw new CardValidationError("Cloze blank does not exist");
      state.blanks.splice(index, 1);
      phraseMutation = { type: "remove", clozeBlankId: operation.blankId };
    } else if (operation.type === "master") {
      const blank = state.blanks.find((candidate) => candidate.id === operation.blankId);
      if (!blank) throw new CardValidationError("Cloze blank does not exist");
      blank.mastered = true;
    } else if (operation.type === "memory_result") {
      markMemoryResultBlanks(state, operation.blankIds);
    } else if (operation.type === "attempt") {
      if (!recordClozeAttempt(state.blanks, operation.blankId, operation.correct)) throw new CardValidationError("Cloze blank does not exist");
    }
    const practicedAt = input.result ? new Date() : null;
    const correctStreak = input.result === "correct" ? (current?.clozeCorrectStreak ?? 0) + 1 : 0;
    const nextReviewAt = input.result && practicedAt
      ? new Date(practicedAt.getTime() + reviewDelayDays(input.result, correctStreak) * 86_400_000)
      : null;
    const saved = await this.repository.saveClozeState({
      userId,
      cardId: parsed.sourceId,
      expectedVersion: input.baseVersion,
      state,
      result: input.result ?? null,
      practicedAt,
      nextReviewAt,
      correctStreak,
      phraseMutation,
    });
    if (!saved) throw new CardPracticeConflictError();
    return toPracticeView(saved);
  }

  private async updateContentCloze(
    userId: string,
    cardId: string,
    detail: CardRecordDetailView,
    input: UpdateCardClozeInput,
    binding: { contentType: CardLearningContentType; contentVersion: string },
  ): Promise<CardRecordDetailView["practice"]> {
    const block = detail.contentBlocks.find((candidate) =>
      candidate.contentType === binding.contentType && candidate.contentVersion === binding.contentVersion,
    );
    if (!block) throw new CardPracticeConflictError();
    const current = await this.repository.findContentPracticeState(userId, cardId, binding.contentType);
    if (current && current.contentVersion !== binding.contentVersion) throw new CardPracticeConflictError();
    if ((current?.clozeVersion ?? 0) !== input.baseVersion) throw new CardPracticeConflictError();
    const state = normalizeClozeState(current?.clozeState);
    const operation = input.operation;
    let phraseMutation: Parameters<CardRepository["saveContentClozeState"]>[0]["phraseMutation"];
    if (operation.type === "add") {
      const segment = block.segments.find((candidate) => candidate.id === operation.segmentId);
      if (!segment) throw new CardValidationError("Cloze segment does not exist");
      const { startUtf16, endUtf16 } = operation;
      if (startUtf16 >= endUtf16 || !isUtf16GraphemeBoundary(segment.text, startUtf16) || !isUtf16GraphemeBoundary(segment.text, endUtf16)) {
        throw new CardValidationError("Invalid cloze range");
      }
      const answer = segment.text.slice(startUtf16, endUtf16);
      if (countGraphemes(answer) > 100 || !answer.trim()) throw new CardValidationError("Invalid cloze range");
      if (state.blanks.some((blank) => blank.segmentId === segment.id && startUtf16 < blank.endUtf16 && endUtf16 > blank.startUtf16)) {
        throw new CardValidationError("Cloze ranges cannot overlap");
      }
      const blank = { id: randomUUID(), segmentId: segment.id, startUtf16, endUtf16, answer };
      state.blanks.push(blank);
      const normalizedText = normalizePhraseSurface(answer, block.languageCode);
      if (!normalizedText) throw new CardValidationError("Invalid phrase content");
      if (isTargetLanguageCode(block.languageCode)) {
        phraseMutation = {
          type: "add",
          languageCode: block.languageCode,
          cardCreatedAt: new Date(detail.recordedAt),
          segmentId: segment.id,
          startUtf16,
          endUtf16,
          surfaceText: answer,
          normalizedText,
          clozeBlankId: blank.id,
          normalizerVersion: PHRASE_NORMALIZER_VERSION,
          inputHash: createHash("sha256").update(`${block.languageCode}\n${normalizedText}`).digest("hex"),
        };
      }
    } else if (operation.type === "remove") {
      const index = state.blanks.findIndex((blank) => blank.id === operation.blankId);
      if (index < 0) throw new CardValidationError("Cloze blank does not exist");
      state.blanks.splice(index, 1);
      phraseMutation = { type: "remove", clozeBlankId: operation.blankId };
    } else if (operation.type === "master") {
      const blank = state.blanks.find((candidate) => candidate.id === operation.blankId);
      if (!blank) throw new CardValidationError("Cloze blank does not exist");
      blank.mastered = true;
    } else if (operation.type === "memory_result") {
      markMemoryResultBlanks(state, operation.blankIds);
    } else if (operation.type === "attempt") {
      if (!recordClozeAttempt(state.blanks, operation.blankId, operation.correct)) throw new CardValidationError("Cloze blank does not exist");
    }
    const practicedAt = input.result ? new Date() : null;
    const correctStreak = input.result === "correct" ? (current?.clozeCorrectStreak ?? 0) + 1 : 0;
    const nextReviewAt = input.result && practicedAt
      ? new Date(practicedAt.getTime() + reviewDelayDays(input.result, correctStreak) * 86_400_000)
      : null;
    const saved = await this.repository.saveContentClozeState({
      userId,
      cardId,
      ...binding,
      expectedVersion: input.baseVersion,
      state,
      result: input.result ?? null,
      practicedAt,
      nextReviewAt,
      correctStreak,
      phraseMutation,
    });
    if (!saved) throw new CardPracticeConflictError();
    return toPracticeView(saved);
  }

  async practiceQueue(userId: string, limit: number): Promise<CardPracticeQueueItemView[]> {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 20;
    const cardEntries = await this.repository.listRecentCompleted(userId, "9999-12-31", 100);
    const cardRecords = await Promise.all(cardEntries.filter((entry) => !entry.isSample).map((entry) => this.summaryWithImage(entry)));
    const records = cardRecords.sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
    const entryById = new Map(cardEntries.map((entry) => [entry.id, entry]));
    const sourceIds = records.map((record) => parseCardRecordId(record.id)!.sourceId);
    const [practiceStates, contentPracticeStates] = await Promise.all([
      this.repository.listPracticeStates(userId, sourceIds),
      this.repository.listContentPracticeStates(userId, sourceIds),
    ]);
    const practiceStateByCardId = new Map(practiceStates.map((state) => [state.cardId, state]));
    const contentStateByCardAndType = new Map(
      contentPracticeStates.map((state) => [`${state.cardId}:${state.contentType}`, state]),
    );
    const now = Date.now();
    const items = records.map((record) => {
      const parsed = parseCardRecordId(record.id)!;
      const entry = entryById.get(parsed.sourceId);
      const contentType = entry ? defaultLearningContentType(entry) : null;
      const state = contentType
        ? contentStateByCardAndType.get(`${parsed.sourceId}:${contentType}`)
        : practiceStateByCardId.get(parsed.sourceId);
      if (!state?.dictationCompleted) {
        return { record, initialTab: "dictation", reason: "try_dictation" } as const;
      }
      if (state.dictationLastResult !== "correct") {
        return { record, initialTab: "dictation", reason: "retry" } as const;
      }
      if ((state.dictationNextReviewAt?.getTime() ?? Infinity) <= now) {
        return { record, initialTab: "dictation", reason: "review" } as const;
      }
      return null;
    });
    return items.filter((item): item is NonNullable<typeof item> => item !== null).slice(0, safeLimit);
  }

  async memoryRoundCandidates(
    userId: string,
    limit: number,
    requested?: Array<{ recordId: string; contentType: CardLearningContentType | null; contentVersion: string | null }>,
  ): Promise<CardMemoryRoundCandidateView[]> {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(60, Math.floor(limit))) : 40;
    const requestedBySourceId = new Map<string, Array<NonNullable<typeof requested>[number]>>();
    const sourceIds = requested?.flatMap((item) => {
      const parsed = parseCardRecordId(item.recordId);
      if (parsed?.source === "card") {
        const bindings = requestedBySourceId.get(parsed.sourceId) ?? [];
        bindings.push(item);
        requestedBySourceId.set(parsed.sourceId, bindings);
      }
      return parsed?.source === "card" ? [parsed.sourceId] : [];
    });
    const entitlement = await this.entitlementService.getCurrentEntitlement(userId);
    const entries = await this.repository.listMemoryRoundEntries(
      userId,
      sourceIds ? Math.min(60, sourceIds.length || 1) : 500,
      sourceIds,
      entitlement.isPro,
    );
    const eligibleEntries = entries.filter((entry) => !entry.isSample && !entry.deletedAt && entry.status === "completed");
    const cardIds = eligibleEntries.map((entry) => entry.id);
    const [legacyStates, contentStates] = await Promise.all([
      this.repository.listPracticeStates(userId, cardIds),
      this.repository.listContentPracticeStates(userId, cardIds),
    ]);
    const legacyByCard = new Map(legacyStates.map((state) => [state.cardId, state]));
    const contentByCard = new Map<string, typeof contentStates>();
    for (const state of contentStates) {
      const states = contentByCard.get(state.cardId) ?? [];
      states.push(state);
      contentByCard.set(state.cardId, states);
    }
    const now = Date.now();
    const rankedByContent = eligibleEntries.flatMap<{
      entry: CardEntryEntity;
      state: CardPracticeStateEntity;
      contentType: CardLearningContentType | null;
      contentVersion: string | null;
      clozeState: CardClozeState;
      segments: CardSegmentEntity[];
      priority: number;
      random: number;
    }>((entry) => {
      const requestedBindings = requestedBySourceId.get(entry.id);
      const currentContentStates = (contentByCard.get(entry.id) ?? [])
        .filter((state) => {
          const cloze = normalizeClozeState(state.clozeState);
          return (!requestedBindings || requestedBindings.some((binding) => binding.contentType === state.contentType && binding.contentVersion === state.contentVersion))
            && isCardPracticeContent(entry, state.contentType)
            && (state.contentType !== "original" || entitlement.isPro) && cloze.blanks.length > 0 && entry.contentSegments.some((segment) =>
            segment.contentType === state.contentType && segment.contentVersion === state.contentVersion,
          );
        });
      currentContentStates.sort((left, right) =>
        memoryRoundPriority(left.clozeLastResult, left.clozeNextReviewAt, left.updatedAt, now)
        - memoryRoundPriority(right.clozeLastResult, right.clozeNextReviewAt, right.updatedAt, now)
        || memoryContentPriority(left.contentType) - memoryContentPriority(right.contentType),
      );
      const contentCandidates = currentContentStates.flatMap((state) => {
        const clozeState = normalizeClozeState(state.clozeState);
        const segments = entry.contentSegments.filter((segment) => segment.contentType === state.contentType && segment.contentVersion === state.contentVersion);
        if (!segments.length) return [];
        return [{
          entry,
          state,
          contentType: state.contentType as CardLearningContentType | null,
          contentVersion: state.contentVersion as string | null,
          clozeState,
          segments,
          priority: memoryRoundPriority(state.clozeLastResult, state.clozeNextReviewAt, state.updatedAt, now),
          random: Math.random(),
        }];
      });
      if (contentCandidates.length) return contentCandidates;
      if (requestedBindings && !requestedBindings.some((binding) => binding.contentType === null)) return [];
      const legacyState = legacyByCard.get(entry.id) ?? null;
      if (!legacyState || !entry.rewrittenText && !entitlement.isPro) return [];
      const clozeState = normalizeClozeState(legacyState.clozeState);
      if (!clozeState.blanks.length || !entry.segments.length) return [];
      return [{
        entry,
        state: legacyState,
        contentType: null,
        contentVersion: null,
        clozeState,
        segments: entry.segments,
        priority: memoryRoundPriority(legacyState.clozeLastResult, legacyState.clozeNextReviewAt, legacyState.updatedAt, now),
        random: Math.random(),
      }];
    }).sort((left, right) => left.priority - right.priority || left.random - right.random);
    const selectedCardIds = new Set<string>();
    for (const candidate of rankedByContent) {
      selectedCardIds.add(candidate.entry.id);
      if (selectedCardIds.size >= safeLimit) break;
    }
    const cardOrder = new Map([...selectedCardIds].map((cardId, index) => [cardId, index]));
    const ranked = rankedByContent
      .filter((candidate) => selectedCardIds.has(candidate.entry.id))
      .sort((left, right) => cardOrder.get(left.entry.id)! - cardOrder.get(right.entry.id)!
        || memoryContentPriority(left.contentType ?? "original") - memoryContentPriority(right.contentType ?? "original"));

    return Promise.all(ranked.map(async ({ entry, state, contentType, contentVersion, clozeState, segments }) => {
      const summary = await this.summaryWithImage(entry).catch(() => toSummary(entry, this.limits.topicMaxChars));
      return {
        recordId: summary.id,
        title: summary.title,
        displayTitle: summary.displayTitle,
        languageCode: contentType ? contentLanguageCode(entry, contentType) : entry.rewrittenLanguageCode ?? entry.languageCode,
        thumbnail: summary.thumbnail,
        recordedAt: summary.recordedAt,
        createdAt: summary.createdAt,
        contentType,
        contentVersion,
        segments: segments.map((segment) => ({
          id: segment.id,
          ordinal: segment.ordinal,
          text: segment.text,
          startUtf16: segment.startUtf16,
          endUtf16: segment.endUtf16,
        })),
        clozeState,
        clozeVersion: state.clozeVersion,
        clozeLastResult: state.clozeLastResult,
        clozeNextReviewAt: state.clozeNextReviewAt?.toISOString() ?? null,
      };
    }));
  }

  private async summaryWithImage(entry: CardEntryEntity): Promise<CardRecordSummaryView> {
    const summary = toSummary(entry, this.limits.topicMaxChars);
    const firstImage = entry.images[0];
    if (!firstImage || !this.imageService) return summary;
    const views = await this.imageService.views(firstImage);
    return { ...summary, thumbnail: { ...views.thumbnail, focusX: firstImage.focusX, focusY: firstImage.focusY } };
  }
}

function isInvalidAutoClozeCandidate(
  ordinal: number,
  phrase: string,
  block: CardRecordDetailView["contentBlocks"][number],
  contentType: CardLearningContentType,
  excludedPhrases: string[],
): boolean {
  const segment = block.segments.find((candidate) => candidate.ordinal === ordinal);
  const startUtf16 = segment?.text.indexOf(phrase) ?? -1;
  const endUtf16 = startUtf16 + phrase.length;
  const key = normalizePhraseSurface(phrase, block.languageCode);
  return !segment || startUtf16 < 0 || phrase === segment.text.trim() || !key
    || excludedPhrases.some((candidate) => normalizePhraseSurface(candidate, block.languageCode) === key)
    || !isUtf16GraphemeBoundary(segment.text, startUtf16)
    || !isUtf16GraphemeBoundary(segment.text, endUtf16)
    || (contentType === "original" && !findTargetLanguageRanges(segment.text, block.languageCode)
      .some((range) => startUtf16 >= range.startUtf16 && endUtf16 <= range.endUtf16));
}

function contentSegmentsUseCurrentVersion(entry: CardEntryEntity): boolean {
  const expectedTypes = new Set<CardLearningContentType>();
  if (entry.originalText?.trim()) expectedTypes.add("original");
  if (entry.rewrittenText?.trim()) expectedTypes.add("rewrite");
  if (entry.replyText?.trim()) expectedTypes.add("reply");
  for (const image of entry.images) {
    if (image.descriptionText?.trim()) expectedTypes.add(imageDescriptionContentType(image.id));
  }
  const actualTypes = new Set(entry.contentSegments.map((segment) => segment.contentType));
  return expectedTypes.size === actualTypes.size &&
    [...expectedTypes].every((contentType) => actualTypes.has(contentType)) &&
    entry.contentSegments.length > 0 &&
    entry.contentSegments.every((segment) => segment.contentVersion.startsWith(`${LEARNING_SENTENCE_SEGMENTER_VERSION}:`));
}

function reviewDelayDays(result: CardPracticeResult, correctStreak: number): number {
  if (result !== "correct") return 1;
  if (correctStreak <= 1) return 3;
  if (correctStreak === 2) return 7;
  return 14;
}

function memoryContentPriority(contentType: CardLearningContentType): number {
  if (contentType === "rewrite") return 0;
  if (contentType.startsWith("image:")) return 1;
  if (contentType === "reply") return 2;
  return 3;
}

function isCardPracticeContent(entry: CardEntryEntity, contentType: CardLearningContentType): boolean {
  if (contentType.startsWith("image:") || contentType === "reply") return true;
  if (entry.mode === "corpus") return contentType === "original";
  return contentType === "rewrite" || !entry.rewrittenText && contentType === "original";
}

function memoryRoundPriority(
  lastResult: CardPracticeResult | null,
  nextReviewAt: Date | null,
  updatedAt: Date,
  now: number,
): number {
  if (nextReviewAt && nextReviewAt.getTime() <= now) return 0;
  if (lastResult === "incorrect" || lastResult === "revealed") return 1;
  if (lastResult === null) return 2;
  if (updatedAt.getTime() <= now - 30 * 86_400_000) return 3;
  return 4;
}

export function markMemoryResultBlanks(state: CardClozeState, blankIds: string[]): void {
  const blanks = new Map(state.blanks.map((blank) => [blank.id, blank]));
  const targets = blankIds.map((blankId) => blanks.get(blankId));
  if (targets.some((blank) => !blank)) throw new CardPracticeConflictError();
  for (const blank of targets) blank!.mastered = true;
}

function normalizePatchedText(
  patch: UpdateCardContentInput,
  key: keyof UpdateCardContentInput,
  current: string | null,
  maxChars: number,
): string | null {
  if (!(key in patch)) return current;
  const value = patch[key];
  if (value == null) return null;
  const trimmed = normalizeCardBodyText(value);
  if (countCardCharacters(trimmed) > maxChars) {
    throw new CardValidationError(`Card content must not exceed ${maxChars} characters`);
  }
  return trimmed || null;
}

function buildSegments(text: string, languageCode: string): Array<{
  ordinal: number;
  text: string;
  startUtf16: number;
  endUtf16: number;
}> {
  return segmentLearningSentences({
    text,
    languageCode,
    minSegmentChars: 1,
    maxSegmentChars: 800,
  }).map((segment, ordinal) => ({
    ordinal,
    text: segment.text,
    startUtf16: segment.textStart,
    endUtf16: segment.textEnd,
  }));
}

function contentText(entry: CardEntryEntity, contentType: CardLearningContentType): string | null {
  if (contentType === "original") return entry.originalText;
  if (contentType === "rewrite") return entry.rewrittenText;
  if (contentType === "reply") return entry.replyText;
  const imageId = imageIdFromContentType(contentType);
  return imageId ? entry.images.find((image) => image.id === imageId)?.descriptionText ?? null : null;
}

function contentLanguageCode(entry: CardEntryEntity, contentType: CardLearningContentType): string {
  if (contentType === "original") return entry.languageCode;
  if (contentType === "rewrite") return entry.rewrittenLanguageCode ?? entry.languageCode;
  if (contentType === "reply") return entry.replyLanguageCode ?? entry.languageCode;
  const imageId = imageIdFromContentType(contentType);
  return entry.images.find((image) => image.id === imageId)?.descriptionLanguageCode ?? entry.languageCode;
}

export function rewriteAlignedOriginalGroups(entry: CardEntryEntity): Array<{
  targetOrdinals: number[];
  text: string;
  startUtf16: number;
  endUtf16: number;
  alignment: "exact" | "fallback";
}> {
  const sourceSegments = entry.contentSegments
    .filter((segment) => segment.contentType === "original")
    .sort((left, right) => left.ordinal - right.ordinal);
  const targetSegments = entry.contentSegments
    .filter((segment) => segment.contentType === "rewrite")
    .sort((left, right) => left.ordinal - right.ordinal);
  const originalText = entry.originalText?.trim();
  if (!originalText || !targetSegments.length) return [];
  const fallbackStart = entry.originalText!.indexOf(originalText);
  const fallback = [{
    targetOrdinals: targetSegments.map((segment) => segment.ordinal),
    text: originalText,
    startUtf16: Math.max(0, fallbackStart),
    endUtf16: Math.max(0, fallbackStart) + originalText.length,
    alignment: "fallback" as const,
  }];
  const value = entry.rewriteAlignment;
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const alignment = value as {
    schemaVersion?: unknown;
    sourceContentVersion?: unknown;
    targetContentVersion?: unknown;
    sourceUnits?: unknown;
    groups?: unknown;
  };
  if (alignment.schemaVersion !== 1
    || alignment.sourceContentVersion !== sourceSegments[0]?.contentVersion
    || alignment.targetContentVersion !== targetSegments[0]?.contentVersion
    || !Array.isArray(alignment.sourceUnits)
    || !Array.isArray(alignment.groups)) return fallback;
  const sourceUnits = alignment.sourceUnits.flatMap((rawUnit) => {
    if (!rawUnit || typeof rawUnit !== "object" || Array.isArray(rawUnit)) return [];
    const unit = rawUnit as { ordinal?: unknown; startUtf16?: unknown; endUtf16?: unknown };
    return Number.isInteger(unit.ordinal) && Number.isInteger(unit.startUtf16) && Number.isInteger(unit.endUtf16)
      && (unit.ordinal as number) >= 0 && (unit.startUtf16 as number) >= 0
      && (unit.endUtf16 as number) > (unit.startUtf16 as number) && (unit.endUtf16 as number) <= entry.originalText!.length
      ? [{ ordinal: unit.ordinal as number, startUtf16: unit.startUtf16 as number, endUtf16: unit.endUtf16 as number }]
      : [];
  });
  if (sourceUnits.length !== alignment.sourceUnits.length
    || sourceUnits.some((unit, index) => unit.ordinal !== index
      || index > 0 && unit.startUtf16 < sourceUnits[index - 1]!.endUtf16)) return fallback;
  const sourceByOrdinal = new Map(sourceUnits.map((unit) => [unit.ordinal, unit]));
  const targetOrdinals = new Set(targetSegments.map((segment) => segment.ordinal));
  const seenTarget = new Set<number>();
  let previousSourceOrdinals: number[] | null = null;
  let previousTargetOrdinal = -1;
  let previousSourceEnd = -1;
  const groups: Array<{
    targetOrdinals: number[];
    text: string;
    startUtf16: number;
    endUtf16: number;
    alignment: "exact";
  }> = [];
  for (const rawGroup of alignment.groups) {
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) return fallback;
    const sourceOrdinals = (rawGroup as { sourceOrdinals?: unknown }).sourceOrdinals;
    const groupTargetOrdinals = (rawGroup as { targetOrdinals?: unknown }).targetOrdinals;
    if (!Array.isArray(sourceOrdinals) || !sourceOrdinals.length
      || !Array.isArray(groupTargetOrdinals) || !groupTargetOrdinals.length
      || sourceOrdinals.some((ordinal) => !Number.isInteger(ordinal) || !sourceByOrdinal.has(ordinal as number))
      || groupTargetOrdinals.some((ordinal) => !Number.isInteger(ordinal) || !targetOrdinals.has(ordinal as number) || seenTarget.has(ordinal as number))) return fallback;
    const typedSourceOrdinals = sourceOrdinals as number[];
    const typedTargetOrdinals = groupTargetOrdinals as number[];
    if (typedSourceOrdinals.some((ordinal, index) => index > 0 && ordinal !== typedSourceOrdinals[index - 1]! + 1)
      || typedTargetOrdinals.some((ordinal, index) => index > 0 && ordinal !== typedTargetOrdinals[index - 1]! + 1)
      || typedTargetOrdinals[0]! <= previousTargetOrdinal) return fallback;
    const repeatsPreviousSourceRange = previousSourceOrdinals !== null
      && previousSourceOrdinals.length === typedSourceOrdinals.length
      && previousSourceOrdinals.every((ordinal, index) => ordinal === typedSourceOrdinals[index]);
    if (typedSourceOrdinals[0]! <= previousSourceEnd && !repeatsPreviousSourceRange) return fallback;
    typedTargetOrdinals.forEach((ordinal) => seenTarget.add(ordinal));
    if (repeatsPreviousSourceRange) {
      groups[groups.length - 1]!.targetOrdinals.push(...typedTargetOrdinals);
      previousTargetOrdinal = typedTargetOrdinals[typedTargetOrdinals.length - 1]!;
      continue;
    }
    const first = sourceByOrdinal.get(typedSourceOrdinals[0]!)!;
    const last = sourceByOrdinal.get(typedSourceOrdinals[typedSourceOrdinals.length - 1]!)!;
    const rawText = entry.originalText!.slice(first.startUtf16, last.endUtf16);
    const text = rawText.trim();
    const leadingWhitespace = rawText.indexOf(text);
    const startUtf16 = first.startUtf16 + Math.max(0, leadingWhitespace);
    groups.push({
      targetOrdinals: [...typedTargetOrdinals],
      text,
      startUtf16,
      endUtf16: startUtf16 + text.length,
      alignment: "exact",
    });
    previousSourceOrdinals = typedSourceOrdinals;
    previousSourceEnd = typedSourceOrdinals[typedSourceOrdinals.length - 1]!;
    previousTargetOrdinal = typedTargetOrdinals[typedTargetOrdinals.length - 1]!;
  }
  if (seenTarget.size !== targetSegments.length || groups.some((group) => !group.text)) return fallback;
  return groups;
}

export function rewriteAlignedOriginalSegments(entry: CardEntryEntity): Array<{ ordinal: number; text: string; startUtf16: number; endUtf16: number }> {
  return rewriteAlignedOriginalGroups(entry).map((group) => ({
    ordinal: group.targetOrdinals[group.targetOrdinals.length - 1]!,
    text: group.text,
    startUtf16: group.startUtf16,
    endUtf16: group.endUtf16,
  }));
}

function defaultLearningContentType(entry: CardEntryEntity): CardLearningContentType | null {
  for (const contentType of [
    "rewrite",
    ...entry.images.map((image) => imageDescriptionContentType(image.id)),
    "reply",
    "original",
  ] as CardLearningContentType[]) {
    if (entry.contentSegments.some((segment) => segment.contentType === contentType)) return contentType;
  }
  return null;
}

function resolveContentBinding(
  entry: CardEntryEntity,
  value?: { contentType?: unknown; contentVersion?: unknown },
): { contentType: CardLearningContentType; contentVersion: string } | null {
  const hasType = value?.contentType !== undefined;
  const hasVersion = value?.contentVersion !== undefined;
  if (!hasType && !hasVersion) return null;
  if (!hasType || !hasVersion ||
    !isCardLearningContentType(value?.contentType) ||
    typeof value.contentVersion !== "string" || !value.contentVersion) {
    throw new CardValidationError("Invalid content binding");
  }
  const exists = entry.contentSegments.some((segment) =>
    segment.contentType === value.contentType && segment.contentVersion === value.contentVersion,
  );
  if (!exists) throw new CardPracticeConflictError();
  return { contentType: value.contentType, contentVersion: value.contentVersion };
}

function imageDescriptionContentType(imageId: string): CardLearningContentType {
  return `image:${imageId}`;
}

function imageIdFromContentType(contentType: CardLearningContentType): string | null {
  return contentType.startsWith("image:") ? contentType.slice("image:".length) || null : null;
}

function isCardLearningContentType(value: unknown): value is CardLearningContentType {
  return value === "original" || value === "rewrite" || value === "reply"
    || typeof value === "string" && /^image:[A-Za-z0-9_-]{1,128}$/u.test(value);
}

function isPracticeResult(value: unknown): value is CardPracticeResult {
  return value === "correct" || value === "incorrect" || value === "revealed";
}

function isClozeOperation(value: unknown): value is UpdateCardClozeInput["operation"] {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  if (value.type === "result") return true;
  if (value.type === "master") return "blankId" in value && typeof value.blankId === "string" && Boolean(value.blankId.trim());
  if (value.type === "remove") return "blankId" in value && typeof value.blankId === "string" && Boolean(value.blankId.trim());
  if (value.type === "attempt") return "blankId" in value && typeof value.blankId === "string" && Boolean(value.blankId.trim()) && "correct" in value && typeof value.correct === "boolean";
  if (value.type === "memory_result") return "blankIds" in value && Array.isArray(value.blankIds) && value.blankIds.length > 0 && value.blankIds.length <= 100 && value.blankIds.every((blankId) => typeof blankId === "string" && Boolean(blankId.trim()));
  return value.type === "add" &&
    "segmentId" in value && typeof value.segmentId === "string" && Boolean(value.segmentId.trim()) &&
    "startUtf16" in value && Number.isInteger(value.startUtf16) &&
    "endUtf16" in value && Number.isInteger(value.endUtf16);
}

function normalizeClozeState(value: unknown): CardClozeState {
  if (!value || typeof value !== "object" || !("schemaVersion" in value) || value.schemaVersion !== 1 || !("blanks" in value) || !Array.isArray(value.blanks)) {
    return { schemaVersion: 1, blanks: [] };
  }
  const blanks = value.blanks.filter((blank): blank is CardClozeState["blanks"][number] =>
    Boolean(blank) && typeof blank === "object" &&
    "id" in blank && typeof blank.id === "string" &&
    "segmentId" in blank && typeof blank.segmentId === "string" &&
    "startUtf16" in blank && Number.isInteger(blank.startUtf16) &&
    "endUtf16" in blank && Number.isInteger(blank.endUtf16) &&
    "answer" in blank && typeof blank.answer === "string"
  );
  return { schemaVersion: 1, blanks: blanks.map((blank) => ({ ...blank, mastered: blank.mastered === true })) };
}

function toPracticeView(
  state: Awaited<ReturnType<CardRepository["findPracticeState"]>>,
): CardRecordDetailView["practice"] {
  if (!state) return null;
  const nextDates = [state?.clozeNextReviewAt, state?.dictationNextReviewAt]
    .filter((value): value is Date => Boolean(value))
    .sort((left, right) => left.getTime() - right.getTime());
  return {
    hasCloze: Boolean(state.clozeState),
    dictationCompleted: state.dictationCompleted,
    nextReviewAt: nextDates[0]?.toISOString() ?? null,
    clozeState: state.clozeState,
    clozeVersion: state.clozeVersion,
    clozeLastResult: state.clozeLastResult,
    dictationLastResult: state.dictationLastResult,
  };
}

function toPhraseRecommendationView(
  entry: CardEntryEntity,
  contentBlocks: CardRecordDetailView["contentBlocks"],
  preferredContentType?: CardLearningContentType,
): CardPhraseRecommendationView | null {
  if (entry.isSample || entry.status !== "completed") return null;
  const contentType = preferredContentType ?? defaultLearningContentType(entry);
  if (!contentType) return null;
  const activeBlock = contentBlocks.find((block) => block.contentType === contentType);
  if (!activeBlock) return null;
  if (
    contentType === "original"
    && !entry.phraseRecommendationSeenAt
    && !entry.phraseRecommendationExhaustedAt
    && !normalizePhraseRecommendations(entry.phraseRecommendations).some((item) => item.contentType === "original")
  ) return null;
  const items = normalizePhraseRecommendations(entry.phraseRecommendations)
    .filter((item) => item.contentType === contentType && item.contentVersion === activeBlock.contentVersion)
    .map((item) => {
      const remembered = normalizeClozeState(activeBlock.practice?.clozeState).blanks.some((blank) =>
        blank.segmentId === item.segmentId
        && blank.startUtf16 === item.startUtf16
        && blank.endUtf16 === item.endUtf16,
      );
      return { ...item, remembered };
    });
  return {
    contentType,
    seen: preferredContentType ? items.length > 0 : Boolean(entry.phraseRecommendationSeenAt),
    // Legacy Cards store exhaustion at Card level. Never let an empty result
    // for one explicitly selected module hide recommendation entry points for
    // the other independent learning modules.
    exhausted: preferredContentType ? false : Boolean(entry.phraseRecommendationExhaustedAt),
    items,
  };
}

function recommendationClozeRanges(input: {
  segments: CardEntryEntity["contentSegments"];
  legacySegments: CardEntryEntity["segments"];
  contentState: unknown;
  legacyState: unknown;
}): Array<{ segmentId: string; startUtf16: number; endUtf16: number; text: string }> {
  const ranges: Array<{ segmentId: string; startUtf16: number; endUtf16: number; text: string }> = [];
  for (const blank of normalizeClozeState(input.contentState).blanks) {
    const segment = input.segments.find((candidate) => candidate.id === blank.segmentId);
    if (!segment || blank.startUtf16 < 0 || blank.endUtf16 > segment.text.length || blank.startUtf16 >= blank.endUtf16) continue;
    ranges.push({
      segmentId: segment.id,
      startUtf16: blank.startUtf16,
      endUtf16: blank.endUtf16,
      text: segment.text.slice(blank.startUtf16, blank.endUtf16),
    });
  }
  for (const blank of normalizeClozeState(input.legacyState).blanks) {
    const legacySegment = input.legacySegments.find((candidate) => candidate.id === blank.segmentId);
    const segment = legacySegment
      ? input.segments.find((candidate) => candidate.ordinal === legacySegment.ordinal && candidate.text === legacySegment.text)
      : null;
    if (!segment || blank.startUtf16 < 0 || blank.endUtf16 > segment.text.length || blank.startUtf16 >= blank.endUtf16) continue;
    ranges.push({
      segmentId: segment.id,
      startUtf16: blank.startUtf16,
      endUtf16: blank.endUtf16,
      text: segment.text.slice(blank.startUtf16, blank.endUtf16),
    });
  }
  return ranges.filter((range, index) => range.text.trim() && ranges.findIndex((candidate) =>
    candidate.segmentId === range.segmentId
    && candidate.startUtf16 === range.startUtf16
    && candidate.endUtf16 === range.endUtf16,
  ) === index);
}

function normalizePhraseRecommendations(value: unknown): CardPhraseRecommendationItemView[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const item = normalizePhraseRecommendation(candidate);
    return item ? [item] : [];
  });
}

function normalizePhraseRecommendation(value: unknown): CardPhraseRecommendationItemView | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== "string" || !row.id
    || typeof row.contentVersion !== "string" || !row.contentVersion
    || typeof row.segmentId !== "string" || !row.segmentId
    || !Number.isInteger(row.ordinal)
    || !Number.isInteger(row.startUtf16)
    || !Number.isInteger(row.endUtf16)
    || Number(row.startUtf16) < 0
    || Number(row.endUtf16) <= Number(row.startUtf16)
    || typeof row.text !== "string" || !row.text.trim()
    || typeof row.meaning !== "string" || !row.meaning.trim()
    || typeof row.createdAt !== "string" || !row.createdAt
  ) return null;
  const distractors = Array.isArray(row.distractors)
    ? row.distractors.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).slice(0, 2)
    : [];
  return {
    id: row.id,
    contentType: isCardLearningContentType(row.contentType) ? row.contentType : "rewrite",
    contentVersion: row.contentVersion,
    segmentId: row.segmentId,
    ordinal: Number(row.ordinal),
    startUtf16: Number(row.startUtf16),
    endUtf16: Number(row.endUtf16),
    text: row.text.trim(),
    meaning: row.meaning.trim(),
    distractors,
    createdAt: row.createdAt,
  };
}

export function toSummary(entry: CardEntryEntity, topicMaxChars = CARD_TOPIC_MAX_CHARS): CardRecordSummaryView {
  if (entry.status !== "queued" && entry.status !== "processing" && entry.status !== "completed") {
    throw new CardNotFoundError();
  }
  return {
    id: cardRecordId("card", entry.id),
    mode: entry.mode,
    title: entry.title,
    displayTitle: effectiveCardTitle(entry, topicMaxChars),
    topic: entry.topic,
    themeKeyword: entry.themeKeyword ?? null,
    ...(entry.dialogue ? { dialogue: true } : {}),
    collectionId: entry.collectionId,
    source: "card",
    dateKey: entry.dateKey,
    originalPreview: truncateGraphemes(entry.originalText ?? entry.images.find((image) => image.descriptionText)?.descriptionText ?? "", PREVIEW_GRAPHEMES),
    rewrittenPreview: entry.rewrittenText
      ? truncateGraphemes(entry.rewrittenText, PREVIEW_GRAPHEMES)
      : null,
    languageCode: entry.languageCode,
    status: entry.status,
    thumbnail: null,
    practiceSummary: cardPracticeSummary(entry),
    isSample: entry.isSample,
    recordedAt: entry.recordedAt.toISOString(),
    createdAt: entry.createdAt.toISOString(),
  };
}

function cardPracticeSummary(entry: CardEntryEntity): CardRecordSummaryView["practiceSummary"] {
  const snapshot = entry.practiceSnapshot;
  const status = deriveCardLearningStatus({
    hasText: Boolean(entry.originalText?.trim() || entry.rewrittenText?.trim()),
    clozeState: snapshot?.clozeState ?? null,
    clozeLastResult: snapshot?.clozeLastResult ?? null,
  });
  const progress = clozeProgress(snapshot?.clozeState ?? null);
  return {
    hasCloze: status === "clozed" || status === "completed",
    dictationCompleted: false,
    nextReviewAt: null,
    status,
    totalBlanks: progress.totalBlanks,
    answeredBlanks: progress.answeredBlanks,
    accuracy: progress.accuracy,
    encounterCount: entry.encounterCount ?? 0,
    favorited: Boolean(entry.favoritedAt),
  };
}

function normalizeTitle(value: string | null | undefined, maxChars = DEFAULT_CARD_TITLE_MAX_CHARS): string | null {
  const normalized = normalizeCardTitleText(value);
  if (!normalized) return null;
  if (countCardCharacters(normalized) > maxChars) {
    throw new CardValidationError(`Card title must not exceed ${maxChars} characters`);
  }
  return normalized;
}

function effectiveCardTitle(entry: CardEntryEntity, topicMaxChars = CARD_TOPIC_MAX_CHARS): string {
  if (!entry.originalText?.trim() && !entry.rewrittenText?.trim()) return "";
  const title = entry.title?.trim();
  if (title) return title;
  const headline = entry.headline?.trim();
  if (headline) return truncateGraphemes(headline, topicMaxChars);
  const topic = entry.topic?.trim();
  if (topic) return truncateGraphemes(topic, topicMaxChars);
  const firstLine = (entry.originalText ?? entry.rewrittenText ?? "")
    .split(/\n/u)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
  if (firstLine) return truncateGraphemes(firstLine, topicMaxChars);
  return "";
}

function parseCardRecordedAt(value: string | undefined): Date {
  if (typeof value !== "string" || !value.trim()) throw new CardValidationError("Invalid Card record time");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() > Date.now() + 5 * 60_000) {
    throw new CardValidationError("Invalid Card record time");
  }
  return parsed;
}

function resolveContentLanguage(input: {
  patch: UpdateCardContentInput;
  key: "rewrittenText" | "translationText" | "replyText";
  nextText: string | null;
  currentText: string | null;
  currentLanguageCode: string | null;
  defaultLanguageCode: string;
  generated?: { target: CardGeneratedContentTarget; languageCode: string; sourceHash: string };
  target: CardGeneratedContentTarget;
}): string | null {
  if (!input.nextText) return null;
  if (!Object.prototype.hasOwnProperty.call(input.patch, input.key)) return input.currentLanguageCode;
  if (input.generated?.target === input.target) return input.generated.languageCode;
  if (input.nextText === input.currentText && input.currentLanguageCode) return input.currentLanguageCode;
  return input.currentLanguageCode ?? input.defaultLanguageCode;
}

function resolveSourceHash(input: {
  patch: UpdateCardContentInput;
  key: "rewrittenText" | "translationText" | "replyText";
  nextText: string | null;
  currentSourceHash: string | null;
  sourceHash: string | null;
  originalChanged: boolean;
}): string | null {
  if (input.originalChanged || !input.nextText) return null;
  if (!Object.prototype.hasOwnProperty.call(input.patch, input.key)) return input.currentSourceHash;
  return input.sourceHash;
}

function cardContentHash(text: string): string {
  return `sha256:${createHash("sha256").update(normalizeCardContent(text)).digest("hex")}`;
}

function normalizeCardContent(text: string | null): string {
  return normalizeCardLineEndings(text ?? "").normalize("NFKC").trim();
}

function normalizeAuxiliarySegments(value: unknown): Array<{ ordinal: number; text: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const ordinal = (row as { ordinal?: unknown }).ordinal;
    const text = (row as { text?: unknown }).text;
    return Number.isInteger(ordinal) && typeof text === "string" && text.trim()
      ? [{ ordinal: ordinal as number, text: text.trim() }]
      : [];
  }).sort((left, right) => left.ordinal - right.ordinal);
}

export function taskGuardId(clientId: string): string {
  return `card:${clientId}`;
}

function assertDateKey(value: string): void {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new CardValidationError("Invalid date key");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const normalized = new Date(Date.UTC(year, month - 1, day));
  if (
    normalized.getUTCFullYear() !== year ||
    normalized.getUTCMonth() !== month - 1 ||
    normalized.getUTCDate() !== day
  ) {
    throw new CardValidationError("Invalid date key");
  }
}

function cardUsageFeature(target: CardGeneratedContentTarget): "rewrite" | "organization" | "reply" {
  if (target === "expression") return "rewrite";
  if (target === "translation" || target === "auxiliary") return "organization";
  return "reply";
}

function estimateTokenReservation(_prompt: string, maxOutputTokens: number): number {
  return Math.max(1, maxOutputTokens);
}

function platformAiErrorMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const upstream = error as Error & { code?: unknown; status?: unknown; upstreamCode?: unknown; failureKind?: unknown };
  const isUpstreamFailure = upstream.code === "UPSTREAM_AI_ERROR";
  const parts = [
    isUpstreamFailure ? "UPSTREAM_AI_ERROR" : error.message,
    typeof upstream.status === "number" ? `HTTP ${upstream.status}` : null,
    safeProviderIdentifier(upstream.upstreamCode),
    safeProviderIdentifier(upstream.failureKind),
  ].filter((value): value is string => Boolean(value));
  return parts.join(": ").slice(0, 500);
}

function safeProviderIdentifier(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= 100 && /^[A-Za-z0-9_.:-]+$/u.test(normalized) ? normalized : null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settleGeneratedUsage(
  service: UsageV2Service,
  userId: string,
  requestId: string,
  usage: Extract<ChatTextGenerationStreamEvent, { type: "done" }>["usage"],
  prompt: string,
  output: string,
  provider: AIProvider,
  fallbackInputTokens = 0,
  metadata?: Record<string, string | number | boolean | null>,
): Promise<void> {
  const inputTokens = usage?.inputTokens ?? Math.ceil(Array.from(prompt).length / 2) + fallbackInputTokens;
  const outputTokens = usage?.outputTokens ?? Math.ceil(Array.from(output).length / 2);
  await service.settleTokens({
    userId,
    requestId,
    inputTokens,
    outputTokens,
    billableCharacters: countCardCharacters(output),
    meteringSource: usage ? "provider" : "tokenizer",
    provider: provider.providerName,
    model: provider.modelName,
    metadata,
  });
}

function dateRangeDays(fromDateKey: string, toDateKey: string): number {
  const from = Date.parse(`${fromDateKey}T00:00:00.000Z`);
  const to = Date.parse(`${toDateKey}T00:00:00.000Z`);
  return Math.floor((to - from) / 86_400_000) + 1;
}

function encodeCardCursor(createdAt: Date, id: string, shuffleSeed?: string): string {
  return Buffer.from(JSON.stringify({ v: 1, createdAt: createdAt.toISOString(), id, shuffleSeed }), "utf8").toString("base64url");
}

function decodeCardCursor(value: string): { createdAt: Date; id: string; shuffleSeed?: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    const createdAt = new Date(String(parsed.createdAt ?? ""));
    const id = typeof parsed.id === "string" ? parsed.id : "";
    if (parsed.v !== 1 || !id || !Number.isFinite(createdAt.getTime())) throw new Error("invalid");
    return { createdAt, id, shuffleSeed: typeof parsed.shuffleSeed === "string" ? parsed.shuffleSeed : undefined };
  } catch {
    throw new CardValidationError("Invalid Card cursor");
  }
}

export type CardPracticeFilter = "unclozed" | "unanswered" | "mistakes" | "perfect";
const PRACTICE_FILTER_BATCH = 50;

/** 没挖空 / 没作答 / 有错题 / 全对 — by the card's primary learning content. */
export function cardMatchesPracticeFilter(summary: CardRecordSummaryView["practiceSummary"], filter: CardPracticeFilter): boolean {
  const total = summary?.totalBlanks ?? 0;
  const answered = summary?.answeredBlanks ?? 0;
  const accuracy = summary?.accuracy ?? null;
  if (filter === "unclozed") return total === 0;
  if (filter === "unanswered") return total > 0 && answered === 0;
  if (filter === "mistakes") return answered > 0 && accuracy !== null && accuracy < 100;
  return total > 0 && answered === total && accuracy === 100;
}
