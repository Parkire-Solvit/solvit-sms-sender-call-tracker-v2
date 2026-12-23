import test from "node:test";
import assert from "node:assert/strict";
import {registrationList,vehicleReportRows,registrationNeedsReview} from "../src/lib/schedulingRegistrations";

test("recognises only complete vehicle lists and keeps non-plate identifiers intact",()=>{
  assert.deepEqual(registrationList("KAA 123AKAB 654 B and KAA123A"),["KAA123A","KAB654B"]);
  assert.deepEqual(registrationList("KAAA 123 A / KAAA 234B"),["KAAA123A","KAAA234B"]);
  assert.deepEqual(registrationList("KAA123A ZH1234"),["KAA123A","ZH1234"]);
  for (const raw of ["KAA123A 12345", "KAA 123A", "ABC123-4567890","KAA123A KBB123B unknown"])
    assert.deepEqual(registrationList(raw),[raw]);
});
test("ten plates stay linked to a single callback with no double counting",()=>{
  const plates=Array.from({length:10},(_,i)=>"KAAA 10"+i+" A");
  const rows=vehicleReportRows([{id:5,vehicle_reg_raw:plates.join("  ")}]);
  assert.equal(rows.length,10);
  assert.equal(rows.filter(r=>r.first).length,1);
  assert.ok(rows.every(r=>r.job.id===5 && r.groupSize===10));
});

test("flags non-numeric placeholders without altering genuine chassis identifiers",()=>{
  assert.equal(registrationNeedsReview("Pending"),true);
  assert.equal(registrationNeedsReview("ABC123-4567890"),false);
});
