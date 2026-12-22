import test from "node:test";
import assert from "node:assert/strict";
import { importCallbackJobs } from "../insuranceCallbacks";
import type { DbAdapter } from "../db";

test("failed imports and confirmation previews roll back provisional callback writes", async () => {
  let commits = 0, rollbacks = 0, inserts = 0;
  const tx = {
    async queryAll(sql: string) {
      if (sql.includes("FROM agents")) return [{id: 1, name: "Test"}];
      if (sql.includes("SELECT id, vehicle_reg FROM queued_callback_jobs")) return [{id: 1, vehicle_reg:"OLD"}];
      return [];
    },
    async queryOne(sql: string) {
      if (sql.includes("FROM callback_settings")) return {callback_team_tag:"Callback Team"};
      if (sql.includes("COUNT(*)")) return {cnt:2};
      return null;
    },
    async execute(sql: string, args: unknown[]) {
      if (sql.includes("INSERT INTO callback_jobs")) {
        if (args[0] === "FAIL") throw new Error("Invalid second row");
        inserts++;
      }
      return {lastInsertId: 2, affectedRows:1};
    }
  };
  const db = {
    async transaction(work: (client: typeof tx) => Promise<unknown>) {
      try { const result = await work(tx); commits++; return result; }
      catch (error) { rollbacks++; throw error; }
    }
  } as unknown as DbAdapter;
  const row = {vehicle_reg:"NEW", client_phone:"0722000001"};
  const upload = {file_name:"test.xlsx", imported_by:"Test", rows:[row]};
  await assert.rejects(importCallbackJobs(db, {...upload, rows:[row,{...row,vehicle_reg:"FAIL"}]}), /Invalid second row/);
  const preview = await importCallbackJobs(db, upload);
  assert.equal(preview.requiresConfirmation, true);
  assert.equal(preview.totalCurrentlyOpen, 1);
  assert.equal(preview.new_records_count, 1);
  assert.deepEqual([inserts,rollbacks,commits],[2,2,0]);
  const saved = await importCallbackJobs(db, {...upload, confirmed:true});
  assert.equal(saved.auto_closed_absent_count, 1);
  assert.deepEqual([inserts,rollbacks,commits],[3,2,1]);
});