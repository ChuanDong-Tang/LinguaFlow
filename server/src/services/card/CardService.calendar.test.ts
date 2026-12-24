import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PrismaCardRepository } from "../../infrastructure/repository/PrismaCardRepository.js";
import { CardService } from "./CardService.js";

test("sidebar includes older days once while the calendar stays range-scoped", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE cards ("userId" TEXT, "dateKey" TEXT, status TEXT, "deletedAt" TEXT, "isSample" BOOLEAN);
      INSERT INTO cards VALUES
        ('me','2024-01-01','completed',NULL,false),
        ('me','2024-01-01','completed',NULL,false),
        ('me','2026-12-01','completed',NULL,false),
        ('me','2026-12-02','completed','deleted',false),
        ('me','2026-12-03','completed',NULL,true),
        ('me','2026-12-04','pending',NULL,false),
        ('other','2026-12-05','completed',NULL,false);`);
    const repo = new PrismaCardRepository({
      $queryRawUnsafe: async (sql: string, userId: string) => db.prepare(sql).all({ $1: userId }),
    } as never);
    repo.findEarliestCompletedDateKey = async () => "2024-01-01";
    repo.aggregateCalendarByDate = async () => [{ dateKey: "2026-12-01", cardCount: 1, originalChars: 8,
      clozeBlankCount: 0, clozeAttemptedBlankCount: 0, clozeCorrectBlankCount: 0 }];
    const service = new CardService(repo, {} as never, {} as never, {} as never, 60000);
    const args = ["me", "2026-10-01", "2026-12-20"] as const;
    const sidebar = await service.calendarSummary(...args, true);
    assert.deepEqual(sidebar.lifetimeTotals, { cardCount: 3, recordedDays: 2 });
    assert.deepEqual(sidebar.totals, { cardCount: 1, recordedDays: 1, originalChars: 8 });
    assert.equal(sidebar.days.length, 1);
    assert.equal("lifetimeTotals" in await service.calendarSummary(...args), false);
    assert.deepEqual(await repo.calendarLifetimeTotals("empty"), { cardCount: 0, recordedDays: 0 });
  } finally {
    db.close();
  }
});

test("account practice counts repeats across content, excludes samples, deleted cards and superseded legacy rows", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE cards (id TEXT, userId TEXT, status TEXT, deletedAt TEXT, isSample BOOLEAN);
      CREATE TABLE card_content_practice_states (userId TEXT, cardId TEXT, clozeState TEXT);
      CREATE TABLE card_practice_states (userId TEXT, cardId TEXT, clozeState TEXT);
      INSERT INTO cards VALUES ('a','me','completed',NULL,false), ('b','me','completed',NULL,false),
        ('c','me','completed','gone',false), ('d','me','completed',NULL,true), ('e','other','completed',NULL,false);
      INSERT INTO card_content_practice_states VALUES ('me','a','3'), ('me','a','1'), ('me','c','5'), ('other','e','6');
      INSERT INTO card_practice_states VALUES ('me','a','9'), ('me','b','0'), ('me','d','4');`);
    const repo = new PrismaCardRepository({
      $queryRawUnsafe: async (sql: string, userId: string) => db.prepare(sql).all({ $1: userId }).map(row => ({
        clozeState: { blanks: [{ id: "word", attempts: Number(row.clozeState) + 1, correctCount: Number(row.clozeState) }] },
      })),
    } as never);
    repo.findEarliestCompletedDateKey = async () => null;
    repo.aggregateCalendarByDate = async () => [];
    const service = new CardService(repo, {} as never, {} as never, {} as never, 60000);
    const summary = await service.calendarSummary("me", "2026-01-01", "2026-01-01", false, true);
    assert.deepEqual(summary.practice, { blanks: 3, attempted: 3, correct: 4, incorrect: 3, learning: 1, fluent: 1, markedOnly: 0 });
    assert.equal("practice" in await service.calendarSummary("me","2026-01-01","2026-01-01"), false);
  } finally { db.close(); }
});
