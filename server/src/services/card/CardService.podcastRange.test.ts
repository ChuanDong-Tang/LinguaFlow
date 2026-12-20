import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PrismaCardRepository } from "../../infrastructure/repository/PrismaCardRepository.js";
import { CardService, CardValidationError } from "./CardService.js";

test("podcast range includes both dates, skips gaps and returns all eligible cards in stable order", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE cards (id TEXT, userId TEXT, dateKey TEXT, recordedAt TEXT, status TEXT, deletedAt TEXT, isSample BOOLEAN);
      INSERT INTO cards VALUES
        ('before','me','2025-12-30','10:00','completed',NULL,false),
        ('last','me','2026-01-02','08:00','completed',NULL,false),
        ('after','me','2026-01-03','08:00','completed',NULL,false),
        ('foreign','other','2026-01-01','09:00','completed',NULL,false),
        ('sample','me','2026-01-01','10:00','completed',NULL,true),
        ('deleted','me','2026-01-01','11:00','completed','deleted',false),
        ('pending','me','2026-01-01','12:00','pending',NULL,false),
        ('first','me','2025-12-31','08:00','completed',NULL,false);`);
    const insert = db.prepare("INSERT INTO cards VALUES (?, 'me','2025-12-31','09:00','completed',NULL,false)");
    const ids = Array.from({ length: 75 }, (_, i) => String(i + 100));
    for (const id of [...ids].reverse()) insert.run(id);
    const repo = new PrismaCardRepository({
      $queryRawUnsafe: async (sql: string, user: string, from: string, to: string) =>
        db.prepare(sql).all({ $1: user, $2: from, $3: to }),
    } as never);
    const service = new CardService(repo, {} as never, {} as never, {} as never, 60000);
    const range = (from: string, to: string) => service.podcastRange("me", from, to);
    assert.deepEqual((await range("2025-12-31", "2026-01-02")).recordIds,
      ["first", ...ids, "last"].map((id) => "card:" + id));
    assert.deepEqual(await range("2026-01-01", "2026-01-01"), { recordIds: [] });
    assert.deepEqual(await range("2026-01-02", "2026-01-02"), { recordIds: ["card:last"] });
    await assert.rejects(range("2026-01-02", "2025-12-31"), CardValidationError);
    await assert.rejects(range("2026-02-29", "2026-03-01"), CardValidationError);
  } finally {
    db.close();
  }
});
