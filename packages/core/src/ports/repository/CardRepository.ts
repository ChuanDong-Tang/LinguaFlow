import type { CardEntryStatus, CardPracticeResult } from "../../types/cardRecord.js";
import type { AppLocale } from "./UserPreferenceRepository.js";

export interface CardSegmentEntity {
  id: string;
  entryId: string;
  ordinal: number;
  text: string;
  startUtf16: number;
  endUtf16: number;
  createdAt: Date;
}

export type CardLearningContentType = "original" | "rewrite" | "reply" | `image:${string}`;

export interface CardContentSegmentEntity extends CardSegmentEntity {
  contentType: CardLearningContentType;
  contentVersion: string;
  auxiliaryText: string | null;
  auxiliaryLanguageCode: string | null;
  auxiliaryPromptVersion: string | null;
  updatedAt: Date;
}

export interface CardContentSegmentWrite {
  contentType: CardLearningContentType;
  contentVersion: string;
  segments: Array<{ ordinal: number; text: string; startUtf16: number; endUtf16: number }>;
}

export interface CardEntryEntity {
  id: string;
  mode: "rewrite" | "corpus";
  userId: string;
  dateKey: string;
  title: string | null;
  originalText: string | null;
  originalContentHash: string | null;
  rewrittenText: string | null;
  rewrittenLanguageCode: string | null;
  rewrittenSourceHash: string | null;
  translationText: string | null;
  translationLanguageCode: string | null;
  translationSourceHash: string | null;
  auxiliarySegments: unknown | null;
  auxiliaryLanguageCode: string | null;
  auxiliarySourceHash: string | null;
  rewriteAlignment: unknown | null;
  phraseRecommendations: unknown | null;
  phraseRecommendationSeenAt: Date | null;
  phraseRecommendationExhaustedAt: Date | null;
  phraseRecommendationPromptVersion: string | null;
  replyText: string | null;
  replyLanguageCode: string | null;
  replySourceHash: string | null;
  languageCode: string;
  appLocaleSnapshot: AppLocale;
  promptDifficultySnapshot: string;
  promptVersion: string;
  status: CardEntryStatus;
  clientId: string;
  inputChars: number;
  outputChars: number;
  isSample: boolean;
  topic: string | null;
  topicEditedAt: Date | null;
  /** Catchy display title; `topic` stays the summary used for relations. */
  headline?: string | null;
  themeKeyword?: string | null;
  dialogue?: boolean;
  encounterCount?: number;
  lastEncounteredAt?: Date | null;
  favoritedAt?: Date | null;
  linkUrl?: string | null;
  linkProvider?: string | null;
  linkTitle?: string | null;
  /** Minimal cloze snapshot for list badges; absent when not loaded. */
  practiceSnapshot?: { clozeState: unknown | null; clozeLastResult: string | null } | null;
  collectionId: string | null;
  publishedAt: Date | null;
  processingAt: Date | null;
  leaseExpiresAt: Date | null;
  workerId: string | null;
  failedAt: Date | null;
  deletedAt: Date | null;
  recordedAt: Date;
  /** User-corrected memory time; otherwise the first photo's own capture time is used. */
  capturedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  segments: CardSegmentEntity[];
  contentSegments: CardContentSegmentEntity[];
  images: CardImageAssetEntity[];
}

export interface CardPracticeStateEntity {
  id: string;
  userId: string;
  cardId: string;
  clozeState: unknown | null;
  clozeVersion: number;
  clozeLastResult: CardPracticeResult | null;
  clozeNextReviewAt: Date | null;
  clozeCorrectStreak: number;
  dictationCompleted: boolean;
  dictationLastResult: CardPracticeResult | null;
  dictationCorrectStreak: number;
  dictationNextReviewAt: Date | null;
  updatedAt: Date;
}

export interface CardContentPracticeStateEntity extends CardPracticeStateEntity {
  contentType: CardLearningContentType;
  contentVersion: string;
}

export interface CardSpeechAssetEntity {
  id: string;
  userId: string;
  entryId: string | null;
  segmentId: string | null;
  sourceKind: "review_segment" | "review_article" | "dictation_sentence" | "dictionary_term";
  cacheKey: string;
  provider: string;
  voiceCode: string;
  languageCode: string;
  sourceText: string;
  sourceTextHash: string;
  objectKey: string;
  objectUrl: string | null;
  objectUrlExpiresAt: Date | null;
  durationMs: number | null;
  wordMarks: unknown;
  sentenceMarks: unknown;
}

export interface CardImageAssetEntity {
  id: string;
  userId: string;
  entryId: string | null;
  ordinal: number;
  status: string;
  originalObjectKey: string;
  uploadObjectKey: string | null;
  thumbnailObjectKey: string | null;
  thumbnailStatus: string;
  thumbnailVersion: number;
  mimeType: string;
  fileSize: number;
  width: number;
  height: number;
  focusX: number;
  focusY: number;
  fileMd5: string | null;
  moderationRequestId: string | null;
  moderationSuggestion: string | null;
  moderationLabel: string | null;
  descriptionText: string | null;
  descriptionLanguageCode: string | null;
  descriptionSourceHash: string | null;
  descriptionPromptVersion: string | null;
  descriptionResultVersion: string | null;
  descriptionAuxiliarySegments: unknown | null;
  descriptionAuxiliaryLanguageCode: string | null;
  descriptionAuxiliaryPromptVersion: string | null;
  descriptionStatus: "not_requested" | "pending" | "auxiliary_pending" | "auxiliary_failed" | "completed" | "failed";
  descriptionError: string | null;
  descriptionUpdatedAt: Date | null;
  expiresAt: Date;
  claimedAt: Date | null;
  /** When the photo itself was taken, from the device library / EXIF. */
  capturedAt?: Date | null;
  /** Device photo-library asset id the image was picked from. */
  sourceAssetId?: string | null;
}

export interface CreateQueuedCardEntryInput {
  userId: string;
  mode?: "rewrite" | "corpus";
  collectionId: string | null;
  dateKey: string;
  title: string | null;
  originalText: string;
  originalContentHash: string;
  languageCode: string;
  appLocaleSnapshot: AppLocale;
  promptDifficultySnapshot: string;
  promptVersion: string;
  clientId: string;
  inputChars: number;
  imageUploadId?: string | null;
  generateImageDescription: boolean;
}

export interface CreateDirectCardEntryInput {
  userId: string;
  mode?: "rewrite" | "corpus";
  collectionId: string | null;
  dateKey: string;
  title: string | null;
  originalText: string | null;
  originalContentHash: string | null;
  rewrittenText: string | null;
  rewrittenLanguageCode: string | null;
  rewrittenSourceHash: string | null;
  translationText: string | null;
  translationLanguageCode: string | null;
  translationSourceHash: string | null;
  replyText: string | null;
  replyLanguageCode: string | null;
  replySourceHash: string | null;
  languageCode: string;
  appLocaleSnapshot: AppLocale;
  promptDifficultySnapshot: string;
  promptVersion: string;
  clientId: string;
  imageUploadIds: string[];
  generateImageDescription: boolean;
  segments: Array<{ ordinal: number; text: string; startUtf16: number; endUtf16: number }>;
  contentSegments: CardContentSegmentWrite[];
  createdAt?: Date;
}

export interface CompleteCardEntryInput {
  entryId: string;
  workerId: string;
  rewrittenText: string;
  rewrittenLanguageCode: string;
  rewrittenSourceHash: string;
  topic: string;
  embeddingInputHash: string;
  embeddingInputVersion: string;
  outputChars: number;
  publishedAt: Date;
  segments: Array<{
    ordinal: number;
    text: string;
    startUtf16: number;
    endUtf16: number;
  }>;
  contentSegments: CardContentSegmentWrite[];
}

export interface CardRepository {
  hideSamplesIfRealCardExists(userId: string, hiddenAt: Date): Promise<void>;
  hasAnyByUser(userId: string): Promise<boolean>;
  createSamples(input: {
    userId: string;
    dateKey: string;
    languageCode: string;
    appLocaleSnapshot: AppLocale;
    promptDifficultySnapshot: string;
    promptVersion: string;
  }): Promise<CardEntryEntity[]>;
  createTutorial(input: {
    userId: string;
    dateKey: string;
    languageCode: string;
    appLocaleSnapshot: AppLocale;
    promptDifficultySnapshot: string;
    promptVersion: string;
  }): Promise<CardEntryEntity[]>;
  createQueued(input: CreateQueuedCardEntryInput): Promise<CardEntryEntity>;
  createDirect(input: CreateDirectCardEntryInput): Promise<CardEntryEntity>;
  updateContent(input: {
    entryId: string;
    userId: string;
    collectionId: string | null;
    dateKey: string;
    recordedAt: Date;
    expectedOriginalContentHash: string | null;
    title: string | null;
    originalText: string | null;
    originalContentHash: string | null;
    rewrittenText: string | null;
    rewrittenLanguageCode: string | null;
    rewrittenSourceHash: string | null;
    translationText: string | null;
    translationLanguageCode: string | null;
    translationSourceHash: string | null;
    replyText: string | null;
    replyLanguageCode: string | null;
    replySourceHash: string | null;
    segments: Array<{ ordinal: number; text: string; startUtf16: number; endUtf16: number }>;
    contentSegments: CardContentSegmentWrite[];
    clearPractice: boolean;
  }): Promise<CardEntryEntity | null>;
  saveAuxiliarySegments(input: {
    entryId: string;
    userId: string;
    expectedRewrittenText: string;
    auxiliarySegments: Array<{ ordinal: number; text: string }>;
    auxiliaryLanguageCode: string;
    auxiliarySourceHash: string;
  }): Promise<CardEntryEntity | null>;
  saveContentAuxiliarySegments(input: {
    entryId: string;
    userId: string;
    contentType: CardLearningContentType;
    contentVersion: string;
    auxiliarySegments: Array<{ ordinal: number; text: string }>;
    auxiliaryLanguageCode: string;
    auxiliaryPromptVersion: string;
  }): Promise<CardEntryEntity | null>;
  markImageDescriptionsPending(entryId: string, userId: string, imageIds: string[]): Promise<CardEntryEntity | null>;
  saveImageDescriptionTexts(input: {
    entryId: string;
    userId: string;
    descriptions: Array<{
      imageId: string;
      text: string;
      languageCode: string;
      sourceHash: string;
      promptVersion: string;
      resultVersion: string;
    }>;
    contentSegments: CardContentSegmentWrite[];
  }): Promise<CardEntryEntity | null>;
  saveImageDescriptions(input: {
    entryId: string;
    userId: string;
    descriptions: Array<{
      imageId: string;
      text: string;
      languageCode: string;
      sourceHash: string;
      promptVersion: string;
      resultVersion: string;
      auxiliarySegments: Array<{ ordinal: number; text: string }>;
      auxiliaryLanguageCode: string;
      auxiliaryPromptVersion: string;
    }>;
    contentSegments: CardContentSegmentWrite[];
  }): Promise<CardEntryEntity | null>;
  markImageDescriptionsFailed(entryId: string, userId: string, imageIds: string[], error: string): Promise<CardEntryEntity | null>;
  markImageDescriptionAuxiliaryFailed(entryId: string, userId: string, imageIds: string[], error: string): Promise<CardEntryEntity | null>;
  restoreImageDescriptionsAfterRefreshFailure(
    entryId: string,
    userId: string,
    imageIds: string[],
    error: string,
  ): Promise<CardEntryEntity | null>;
  enqueueImageDescriptionJobs(entryId: string, userId: string, priority: number): Promise<number>;
  markPhraseRecommendationSeen(entryId: string, userId: string): Promise<CardEntryEntity | null>;
  listRecentPhraseRecommendationTexts(userId: string, limit: number): Promise<string[]>;
  appendPhraseRecommendation(input: {
    entryId: string;
    userId: string;
    contentType: CardLearningContentType;
    expectedSourceText: string;
    recommendation: {
      id: string;
      contentType: CardLearningContentType;
      contentVersion: string;
      segmentId: string;
      ordinal: number;
      startUtf16: number;
      endUtf16: number;
      text: string;
      meaning: string;
      distractors: string[];
      createdAt: string;
    } | null;
    promptVersion: string;
  }): Promise<CardEntryEntity | null>;
  refreshContentSegments(input: {
    entryId: string;
    userId: string;
    contentSegments: CardContentSegmentWrite[];
  }): Promise<CardEntryEntity | null>;
  findByUserClientId(userId: string, clientId: string): Promise<CardEntryEntity | null>;
  findByIdForUser(entryId: string, userId: string): Promise<CardEntryEntity | null>;
  findActiveByUser(userId: string): Promise<CardEntryEntity | null>;
  listByUserDate(userId: string, dateKey: string, limit: number): Promise<CardEntryEntity[]>;
  listByUser(
    userId: string,
    collectionId: string | null | undefined,
    limit: number,
    offset?: number,
    fromDateKey?: string,
  ): Promise<CardEntryEntity[]>;
  listPageByUser(input: {
    userId: string;
    collectionId: string | null | undefined;
    dateKey?: string;
    fromDateKey?: string;
    sortDirection?: "asc" | "desc";
    shuffleSeed?: string;
    includeLegacySamples?: boolean;
    favoritesOnly?: boolean;
    media?: "with" | "without";
    limit: number;
    cursor?: { createdAt: Date; id: string };
  }): Promise<CardEntryEntity[]>;
  /** Count one more encounter (the user opened the card). Null when not found. */
  recordEncounter(userId: string, cardId: string, at: Date): Promise<number | null>;
  /** Attach a validated video link to a card the user owns. */
  setLink(userId: string, cardId: string, link: { url: string; provider: string; title: string | null }): Promise<void>;
  /** Star or unstar a card. Returns false when the card does not exist. */
  setFavorite(userId: string, cardId: string, favoritedAt: Date | null): Promise<boolean>;
  listPodcastCardIds(userId: string, fromDateKey: string, toDateKey: string): Promise<string[]>;
  listDateKeysByUser(userId: string, fromDateKey: string, toDateKey: string): Promise<string[]>;
  aggregateCalendarByDate(userId: string, fromDateKey: string, toDateKey: string): Promise<Array<{
    dateKey: string;
    cardCount: number;
    originalChars: number;
    clozeBlankCount: number;
    clozeAttemptedBlankCount: number;
    clozeCorrectBlankCount: number;
  }>>;
  practiceHistory(userId: string): Promise<Array<{ clozeState: unknown }>>;
  calendarLifetimeTotals(userId: string): Promise<{ cardCount: number; recordedDays: number }>;
  findEarliestCompletedDateKey(userId: string): Promise<string | null>;
  /** Podcast home: card count and cover image per folder (custom cover, else the latest photo). */
  collectionPodcastStats(userId: string): Promise<Array<{ collectionId: string; cardCount: number; cover: CardImageAssetEntity | null }>>;
  /** Set (or clear) a folder cover to the first photo of one of the folder's cards. False when not allowed. */
  setCollectionCover(userId: string, collectionId: string, cardId: string | null): Promise<boolean>;
  /** Recent completed cards with their display text, for theme grouping. */
  listThemeSources(userId: string, limit: number): Promise<Array<{ id: string; text: string; cover: CardImageAssetEntity | null }>>;
  getThemeSnapshot(userId: string): Promise<{ promptVersion: string; sourceHash: string; sourceCount: number; themes: unknown; generatedAt: Date } | null>;
  saveThemeSnapshot(userId: string, snapshot: { promptVersion: string; sourceHash: string; sourceCount: number; themes: unknown }): Promise<void>;
  /** First photo of each day (earliest recorded card with an image) for calendar covers. */
  firstImageByDate(userId: string, fromDateKey: string, toDateKey: string): Promise<Array<{ dateKey: string; image: CardImageAssetEntity }>>;
  listRecentCompleted(userId: string, beforeDateKey: string, limit: number): Promise<CardEntryEntity[]>;
  listMemoryRoundEntries(userId: string, limit: number, cardIds?: string[], allowOriginalPractice?: boolean): Promise<CardEntryEntity[]>;
  claimNextQueued(workerId: string, leaseExpiresAt: Date): Promise<CardEntryEntity | null>;
  renewLease(entryId: string, workerId: string, leaseExpiresAt: Date): Promise<boolean>;
  complete(input: CompleteCardEntryInput): Promise<CardEntryEntity>;
  markFailedAndScrub(
    entryId: string,
    workerId: string | null,
    failedAt: Date,
    leaseExpiredBefore?: Date,
  ): Promise<CardEntryEntity | null>;
  listExpiredProcessing(now: Date, limit: number): Promise<CardEntryEntity[]>;
  markDeleted(entryId: string, userId: string, deletedAt: Date): Promise<boolean>;
  restoreDeleted(entryId: string, userId: string): Promise<boolean>;
  permanentlyDelete(entryId: string, userId: string): Promise<boolean>;
  listDeletedByUser(userId: string): Promise<CardEntryEntity[]>;
  deleteExpiredTrash(before: Date): Promise<number>;
  findPracticeState(userId: string, cardId: string): Promise<CardPracticeStateEntity | null>;
  listPracticeStates(userId: string, cardIds: string[]): Promise<CardPracticeStateEntity[]>;
  findContentPracticeState(
    userId: string,
    cardId: string,
    contentType: CardLearningContentType,
  ): Promise<CardContentPracticeStateEntity | null>;
  listContentPracticeStates(userId: string, cardIds: string[]): Promise<CardContentPracticeStateEntity[]>;
  saveContentDictationResult(input: {
    userId: string;
    cardId: string;
    contentType: CardLearningContentType;
    contentVersion: string;
    result: CardPracticeResult;
    practicedAt: Date;
    nextReviewAt: Date;
    correctStreak: number;
  }): Promise<CardContentPracticeStateEntity>;
  saveContentClozeState(input: {
    userId: string;
    cardId: string;
    contentType: CardLearningContentType;
    contentVersion: string;
    expectedVersion: number;
    state: unknown;
    result: CardPracticeResult | null;
    practicedAt: Date | null;
    nextReviewAt: Date | null;
    correctStreak: number;
    phraseMutation?: Parameters<CardRepository["saveClozeState"]>[0]["phraseMutation"];
  }): Promise<CardContentPracticeStateEntity | null>;
  saveDictationResult(input: {
    userId: string;
    cardId: string;
    result: CardPracticeResult;
    practicedAt: Date;
    nextReviewAt: Date;
    correctStreak: number;
  }): Promise<CardPracticeStateEntity>;
  saveClozeState(input: {
    userId: string;
    cardId: string;
    expectedVersion: number;
    state: unknown;
    result: CardPracticeResult | null;
    practicedAt: Date | null;
    nextReviewAt: Date | null;
    correctStreak: number;
    phraseMutation?:
      | {
          type: "add";
          languageCode: string;
          cardCreatedAt: Date;
          segmentId: string;
          startUtf16: number;
          endUtf16: number;
          surfaceText: string;
          normalizedText: string;
          clozeBlankId: string;
          normalizerVersion: string;
          inputHash: string;
        }
      | { type: "remove"; clozeBlankId: string };
  }): Promise<CardPracticeStateEntity | null>;
  deleteFailedTombstonesBefore(before: Date, limit: number): Promise<number>;
  findReadySpeechAsset(cacheKey: string): Promise<CardSpeechAssetEntity | null>;
  saveReadySpeechAsset(input: Omit<CardSpeechAssetEntity, "id">): Promise<CardSpeechAssetEntity>;
  updateSpeechAssetUrl(
    id: string,
    objectUrl: string | null,
    objectUrlExpiresAt: Date | null,
  ): Promise<CardSpeechAssetEntity>;
  listSpeechAssetsForCleanup(staleDictionaryBefore: Date, limit: number): Promise<CardSpeechAssetEntity[]>;
  claimSpeechAssetCleanup(id: string, staleDictionaryBefore: Date): Promise<boolean>;
  deleteSpeechAsset(id: string, staleDictionaryBefore: Date): Promise<boolean>;
  createImageUploadWithinQuota(input: {
    id: string;
    userId: string;
    quotaDateKey: string;
    objectKey: string;
    mimeType: string;
    fileSize: number;
    width: number;
    height: number;
    expiresAt: Date;
    capturedAt?: Date | null;
    sourceAssetId?: string | null;
  }): Promise<CardImageAssetEntity | null>;
  createImageUpload(input: {
    id: string;
    userId: string;
    objectKey: string;
    mimeType: string;
    fileSize: number;
    width: number;
    height: number;
    expiresAt: Date;
    capturedAt?: Date | null;
    sourceAssetId?: string | null;
  }): Promise<CardImageAssetEntity>;
  /** Which of these device asset ids already belong to a live card of this user. */
  setCapturedAt(userId: string, cardId: string, capturedAt: Date | null): Promise<void>;
  findCardsBySourceAssets(userId: string, sourceAssetIds: string[]): Promise<Array<{ sourceAssetId: string; cardId: string }>>;
  findImageUpload(id: string, userId: string): Promise<CardImageAssetEntity | null>;
  updateImageUploadModeration(input: {
    id: string;
    userId: string;
    status: string;
    fileMd5: string;
    moderationRequestId?: string | null;
    moderationSuggestion?: string | null;
    moderationLabel?: string | null;
    originalObjectKey?: string;
  }): Promise<CardImageAssetEntity | null>;
  markImageUploadCleanup(id: string, userId: string): Promise<CardImageAssetEntity | null>;
  updateImageThumbnail(input: {
    id: string;
    userId: string;
    thumbnailObjectKey: string;
    thumbnailVersion: number;
  }): Promise<CardImageAssetEntity | null>;
  listImageAssetsForCleanup(now: Date, limit: number): Promise<CardImageAssetEntity[]>;
  deleteUnclaimedImageAsset(id: string): Promise<boolean>;
  listImageUploadObjectsForCleanup(limit: number): Promise<CardImageAssetEntity[]>;
  clearImageUploadObjectKey(id: string, objectKey: string): Promise<boolean>;
  replaceEntryImage(input: {
    entryId: string;
    userId: string;
    imageUploadId: string | null;
  }): Promise<CardEntryEntity | null>;
  appendEntryImage(input: { entryId: string; userId: string; imageUploadId: string }): Promise<CardEntryEntity | null>;
  removeEntryImage(input: { entryId: string; userId: string; imageId: string }): Promise<CardEntryEntity | null>;
  updateEntryCoverFocus(input: { entryId: string; userId: string; imageId: string; focusX: number; focusY: number }): Promise<CardEntryEntity | null>;
}
