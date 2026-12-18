import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

test("pending scheduling preserves long registration keys and existing callbacks", async () => {
  const db = new PGlite();
  try {
    const sql = (name: string) => readFileSync("migrations/" + name + ".sql", "utf8");
    await db.exec("CREATE TABLE agents (id BIGSERIAL PRIMARY KEY)");
    await db.exec(sql("007_insurance_job_callbacks"));
    const insert = (reg: string) => db.query(
      "INSERT INTO callback_jobs(vehicle_reg, vehicle_reg_raw, client_phone, client_phone_raw) VALUES ($1,$2,$3,$4)",
      [reg, " " + reg, "0722000001", "0722000001"]);
    await insert("KAA001A");
    const prefix = "A".repeat(100);
    await assert.rejects(insert(prefix + "1"), { code: "22001" });
    await db.exec(sql("20261218T1000_callback_import_text"));
    await insert(prefix + "1");
    await insert(prefix + "2");
    await assert.rejects(insert(prefix + "1"), { code: "23505" });
    const result = await db.query("SELECT vehicle_reg, vehicle_reg_raw FROM callback_jobs ORDER BY id");
    assert.deepEqual(result.rows, ["KAA001A", prefix + "1", prefix + "2"].map(reg =>
      ({vehicle_reg: reg, vehicle_reg_raw: " " + reg})));
  } finally {
    await db.close();
  }
});
