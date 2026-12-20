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
