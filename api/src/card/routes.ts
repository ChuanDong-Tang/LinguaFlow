import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CardService } from "@lf/server/services/card/CardService.js";
import type { MemorySentenceMeaningService } from "@lf/server/services/card/MemorySentenceMeaningService.js";
import type { CardImageService } from "@lf/server/services/card/CardImageService.js";
import type { CardRelationService } from "@lf/server/services/card/CardRelationService.js";
import type { CardPodcastService } from "@lf/server/services/card/CardPodcastService.js";
import type { CardCollectionService } from "@lf/server/services/card/CardCollectionService.js";
import type { RecallService } from "@lf/server/services/card/RecallService.js";
import {
  CardImageModerationUnavailableError,
  CardImageProcessingUnavailableError,
  CardImageQuotaExceededError,
} from "@lf/server/services/card/CardImageService.js";
import {
  CardNotFoundError,
  CardImageNotReadyError,
  CardClientIdConsumedError,
  CardTaskInProgressError,
  CardValidationError,
  CardPracticeConflictError,
  CardLearningAccessError,
  CardContentConflictError,
} from "@lf/server/services/card/CardService.js";
import {
  DailyImageUploadLimitExceededError,
  ImageStorageQuotaExceededError,
  TokenRequestAlreadyExistsError,
  TokenQuotaExceededError,
} from "@lf/server/services/usage/UsageV2Service.js";
import type {
  CardLearningContentType,
  CreateCardEntryInput,
  SaveCardContentInput,
  UpdateCardClozeInput,
  UpdateCardContentInput,
} from "@lf/core/types/cardRecord.js";
import {
  AccountDisabledError,
  AccountPendingDeleteError,
  resolveActiveUserContext,
  UnauthorizedError,
} from "../auth/userContext.js";
import { resolveRequestId } from "../lib/httpResult.js";
import { resolveClientIp } from "../lib/rateLimit.js";
import type { SystemEventLogWriter } from "../lib/systemEventLog.js";
import { writeSystemEventLog } from "../lib/systemEventLog.js";
import { ResourceLimitedError } from "@lf/server/services/resource/ResourceGovernor.js";
import { getRuntimeConfig } from "@lf/server/config/runtimeConfig.js";

export interface CardRouteDeps {
  cardService: CardService;
  memorySentenceMeaningService?: MemorySentenceMeaningService;
  cardImageService: CardImageService;
  cardCollectionService: CardCollectionService;
  recallService: RecallService;
  cardRelationService?: CardRelationService;
  cardPodcastService?: CardPodcastService;
  cardEnabled: boolean;
  rateLimiter?: { consume(key: string, limit: number, windowMs: number): Promise<boolean> };
  userRepository: {
    findById: (userId: string) => Promise<{
      id: string;
      status: "active" | "disabled" | "pending_delete";
    } | null>;
  };
  systemEventLogRepository?: SystemEventLogWriter;
}

export function registerCardRoutes(app: FastifyInstance, deps: CardRouteDeps): void {
  const rateConfig = getRuntimeConfig();

  app.get("/cards/capabilities", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/capabilities");
    if (!userId) return;
    return reply.status(200).send({
      ok: true,
      request_id: requestId,
      data: {
        limits: {
          titleChars: rateConfig.cardTitleMaxChars,
          contentChars: rateConfig.cardContentMaxChars,
          imagesPerCard: rateConfig.cardImagesMaxPerCard,
          listPageSize: rateConfig.cardListPageSizeMax,
        },
      },
    });
  });

  app.get("/cards/inspirations", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/inspirations");
    if (!userId) return;
    const requestedLocale = (req.query as { appLocale?: unknown }).appLocale;
    const appLocale = requestedLocale === "zh-CN" || requestedLocale === "zh-TW" || requestedLocale === "en-US" || requestedLocale === "ja-JP"
      ? requestedLocale
      : undefined;
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`card:inspiration:user:${userId}`, 4, 3_600_000],
        [`card:inspiration:ip:${resolveClientIp(req)}`, 30, 60_000],
        ["card:inspiration:global", 120, 60_000],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many inspiration requests");
      }
      const data = await deps.cardService.inspirationQuestions({ userId, requestId, appLocale });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/bootstrap", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/bootstrap");
    if (!userId) return;
    const data = await deps.cardService.bootstrap(userId, (req.body as { tutorial?: unknown } | null)?.tutorial === true);
    return reply.status(200).send({ ok: true, request_id: requestId, data });
  });

  app.post("/cards/tutorial/restore", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/tutorial/restore");
    if (!userId) return;
    try {
      const data = await deps.cardService.restoreTutorial(userId);
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/search", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/search");
    if (!userId) return;
    const query = req.query as { q?: unknown; collectionId?: unknown; timeRange?: unknown; limit?: unknown };
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`card:search:user:${userId}`, rateConfig.cardSearchUserRateLimit, rateConfig.cardSearchRateWindowMs],
        [`card:search:ip:${resolveClientIp(req)}`, rateConfig.cardSearchIpRateLimit, rateConfig.cardSearchRateWindowMs],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      }
      const data = await deps.recallService.lexicalSearch(userId, {
        query: typeof query.q === "string" ? query.q : undefined,
        collectionId: typeof query.collectionId === "string" ? query.collectionId : undefined,
        timeRange: typeof query.timeRange === "string" ? query.timeRange : undefined,
        limit: Number(query.limit),
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/recall/seed-candidates", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/seed-candidates");
    if (!userId) return;
    const query = req.query as { mode?: unknown; exclude?: unknown; limit?: unknown };
    const excluded = typeof query.exclude === "string" ? query.exclude.split(",").filter(Boolean).slice(0, 50) : [];
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`recall:seed:user:${userId}`, rateConfig.recallSeedUserRateLimit, rateConfig.recallRateWindowMs],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      }
      const data = await deps.recallService.seedCandidates(
        userId,
        String(query.mode ?? "recommended"),
        excluded,
        Number(query.limit),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/recall/search", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/search");
    if (!userId) return;
    const query = req.query as { q?: unknown; collectionId?: unknown; timeRange?: unknown; limit?: unknown };
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`recall:search:user:${userId}`, rateConfig.recallSearchUserRateLimit, rateConfig.recallRateWindowMs],
        [`recall:search:ip:${resolveClientIp(req)}`, rateConfig.recallSearchIpRateLimit, rateConfig.recallRateWindowMs],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      }
      const rawQuery = typeof query.q === "string" ? query.q : undefined;
      const data = await deps.recallService.search(userId, {
        query: rawQuery,
        collectionId: typeof query.collectionId === "string" ? query.collectionId : undefined,
        timeRange: typeof query.timeRange === "string" ? query.timeRange : undefined,
        limit: Number(query.limit),
        semanticEnabled: Boolean(rawQuery?.trim()),
        consumeSemanticAllowance: () => consumeRecallSemanticSearchAllowance(deps.rateLimiter, userId, rateConfig),
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.post("/cards/recall/sessions", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions");
    if (!userId) return;
    const body = req.body as { seedRecordId?: unknown; launchMode?: unknown; launchContext?: unknown } | null;
    if (typeof body?.seedRecordId !== "string" || typeof body.launchMode !== "string") {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid recall seed");
    }
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`recall:create:user:${userId}`, rateConfig.recallCreateUserRateLimit, rateConfig.recallRateWindowMs],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      }
      const data = await deps.recallService.create(userId, {
        seedRecordId: body.seedRecordId,
        launchMode: body.launchMode,
        launchContext: body.launchContext,
      });
      return reply.status(201).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.post("/cards/recall/sessions/from-records", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions/from-records");
    if (!userId) return;
    const body = req.body as { recordIds?: unknown; query?: unknown } | null;
    if (!Array.isArray(body?.recordIds) || body.recordIds.some((value) => typeof value !== "string")) {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid recall records");
    }
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`recall:create:user:${userId}`, rateConfig.recallCreateUserRateLimit, rateConfig.recallRateWindowMs],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      }
      const data = await deps.recallService.createFromRecords(userId, {
        recordIds: body.recordIds,
        query: typeof body.query === "string" ? body.query : undefined,
      });
      return reply.status(201).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/recall/sessions/active", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions/active");
    if (!userId) return;
    const mode = (req.query as { mode?: string }).mode;
    const data = await deps.recallService.active(userId, mode === "blind" || mode === "recent" ? mode : undefined);
    return reply.status(200).send({ ok: true, request_id: requestId, data });
  });

  app.post("/cards/recall/sessions/:sessionId/resume", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions/:sessionId/resume");
    if (!userId) return;
    try {
      const data = await deps.recallService.resume(userId, String((req.params as { sessionId: string }).sessionId));
      return reply.send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/recall/sessions/:sessionId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions/:sessionId");
    if (!userId) return;
    try {
      const data = await deps.recallService.get(userId, String((req.params as { sessionId: string }).sessionId));
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.post("/cards/recall/sessions/:sessionId/nodes/:nodeId/expand", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions/:sessionId/nodes/:nodeId/expand");
    if (!userId) return;
    const params = req.params as { sessionId: string; nodeId: string };
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`recall:expand:user:${userId}`, rateConfig.recallExpandUserRateLimit, rateConfig.recallRateWindowMs],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      }
      const data = await deps.recallService.expand(userId, params.sessionId, params.nodeId);
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.patch("/cards/recall/sessions/:sessionId/nodes/:nodeId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions/:sessionId/nodes/:nodeId");
    if (!userId) return;
    const params = req.params as { sessionId: string; nodeId: string };
    const state = String((req.body as { state?: unknown } | null)?.state ?? "");
    try {
      const data = await deps.recallService.updateNode(userId, params.sessionId, params.nodeId, state);
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.post("/cards/recall/sessions/:sessionId/finish", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recall/sessions/:sessionId/finish");
    if (!userId) return;
    try {
      await deps.recallService.finish(userId, String((req.params as { sessionId: string }).sessionId));
      return reply.status(204).send();
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/collections", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections");
    if (!userId) return;
    return reply.status(200).send({
      ok: true,
      request_id: requestId,
      data: await deps.cardCollectionService.list(userId),
    });
  });

  app.post("/cards/collections", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections");
    if (!userId) return;
    try {
      const body = req.body as { name?: unknown; parentId?: unknown } | null;
      const data = await deps.cardCollectionService.create(
        userId,
        String(body?.name ?? ""),
        typeof body?.parentId === "string" && body.parentId ? body.parentId : null,
      );
      return reply.status(201).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.patch("/cards/collections/:collectionId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections/:collectionId");
    if (!userId) return;
    try {
      const data = await deps.cardCollectionService.rename(
        userId,
        String((req.params as { collectionId?: unknown }).collectionId ?? ""),
        String((req.body as { name?: unknown } | null)?.name ?? ""),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.delete("/cards/collections/:collectionId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections/:collectionId");
    if (!userId) return;
    try {
      await deps.cardCollectionService.remove(userId, String((req.params as { collectionId?: unknown }).collectionId ?? ""));
      return reply.status(204).send();
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.put("/cards/collections/:collectionId/favorite", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections/:collectionId/favorite");
    if (!userId) return;
    const isFavorite = (req.body as { isFavorite?: unknown } | null)?.isFavorite;
    if (typeof isFavorite !== "boolean") return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid favorite state");
    try {
      await deps.cardCollectionService.setFavorite(
        userId,
        String((req.params as { collectionId?: unknown }).collectionId ?? ""),
        isFavorite,
      );
      return reply.status(204).send();
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.put("/cards/collections/:collectionId/favorite-position", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections/:collectionId/favorite-position");
    if (!userId) return;
    const position = Number((req.body as { position?: unknown } | null)?.position);
    try {
      await deps.cardCollectionService.reorderFavorite(
        userId,
        String((req.params as { collectionId?: unknown }).collectionId ?? ""),
        position,
      );
      return reply.status(204).send();
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.put("/cards/collections/:collectionId/parent", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections/:collectionId/parent");
    if (!userId) return;
    const body = req.body as { parentId?: unknown; position?: unknown } | null;
    try {
      await deps.cardCollectionService.reparent(
        userId,
        String((req.params as { collectionId?: unknown }).collectionId ?? ""),
        typeof body?.parentId === "string" && body.parentId ? body.parentId : null,
        body?.position === undefined ? undefined : Number(body.position),
      );
      return reply.status(204).send();
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.put("/cards/:recordId/collection", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/collection");
    if (!userId) return;
    const body = req.body as { collectionId?: unknown } | null;
    const collectionId = body?.collectionId === null ? null : typeof body?.collectionId === "string" ? body.collectionId : undefined;
    if (collectionId === undefined) return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid collection id");
    try {
      await deps.cardCollectionService.move(userId, [String((req.params as { recordId?: unknown }).recordId ?? "")], collectionId);
      return reply.status(204).send();
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.put("/cards/collection", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collection");
    if (!userId) return;
    const body = req.body as { recordIds?: unknown; collectionId?: unknown } | null;
    const collectionId = body?.collectionId === null ? null : typeof body?.collectionId === "string" ? body.collectionId : undefined;
    if (!Array.isArray(body?.recordIds) || !body.recordIds.every((id) => typeof id === "string") || collectionId === undefined) {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid collection move");
    }
    try {
      await deps.cardCollectionService.move(userId, body.recordIds as string[], collectionId);
      return reply.status(204).send();
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.patch("/cards/:recordId/title", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/title");
    if (!userId) return;
    try {
      const rawTitle = (req.body as { title?: unknown } | null)?.title;
      const title = rawTitle === null ? null : typeof rawTitle === "string" ? rawTitle : undefined;
      if (title === undefined) {
        return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid title");
      }
      const data = await deps.cardCollectionService.updateTitle(
        userId,
        String((req.params as { recordId?: unknown }).recordId ?? ""),
        title,
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.post("/cards", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards");
    if (!userId) return;
    const body = req.body as Partial<CreateCardEntryInput> | null;
    if (!body || typeof body.clientId !== "string") {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid card entry");
    }
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`card:create:user:${userId}`, rateConfig.cardCreateUserRateLimit, rateConfig.cardCreateRateWindowMs],
        [`card:create:ip:${resolveClientIp(req)}`, rateConfig.cardCreateIpRateLimit, rateConfig.cardCreateRateWindowMs],
        ["card:create:global", rateConfig.cardCreateGlobalRateLimit, rateConfig.cardCreateRateWindowMs],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many Card creation requests");
      }
      const data = await deps.cardService.create({
        userId,
        requestId,
        body: {
          clientId: body.clientId,
          mode: body.mode === "corpus" ? "corpus" : "rewrite",
          collectionId: body.collectionId === null ? null : typeof body.collectionId === "string" ? body.collectionId : null,
          title: body.title === null ? null : typeof body.title === "string" ? body.title : undefined,
          originalText: typeof body.originalText === "string" ? body.originalText : null,
          rewrittenText: typeof body.rewrittenText === "string" ? body.rewrittenText : null,
          translationText: typeof body.translationText === "string" ? body.translationText : null,
          replyText: typeof body.replyText === "string" ? body.replyText : null,
          generateRewrite: body.generateRewrite !== false,
          generateImageDescription: body.generateImageDescription !== false,
          imageUploadIds: Array.isArray(body.imageUploadIds)
            ? body.imageUploadIds.filter((value): value is string => typeof value === "string")
            : [],
          imageUploadId: typeof body.imageUploadId === "string" ? body.imageUploadId : null,
          link: body.link && typeof body.link === "object" && typeof (body.link as { url?: unknown }).url === "string"
            ? { url: (body.link as { url: string }).url, title: typeof (body.link as { title?: unknown }).title === "string" ? (body.link as { title: string }).title : null }
            : null,
        },
      });
      return reply.status(202).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/generate-preview", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/generate-preview");
    if (!userId) return;
    const body = req.body as { target?: unknown; sourceText?: unknown } | null;
    const target = body?.target;
    if ((target !== "expression" && target !== "translation" && target !== "reply") || typeof body?.sourceText !== "string") {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid generation request");
    }
    try {
      const data = await deps.cardService.generateDraftContent({
        userId, requestId, target, sourceText: body.sourceText,
        usageApiVersion: "v2",
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.patch("/cards/:recordId/content", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/content");
    if (!userId) return;
    const recordId = String((req.params as { recordId?: unknown }).recordId ?? "");
    const body = (req.body ?? {}) as UpdateCardContentInput;
    try {
      const data = await deps.cardService.updateContent(userId, `card:${recordId}`, body);
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/:recordId/save", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/save");
    if (!userId) return;
    const recordId = String((req.params as { recordId?: unknown }).recordId ?? "");
    const body = req.body as Partial<SaveCardContentInput> | null;
    const selectedTargets = body?.selectedTargets;
    const hasTitle = Boolean(body && Object.prototype.hasOwnProperty.call(body, "title"));
    const hasCollectionId = Boolean(body && Object.prototype.hasOwnProperty.call(body, "collectionId"));
    if (typeof body?.originalText !== "string" || !Array.isArray(selectedTargets)
      || selectedTargets.some((target) => target !== "expression" && target !== "translation" && target !== "reply")
      || (hasTitle && body?.title !== null && typeof body?.title !== "string")
      || (hasCollectionId && body?.collectionId !== null && typeof body?.collectionId !== "string")) {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid card save request");
    }
    try {
      const data = await deps.cardService.saveContent({
        userId,
        requestId,
        recordId: `card:${recordId}`,
        body: {
          originalText: body.originalText,
          selectedTargets,
          ...(hasTitle
            ? { title: body.title as string | null }
            : {}),
          ...(hasCollectionId
            ? { collectionId: body.collectionId as string | null }
            : {}),
        },
        usageApiVersion: "v2",
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/:recordId/generate", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/generate");
    if (!userId) return;
    const recordId = String((req.params as { recordId?: unknown }).recordId ?? "");
    const body = req.body as { target?: unknown; contentType?: unknown } | null;
    const target = body?.target;
    const contentType = body?.contentType;
    if (target !== "expression" && target !== "translation" && target !== "auxiliary" && target !== "reply") {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid generation target");
    }
    if (contentType !== undefined && (!isLearningContentType(contentType) || target !== "auxiliary")) {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid auxiliary content type");
    }
    try {
      const data = await deps.cardService.generateContent({
        userId,
        requestId,
        recordId: `card:${recordId}`,
        target,
        ...(contentType !== undefined ? { auxiliaryContentType: contentType } : {}),
        usageApiVersion: "v2",
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/:recordId/image-descriptions", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/image-descriptions");
    if (!userId) return;
    const recordId = String((req.params as { recordId?: unknown }).recordId ?? "");
    const imageId = (req.body as { imageId?: unknown } | null)?.imageId;
    if (imageId !== undefined && (typeof imageId !== "string" || !imageId.trim() || imageId.length > 128)) {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid image id");
    }
    try {
      const data = await deps.cardService.generateImageDescriptions({
        userId,
        requestId,
        recordId: `card:${recordId}`,
        ...(typeof imageId === "string" ? { imageId: imageId.trim() } : {}),
        usageApiVersion: "v2",
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/:recordId/phrase-recommendations", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/phrase-recommendations");
    if (!userId) return;
    const recordId = String((req.params as { recordId?: unknown }).recordId ?? "");
    const contentType = (req.body as { contentType?: unknown } | null)?.contentType;
    if (contentType !== undefined && !isLearningContentType(contentType)) {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid learning content type");
    }
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`card:phrase-recommendation:user:${userId}`, 20, 3_600_000],
        [`card:phrase-recommendation:ip:${resolveClientIp(req)}`, 30, 60_000],
        ["card:phrase-recommendation:global", 120, 60_000],
      ])) {
        return failure(reply, 429, requestId, "RATE_LIMITED", "Too many recommendation requests");
      }
      const data = await deps.cardService.generatePhraseRecommendation({
        userId,
        requestId,
        recordId: `card:${recordId}`,
        ...(contentType !== undefined ? { contentType } : {}),
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/:recordId/automatic-cloze", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/automatic-cloze");
    if (!userId) return;
    const recordId = String((req.params as { recordId?: unknown }).recordId ?? "");
    const contentTypes = (req.body as { contentTypes?: unknown } | null)?.contentTypes;
    if (!Array.isArray(contentTypes) || !contentTypes.length || contentTypes.length > 8 || !contentTypes.every(isLearningContentType)) {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid automatic cloze content types");
    }
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`card:auto-cloze:user:${userId}`, 20, 3_600_000],
        [`card:auto-cloze:ip:${resolveClientIp(req)}`, 30, 60_000],
        ["card:auto-cloze:global", 120, 60_000],
      ])) return failure(reply, 429, requestId, "RATE_LIMITED", "Too many automatic cloze requests");
      const data = await deps.cardService.generateAutomaticCloze({
        userId, requestId, recordId: `card:${recordId}`, contentTypes,
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/image-sources", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/image-sources");
    if (!userId) return;
    const body = req.body as { sourceAssetIds?: unknown } | null;
    const ids = Array.isArray(body?.sourceAssetIds) ? body.sourceAssetIds.filter((id): id is string => typeof id === "string") : [];
    try {
      const items = await deps.cardImageService.linkedCards(userId, ids);
      return reply.send({ ok: true, request_id: requestId, data: { items } });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/image-uploads", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/image-uploads");
    if (!userId) return;
    if (!await consumeLimits(deps.rateLimiter, [[
      `card:image-upload:user:${userId}`,
      rateConfig.cardImageUploadUserRateLimit,
      rateConfig.cardImageUploadRateWindowMs,
    ]])) {
      await writeSystemEventLog(deps.systemEventLogRepository, {
        requestId,
        userId,
        module: "resource",
        event: "resource.rate_limited",
        level: "warn",
        status: "failed",
        errorCode: "RATE_LIMITED",
        errorMessage: "image upload rate limit exceeded",
        metadata: {
          resource: "image_upload",
          scope: "user_rate",
          path: "/cards/image-uploads",
          limit: rateConfig.cardImageUploadUserRateLimit,
          windowMs: rateConfig.cardImageUploadRateWindowMs,
        },
      });
      return failure(reply, 429, requestId, "RATE_LIMITED", "图片处理过于频繁，请稍后再试");
    }
    const body = req.body as { mimeType?: unknown; fileSize?: unknown; width?: unknown; height?: unknown; capturedAt?: unknown; sourceAssetId?: unknown } | null;
    try {
      const data = await deps.cardImageService.createUpload({
        userId,
        mimeType: String(body?.mimeType ?? ""),
        fileSize: Number(body?.fileSize),
        width: Number(body?.width),
        height: Number(body?.height),
        usageApiVersion: "v2",
        capturedAt: parseCaptureTime(body?.capturedAt),
        sourceAssetId: typeof body?.sourceAssetId === "string" && body.sourceAssetId.length > 0 && body.sourceAssetId.length <= 256 ? body.sourceAssetId : null,
      });
      return reply.status(201).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      if (error instanceof ImageStorageQuotaExceededError
        || error instanceof DailyImageUploadLimitExceededError
        || error instanceof CardImageQuotaExceededError) {
        await writeSystemEventLog(deps.systemEventLogRepository, {
          requestId,
          userId,
          module: "resource",
          event: "resource.quota_exceeded",
          level: "warn",
          status: "failed",
          errorCode: error.code,
          errorMessage: error.message,
          metadata: {
            resource: "image_upload",
            scope: "user_quota",
            path: "/cards/image-uploads",
          },
        });
      }
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/image-uploads/:uploadId/complete", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/image-uploads/:uploadId/complete");
    if (!userId) return;
    try {
      const data = await deps.cardImageService.complete(
        userId,
        String((req.params as { uploadId?: unknown }).uploadId ?? ""),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/image-uploads/:uploadId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/image-uploads/:uploadId");
    if (!userId) return;
    try {
      const data = await deps.cardImageService.status(userId, String((req.params as { uploadId?: unknown }).uploadId ?? ""));
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.delete("/cards/image-uploads/:uploadId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/image-uploads/:uploadId");
    if (!userId) return;
    await deps.cardImageService.remove(userId, String((req.params as { uploadId?: unknown }).uploadId ?? ""));
    return reply.status(204).send();
  });

  app.get("/cards", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards");
    if (!userId) return;
    const query = req.query as { dateKey?: unknown; collectionId?: unknown; unclassified?: unknown; limit?: unknown; offset?: unknown; fromDateKey?: unknown };
    try {
      const data = typeof query.dateKey === "string" && query.dateKey
        ? await deps.cardService.listDate(userId, query.dateKey)
        : await deps.cardService.listLibrary(
            userId,
            query.unclassified === "true" ? null : typeof query.collectionId === "string" ? query.collectionId : undefined,
            Number(query.limit),
            Number(query.offset),
            typeof query.fromDateKey === "string" && query.fromDateKey ? query.fromDateKey : undefined,
          );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.get("/cards/page", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/page");
    if (!userId) return;
    const query = req.query as {
      dateKey?: unknown;
      collectionId?: unknown;
      unclassified?: unknown;
      limit?: unknown;
      cursor?: unknown;
      fromDateKey?: unknown;
      sort?: unknown;
      shuffleSeed?: unknown;
      tutorial?: unknown;
      favorites?: unknown;
      media?: unknown;
      practice?: unknown;
    };
    try {
      const data = await deps.cardService.listLibraryPage(userId, {
        favoritesOnly: query.favorites === "true",
        media: query.media === "with" || query.media === "without" ? query.media : undefined,
        practice: query.practice === "unclozed" || query.practice === "unanswered" || query.practice === "mistakes" || query.practice === "perfect" ? query.practice : undefined,
        collectionId: query.unclassified === "true" ? null : typeof query.collectionId === "string" ? query.collectionId : undefined,
        dateKey: typeof query.dateKey === "string" && query.dateKey ? query.dateKey : undefined,
        fromDateKey: typeof query.fromDateKey === "string" && query.fromDateKey ? query.fromDateKey : undefined,
        limit: Number(query.limit),
        cursor: typeof query.cursor === "string" && query.cursor ? query.cursor : undefined,
        tutorial: query.tutorial === "v1",
        sort: query.sort === "oldest" ? "oldest" : "newest",
        shuffleSeed: typeof query.shuffleSeed === "string" ? query.shuffleSeed : undefined,
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.get("/cards/date-keys", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/date-keys");
    if (!userId) return;
    const query = req.query as { fromDateKey?: unknown; toDateKey?: unknown };
    try {
      const data = await deps.cardService.listDateKeys(
        userId,
        String(query.fromDateKey ?? ""),
        String(query.toDateKey ?? ""),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.get("/cards/calendar-summary", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/calendar-summary");
    if (!userId) return;
    const query = req.query as { fromDateKey?: unknown; toDateKey?: unknown; includeLifetime?: unknown; includePractice?: unknown };
    try {
      const data = await deps.cardService.calendarSummary(
        userId,
        String(query.fromDateKey ?? ""),
        String(query.toDateKey ?? ""),
        query.includeLifetime === "1",
        query.includePractice === "1",
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.get("/cards/practice/queue", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/practice/queue");
    if (!userId) return;
    const limit = Number((req.query as { limit?: unknown })?.limit ?? 20);
    const data = await deps.cardService.practiceQueue(userId, limit);
    return reply.status(200).send({ ok: true, request_id: requestId, data });
  });

  app.get("/cards/practice/memory-round", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/practice/memory-round");
    if (!userId) return;
    const limit = Number((req.query as { limit?: unknown })?.limit ?? 40);
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`memory-round:read:user:${userId}`, rateConfig.recallSeedUserRateLimit, rateConfig.recallRateWindowMs],
      ])) return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      const data = await deps.cardService.memoryRoundCandidates(userId, limit);
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/practice/memory-round/validate", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/practice/memory-round/validate");
    if (!userId) return;
    const candidates: Array<{
      recordId: string;
      contentType: CardLearningContentType | null;
      contentVersion: string | null;
    }> = Array.isArray((req.body as { candidates?: unknown } | null)?.candidates)
      ? (req.body as { candidates: unknown[] }).candidates.slice(0, 60).flatMap((value) => {
          if (!value || typeof value !== "object" || !("recordId" in value) || typeof value.recordId !== "string" || value.recordId.length > 200) return [];
          const contentType = "contentType" in value ? value.contentType : null;
          const contentVersion = "contentVersion" in value ? value.contentVersion : null;
          if (contentType !== null && !isLearningContentType(contentType)) return [];
          if (contentVersion !== null && (typeof contentVersion !== "string" || contentVersion.length > 300)) return [];
          if ((contentType === null) !== (contentVersion === null)) return [];
          return [{
            recordId: value.recordId,
            contentType: contentType as CardLearningContentType | null,
            contentVersion: contentVersion as string | null,
          }];
        })
      : [];
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`memory-round:validate:user:${userId}`, rateConfig.recallSeedUserRateLimit, rateConfig.recallRateWindowMs],
      ])) return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      const data = await deps.cardService.memoryRoundCandidates(userId, Math.max(1, candidates.length), candidates);
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/practice/memory-round/meaning", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled || !deps.memorySentenceMeaningService) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/practice/memory-round/meaning");
    if (!userId) return;
    const body = req.body as { recordId?: unknown; contentType?: unknown; contentVersion?: unknown; segmentId?: unknown } | null;
    const recordId = typeof body?.recordId === "string" ? body.recordId : "";
    const segmentId = typeof body?.segmentId === "string" ? body.segmentId : "";
    const contentType = body?.contentType;
    const contentVersion = body?.contentVersion;
    if (!recordId || recordId.length > 200 || !segmentId || segmentId.length > 200
      || (contentType !== null && !isLearningContentType(contentType))
      || (contentVersion !== null && (typeof contentVersion !== "string" || contentVersion.length > 300))
      || ((contentType === null) !== (contentVersion === null))) {
      return failure(reply, 400, requestId, "INVALID_MEMORY_MEANING_REQUEST", "Invalid memory meaning request");
    }
    try {
      if (!await consumeLimits(deps.rateLimiter, [
        [`memory-round:meaning:user:${userId}`, rateConfig.recallSeedUserRateLimit, rateConfig.recallRateWindowMs],
      ])) return failure(reply, 429, requestId, "RATE_LIMITED", "Too many requests");
      const [candidate] = await deps.cardService.memoryRoundCandidates(userId, 1, [{
        recordId,
        contentType: contentType as CardLearningContentType | null,
        contentVersion: contentVersion as string | null,
      }]);
      const segment = candidate?.segments.find((item) => item.id === segmentId);
      if (!candidate || !segment) return failure(reply, 404, requestId, "MEMORY_SENTENCE_NOT_FOUND", "Memory sentence not found");
      const data = await deps.memorySentenceMeaningService.resolve({
        userId,
        requestId,
        sentence: segment.text,
        sourceLanguage: candidate.languageCode,
      });
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.put("/cards/:cardId/practice/dictation", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:cardId/practice/dictation");
    if (!userId) return;
    const params = req.params as { cardId?: unknown };
    const body = req.body as { result?: unknown; contentType?: unknown; contentVersion?: unknown } | null;
    try {
      const data = await deps.cardService.updateDictation(
        userId,
        `card:${String(params.cardId ?? "")}`,
        String(body?.result ?? "") as "correct" | "incorrect" | "revealed",
        { contentType: body?.contentType, contentVersion: body?.contentVersion },
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.put("/cards/:cardId/practice/cloze", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:cardId/practice/cloze");
    if (!userId) return;
    const params = req.params as { cardId?: unknown };
    try {
      const data = await deps.cardService.updateCloze(
        userId,
        `card:${String(params.cardId ?? "")}`,
        req.body as UpdateCardClozeInput,
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.get("/cards/recent-fragments", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/recent-fragments");
    if (!userId) return;
    const query = req.query as { beforeDateKey?: unknown; limit?: unknown };
    try {
      const data = await deps.cardService.listRecent(
        userId,
        String(query.beforeDateKey ?? ""),
        Number(query.limit ?? 2),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.get("/cards/:recordId/related-topics", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/related-topics");
    if (!userId) return;
    if (!await consumeRelationAllowance(deps.rateLimiter, userId, resolveClientIp(req), rateConfig)) {
      return failure(reply, 429, requestId, "RATE_LIMITED", "Too many relation requests");
    }
    if (!deps.cardRelationService) {
      return reply.status(200).send({ ok: true, request_id: requestId, data: [] });
    }
    const { recordId } = req.params as { recordId: string };
    const rawLimit = (req.query as { limit?: unknown } | null)?.limit;
    const limit = typeof rawLimit === "string" ? Number(rawLimit) : undefined;
    const data = await deps.cardRelationService.relatedTopics(userId, recordId, limit);
    return reply.status(200).send({ ok: true, request_id: requestId, data });
  });

  app.get("/cards/:recordId/related-phrases", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/related-phrases");
    if (!userId) return;
    if (!await consumeRelationAllowance(deps.rateLimiter, userId, resolveClientIp(req), rateConfig)) {
      return failure(reply, 429, requestId, "RATE_LIMITED", "Too many relation requests");
    }
    if (!deps.cardRelationService) {
      return reply.status(200).send({ ok: true, request_id: requestId, data: [] });
    }
    const { recordId } = req.params as { recordId: string };
    const rawLimit = (req.query as { limit?: unknown } | null)?.limit;
    const limit = typeof rawLimit === "string" ? Number(rawLimit) : undefined;
    const data = await deps.cardRelationService.relatedPhrases(userId, recordId, limit);
    return reply.status(200).send({ ok: true, request_id: requestId, data });
  });

  app.get("/cards/phrases/:phraseId/occurrences", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/phrases/:phraseId/occurrences");
    if (!userId) return;
    if (!await consumeRelationAllowance(deps.rateLimiter, userId, resolveClientIp(req), rateConfig)) {
      return failure(reply, 429, requestId, "RATE_LIMITED", "Too many relation requests");
    }
    if (!deps.cardRelationService) {
      return reply.status(200).send({ ok: true, request_id: requestId, data: { items: [], nextCursor: null } });
    }
    const { phraseId } = req.params as { phraseId: string };
    const query = req.query as { cursor?: unknown; limit?: unknown };
    const data = await deps.cardRelationService.phraseOccurrences(
      userId,
      phraseId,
      typeof query.cursor === "string" ? query.cursor : undefined,
      Number(query.limit),
    );
    return reply.status(200).send({ ok: true, request_id: requestId, data });
  });

  app.get("/cards/:recordId/progress", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/progress");
    if (!userId) return;
    if (!await consumeRelationAllowance(deps.rateLimiter, userId, resolveClientIp(req), rateConfig)) {
      return failure(reply, 429, requestId, "RATE_LIMITED", "Too many relation requests");
    }
    return reply.status(200).send({ ok: true, request_id: requestId, data: [] });
  });

  app.get("/cards/:recordId/relations", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/relations");
    if (!userId) return;
    if (!await consumeRelationAllowance(deps.rateLimiter, userId, resolveClientIp(req), rateConfig)) {
      return failure(reply, 429, requestId, "RATE_LIMITED", "Too many relation requests");
    }
    if (!deps.cardRelationService) {
      return reply.status(200).send({ ok: true, request_id: requestId, data: [] });
    }
    const { recordId } = req.params as { recordId: string };
    const query = (req.query ?? {}) as { limit?: unknown; topics?: unknown };
    const limit = typeof query.limit === "string" ? Number(query.limit) : undefined;
    const topicLimit = typeof query.topics === "string" ? Number(query.topics) : undefined;
    const data = await deps.cardRelationService.relations(userId, recordId, limit, topicLimit);
    return reply.status(200).send({ ok: true, request_id: requestId, data });
  });

  app.get("/cards/:recordId/status", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/status");
    if (!userId) return;
    try {
      const data = await deps.cardService.taskStatus(
        userId,
        decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? "")),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.get("/cards/:recordId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId");
    if (!userId) return;
    try {
      const data = await deps.cardService.detail(
        userId,
        decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? "")),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.delete("/cards/:recordId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId");
    if (!userId) return;
    try {
      await deps.cardService.delete(
        userId,
        decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? "")),
      );
      return reply.status(204).send();
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/:recordId/encounter", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]); reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/encounter"); if (!userId) return;
    try {
      const recordId = decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? ""));
      return reply.status(200).send({ ok: true, request_id: requestId, data: await deps.cardService.recordEncounter(userId, recordId) });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  for (const [method, favorited] of [["put", true], ["delete", false]] as const) {
    app[method]("/cards/:recordId/favorite", async (req, reply) => {
      const requestId = resolveRequestId(req.headers["x-request-id"]); reply.header("x-request-id", requestId);
      const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/favorite"); if (!userId) return;
      try {
        const recordId = decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? ""));
        return reply.status(200).send({ ok: true, request_id: requestId, data: await deps.cardService.setFavorite(userId, recordId, favorited) });
      } catch (error) { return handleCardError(reply, requestId, error); }
    });
  }

  app.get("/cards/podcast/range", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/podcast/range");
    if (!userId) return;
    const query = req.query as { fromDateKey?: unknown; toDateKey?: unknown };
    try {
      const data = await deps.cardService.podcastRange(
        userId,
        typeof query.fromDateKey === "string" ? query.fromDateKey : "",
        typeof query.toDateKey === "string" ? query.toDateKey : "",
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  // Podcast home: folder covers + AI themes (themes may take a few seconds the
  // first time; afterwards they are served from the per-user snapshot).
  app.get("/cards/podcast/home", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]); reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/podcast/home"); if (!userId) return;
    if (!deps.cardPodcastService) return reply.status(200).send({ ok: true, request_id: requestId, data: { folders: [], themes: [] } });
    const appLocale = typeof (req.query as { appLocale?: unknown } | null)?.appLocale === "string" ? (req.query as { appLocale: string }).appLocale : null;
    try {
      const [folders, themes] = await Promise.all([
        deps.cardPodcastService.folders(userId),
        deps.cardPodcastService.themes(userId, appLocale).catch(() => []),
      ]);
      return reply.status(200).send({ ok: true, request_id: requestId, data: { folders, themes } });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.put("/cards/collections/:collectionId/cover", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]); reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/collections/:collectionId/cover"); if (!userId) return;
    if (!deps.cardPodcastService) return failure(reply, 404, requestId, "NOT_FOUND", "Podcast is unavailable");
    const collectionId = String((req.params as { collectionId?: unknown }).collectionId ?? "");
    const body = (req.body ?? {}) as { recordId?: unknown };
    const recordId = typeof body.recordId === "string" ? body.recordId : null;
    try {
      const ok = await deps.cardPodcastService.setFolderCover(userId, collectionId, recordId);
      if (!ok) return failure(reply, 404, requestId, "NOT_FOUND", "Folder or photo not found");
      return reply.status(200).send({ ok: true, request_id: requestId, data: { ok: true } });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.get("/cards/trash", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]); reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/trash"); if (!userId) return;
    try { return reply.status(200).send({ ok: true, request_id: requestId, data: await deps.cardService.trash(userId) }); }
    catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.post("/cards/:recordId/restore", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]); reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/restore"); if (!userId) return;
    try { await deps.cardService.restore(userId, decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? ""))); return reply.status(204).send(); }
    catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.delete("/cards/:recordId/permanent", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]); reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/permanent"); if (!userId) return;
    try { await deps.cardService.permanentlyDelete(userId, decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? ""))); return reply.status(204).send(); }
    catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.post("/cards/:recordId/image", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/image");
    if (!userId) return;
    const body = req.body as { imageUploadId?: unknown } | null;
    if (!body || typeof body.imageUploadId !== "string") {
      return failure(reply, 400, requestId, "VALIDATION_FAILED", "Invalid image upload id");
    }
    try {
      const data = await deps.cardService.replaceImage(
        userId,
        decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? "")),
        body.imageUploadId,
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

  app.post("/cards/:recordId/images", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/images");
    if (!userId) return;
    const recordId = String((req.params as { recordId?: unknown }).recordId ?? "");
    const imageUploadId = String((req.body as { imageUploadId?: unknown } | null)?.imageUploadId ?? "");
    try {
      const data = await deps.cardService.appendImage(userId, `card:${recordId}`, imageUploadId);
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.delete("/cards/:recordId/images/:imageId", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/images/:imageId");
    if (!userId) return;
    const params = req.params as { recordId?: unknown; imageId?: unknown };
    try {
      const data = await deps.cardService.removeImage(
        userId,
        `card:${String(params.recordId ?? "")}`,
        String(params.imageId ?? ""),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.patch("/cards/:recordId/images/:imageId/cover-position", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/images/:imageId/cover-position");
    if (!userId) return;
    const params = req.params as { recordId?: unknown; imageId?: unknown };
    const body = req.body as { focusX?: unknown; focusY?: unknown } | null;
    try {
      const data = await deps.cardService.updateCoverFocus(
        userId,
        `card:${String(params.recordId ?? "")}`,
        String(params.imageId ?? ""),
        Number(body?.focusX),
        Number(body?.focusY),
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) { return handleCardError(reply, requestId, error); }
  });

  app.delete("/cards/:recordId/image", async (req, reply) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    reply.header("x-request-id", requestId);
    if (!deps.cardEnabled) return cardDisabled(reply, requestId);
    const userId = await resolveCardUser(req, reply, deps, requestId, "/cards/:recordId/image");
    if (!userId) return;
    try {
      const data = await deps.cardService.replaceImage(
        userId,
        decodeURIComponent(String((req.params as { recordId?: unknown }).recordId ?? "")),
        null,
      );
      return reply.status(200).send({ ok: true, request_id: requestId, data });
    } catch (error) {
      return handleCardError(reply, requestId, error);
    }
  });

}

async function consumeRecallSemanticSearchAllowance(
  rateLimiter: CardRouteDeps["rateLimiter"],
  userId: string,
  config: ReturnType<typeof getRuntimeConfig>,
): Promise<boolean> {
  return consumeLimits(rateLimiter, [
    [`recall:semantic:daily:user:${userId}`, config.recallSemanticSearchDailyLimit, 86_400_000],
  ]);
}

async function consumeRelationAllowance(
  rateLimiter: CardRouteDeps["rateLimiter"],
  userId: string,
  ip: string,
  config: ReturnType<typeof getRuntimeConfig>,
): Promise<boolean> {
  return consumeLimits(rateLimiter, [
    [`card:relation:user:${userId}`, config.cardRelationUserRateLimit, config.cardSearchRateWindowMs],
    [`card:relation:ip:${ip}`, config.cardRelationIpRateLimit, config.cardSearchRateWindowMs],
  ]);
}

type RateLimitCheck = readonly [key: string, limit: number, windowMs: number];

export async function consumeLimits(
  rateLimiter: CardRouteDeps["rateLimiter"],
  checks: RateLimitCheck[],
): Promise<boolean> {
  if (!rateLimiter) return true;
  for (const [key, limit, windowMs] of checks) {
    if (!await rateLimiter.consume(key, limit, windowMs)) {
      const metricScope = key.split(":").slice(0, 3).join(":");
      await rateLimiter.consume(
        `metrics:card-rate-limit-rejected:${metricScope}`,
        2_000_000_000,
        86_400_000,
      ).catch(() => false);
      return false;
    }
  }
  return true;
}

async function resolveCardUser(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: CardRouteDeps,
  requestId: string,
  path: string,
): Promise<string | null> {
  try {
    const context = await resolveActiveUserContext({
      authorization: req.headers.authorization,
      userRepository: deps.userRepository,
    });
    return context.userId;
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      failure(reply, 401, requestId, error.code, error.message);
      return null;
    }
    if (error instanceof AccountDisabledError || error instanceof AccountPendingDeleteError) {
      await writeSystemEventLog(deps.systemEventLogRepository, {
        requestId,
        module: "auth",
        event: "auth.card_access_denied",
        level: "warn",
        status: "failed",
        errorCode: error.code,
        metadata: { path },
      });
      failure(reply, 403, requestId, error.code, error.message);
      return null;
    }
    throw error;
  }
}

function handleCardError(reply: FastifyReply, requestId: string, error: unknown) {
  if (error instanceof TokenQuotaExceededError) {
    return failure(reply, 402, requestId, error.code, error.message);
  }
  if (error instanceof TokenRequestAlreadyExistsError) {
    return failure(reply, 409, requestId, error.code, error.message);
  }
  if (error instanceof ImageStorageQuotaExceededError) {
    return failure(reply, 413, requestId, error.code, error.message);
  }
  if (error instanceof DailyImageUploadLimitExceededError) {
    return failure(reply, 429, requestId, error.code, error.message);
  }
  if (error instanceof ResourceLimitedError) {
    return failure(reply, 429, requestId, error.code, "请求较多，请稍后重试");
  }
  if (error instanceof CardValidationError) {
    return failure(reply, 400, requestId, error.code, error.message);
  }
  if (error instanceof CardPracticeConflictError) {
    return failure(reply, 409, requestId, error.code, "练习内容已在其他设备更新，请刷新后重试");
  }
  if (error instanceof CardLearningAccessError) {
    return failure(reply, 403, requestId, error.code, error.message);
  }
  if (error instanceof CardContentConflictError) {
    return failure(reply, 409, requestId, error.code, "记录已发生变化，请刷新后重试");
  }
  if (error instanceof CardTaskInProgressError) {
    return failure(reply, 409, requestId, error.code, "上一条还在整理，请稍候");
  }
  if (error instanceof CardNotFoundError) {
    return failure(reply, 404, requestId, error.code, "记录不存在");
  }
  if (error instanceof CardImageNotReadyError) {
    return failure(reply, 409, requestId, error.code, "图片还没有准备好");
  }
  if (error instanceof CardClientIdConsumedError) {
    return failure(reply, 409, requestId, error.code, "请重新发送这条记录");
  }
  if (error instanceof CardImageModerationUnavailableError) {
    return failure(reply, 503, requestId, error.code, "图片暂时无法审核，请稍后重试");
  }
  if (error instanceof CardImageProcessingUnavailableError) {
    return failure(reply, 503, requestId, error.code, "图片暂时无法处理，请稍后重试");
  }
  if (error instanceof CardImageQuotaExceededError) {
    return failure(reply, 429, requestId, error.code, "云端图片额度已用完");
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = String(error.code);
    if (code === "DAILY_QUOTA_EXCEEDED") {
      return failure(reply, 429, requestId, code, "字符额度不足");
    }
    if (code === "CARD_IMAGE_QUOTA_EXCEEDED") {
      return failure(reply, 429, requestId, code, "云端图片额度已用完");
    }
    if (code === "CONTENT_BLOCKED") {
      return failure(reply, 400, requestId, code, "这段内容暂时无法发送");
    }
    if (code === "CARD_VALIDATION_FAILED" || code === "CARD_LANGUAGE_UNSUPPORTED") {
      return failure(reply, 400, requestId, code, "卡片内容或目标语言无效");
    }
    if (code.startsWith("RECALL_")) {
      const status = code.endsWith("NOT_FOUND") ? 404 : 400;
      return failure(reply, status, requestId, code, status === 404 ? "探索记录不存在" : "探索参数无效");
    }
    if (code === "CARD_SEARCH_INVALID") {
      return failure(reply, 400, requestId, code, "搜索内容无效");
    }
    if (code.startsWith("AZURE_EMBEDDING_")) {
      return failure(reply, 503, requestId, code, "语义关联服务暂时不可用");
    }
  }
  throw error;
}

function failure(
  reply: FastifyReply,
  status: number,
  requestId: string,
  code: string,
  message: string,
) {
  return reply.status(status).send({
    ok: false,
    request_id: requestId,
    error: { code, message },
  });
}

function cardDisabled(reply: FastifyReply, requestId: string) {
  return failure(reply, 503, requestId, "CARD_DISABLED", "生活记录功能正在准备中");
}

function isLearningContentType(value: unknown): value is CardLearningContentType {
  return value === "original" || value === "rewrite" || value === "reply"
    || typeof value === "string" && /^image:[A-Za-z0-9_-]{1,128}$/u.test(value);
}

/** A photo's own capture time: a valid ISO timestamp, not in the future (1 day of clock skew allowed). */
function parseCaptureTime(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time) || time < Date.UTC(1990, 0, 1) || time > Date.now() + 24 * 60 * 60 * 1000) return null;
  return date;
}
