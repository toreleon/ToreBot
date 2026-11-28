import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type PhoneSendReceipt = { state: "pending" | "sent"; generation: string; before: number };
export type PhoneSendJournal = {
  generation: string;
  receipt(recipient: string, message: string): PhoneSendReceipt | null;
  begin(recipient: string, message: string, before: number): void;
  confirm(recipient: string, message: string): void;
};

export function openPhoneSendJournal(dataDir: string, scope: string, generation: string) {
  const directory = join(dataDir, "phone-use");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "sends.sqlite"));
  const key = (recipient: string, message: string) =>
    createHash("sha256").update(JSON.stringify([scope, recipient, message])).digest("hex");
  try {
    db.exec(`PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS sends (
        key TEXT PRIMARY KEY, state TEXT NOT NULL, generation TEXT NOT NULL, before INTEGER NOT NULL
      )`);
    const lookup = db.prepare("SELECT state, generation, before FROM sends WHERE key = ?");
    const start = db.prepare(`INSERT INTO sends VALUES (?, 'pending', ?, ?)
      ON CONFLICT(key) DO UPDATE SET state = 'pending', generation = excluded.generation, before = excluded.before
      WHERE sends.state = 'sent' AND sends.generation <> excluded.generation`);
    const complete = db.prepare("UPDATE sends SET state = 'sent', generation = ? WHERE key = ? AND state = 'pending'");
    return {
      generation,
      receipt(recipient: string, message: string) {
        return (lookup.get(key(recipient, message)) as PhoneSendReceipt | undefined) ?? null;
      },
      begin(recipient: string, message: string, before: number) {
        if (start.run(key(recipient, message), generation, before).changes !== 1) {
          throw new Error("A send is already recorded for this message. Check the conversation first.");
        }
      },
      confirm(recipient: string, message: string) {
        complete.run(generation, key(recipient, message));
      },
      close: () => db.close(),
    } satisfies PhoneSendJournal & { close(): void };
  } catch (error) {
    db.close();
    throw error;
  }
}
