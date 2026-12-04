import assert from "node:assert/strict";
import test from "node:test";
import { CardImageDescriptionWorkerService } from "./CardImageDescriptionWorkerService.js";
import { CARD_IMAGE_DESCRIPTION_PROMPT_VERSION, CARD_IMAGE_DESCRIPTION_RESULT_VERSION } from "@lf/core/Prompts/cardImageDescriptionPrompt.js";

async function failureCase(error: Error) {
  const job = { id: "job", userId: "user", sourceId: "image", attempts: 1, inputVersion: `${CARD_IMAGE_DESCRIPTION_PROMPT_VERSION}:${CARD_IMAGE_DESCRIPTION_RESULT_VERSION}:hash` };
  const retries: any[] = []; const events: any[] = [];
  let generationCalls = 0;
  const service = new CardImageDescriptionWorkerService({
    claimNextImageDescriptionJob: async () => job,
    loadImageDescriptionSource: async () => ({ cardId: "card", imageId: "image", forceRegenerate: false }),
    rescheduleOrFail: async (...args: any[]) => { retries.push(args); },
    completeJob: async () => { assert.fail("failed generation cannot be marked complete"); },
  } as any, {
    generateImageDescriptions: async () => { generationCalls++; throw error; },
  } as any, { create: async (event: any) => { events.push(event); } } as any);
  assert.equal(await service.claimAndProcess("worker"), true);
  assert.equal(generationCalls, 1);
  assert.equal(retries.length, 1);
  return { retryAt: retries[0][2], options: retries[0][3], event: events[0] };
}

test("image HTTP 400 fails once and remains observable", async () => {
  const result = await failureCase(Object.assign(new Error("UPSTREAM_AI_ERROR"), { code: "UPSTREAM_AI_ERROR", status: 400 }));
  assert.equal(result.retryAt, null);
  assert.equal(result.event.status, "failed");
  assert.equal(result.event.level, "error");
  assert.equal(result.event.metadata.upstreamStatus, 400);
});

test("busy image work waits, preserves attempts, and is informational", async () => {
  const start = Date.now();
  const result = await failureCase(Object.assign(new Error("busy"), { code: "TASK_IN_PROGRESS" }));
  assert.ok(result.retryAt.getTime() >= start + 30_000);
  assert.equal(result.options.preserveAttempt, true);
  assert.equal(result.event.status, "ignored");
  assert.equal(result.event.level, "info");
});
