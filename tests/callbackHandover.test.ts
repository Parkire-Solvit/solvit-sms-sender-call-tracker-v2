import {getDataResetPreview} from "../dataReset";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {PGlite} from "@electric-sql/pglite";
import type {DbAdapter} from "../db";
import {eligible,changeHandover,handoverReport} from "../callbackHandover";
import {importCallbackJobs} from "../insuranceCallbacks";

test("pending age is strictly over the threshold",()=>{
  const row={status:"AMBER",age:60,days:60};
  assert.equal(eligible(row),false);
  assert.equal(eligible({...row,age:61}),true);
  assert.equal(eligible({...row,status:"GREEN",age:100}),false);
  assert.equal(eligible({...row,latest_outcome:"MAX_ATTEMPTS_REACHED",status:"RED"}),true);
});

test("December incident recovery, reporting, preview, archive and restore",async()=>{
 const pg=new PGlite();
 const migrate=(name:string)=>pg.exec(readFileSync("migrations/"+name+".sql","utf8"));
 function adapter(c:any): DbAdapter {
   const query=(s:string,args:any[]=[])=>{
     let n=0;
     return c.query(s.replace(/\?/g,()=>"$"+(++n)),args);
   };
   return {type:"postgresql",isConnected:true,statusMessage:"test",
     queryAll:async(s,args)=>(await query(s,args)).rows,
     queryOne:async(s,args)=>(await query(s,args)).rows[0]??null,
     execute:async(s,args)=>{
       const r=await query(s+(/^INSERT/i.test(s.trim())?" RETURNING id":""),args);
       return {lastInsertId:r.rows[0]?.id,affectedRows:r.affectedRows};
     },
     transaction:async work=>pg.transaction(tx=>work(adapter(tx)))
   };
 }
 const db=adapter(pg);
 try {
   await pg.exec(`CREATE TABLE agents(id serial primary key,name text unique,tag text,archived_at timestamptz);
     CREATE TABLE events(id serial, timestamp timestamptz, target_phone text, reg_no text,agent_id int,type text,status text);
     CREATE TABLE channel_partner_allocations(channel_partner text,assigned_agent_id int);
     CREATE TABLE pending_submission_jobs(id int); CREATE TABLE pending_submission_imports(id int);`);
   for(const name of ["007_insurance_job_callbacks","008_callback_outcome_logging","020_customer_email","023_disappearance_alert_settings",
     "024_callback_workflow_enhancements","032_data_reset_markers","20261218T1000_callback_import_text"])await migrate(name);
   await pg.exec(`INSERT INTO callback_imports(id,imported_at) VALUES (5,'2026-11-11 07:46:27.379546+00');
     INSERT INTO callback_jobs(vehicle_reg,vehicle_reg_raw,client_phone,client_phone_raw,first_imported_at,last_seen_in_import_at,channel_partner,initiated_date)
     SELECT 'K'||i,'K'||i,(700000000+i)::text,(700000000+i)::text,'2026-12-18 09:12:12+00','2026-12-18 09:12:12+00','Test','2025-09-15' FROM generate_series(1,966)i;
     INSERT INTO callback_job_logs(callback_job_id,outcome,logged_by,resulting_status)
       SELECT i,'NOT_READY','Test','AMBER' FROM generate_series(721,778)i;
     INSERT INTO events(timestamp,target_phone,reg_no) VALUES ('2026-12-19','700000779',null),('2026-12-19',null,'K780'),('2026-12-19','700000781',null);
     UPDATE callback_jobs SET status='RED',latest_outcome='MAX_ATTEMPTS_REACHED' WHERE id=1;`);
   await migrate("20261222T1500_scheduling_handover");
   const report=await handoverReport(db);
   assert.equal(report.recovery?.held,185);
   assert.equal(report.recovery?.backed,966);
   assert.equal(report.rows.filter(r=>r.held_at).length,185);
   const previewTotals=(await getDataResetPreview(db,"callbacks")).totals;
   assert.deepEqual([previewTotals.jobs,previewTotals.held,previewTotals.open],[966,185,780]);
   const one=report.rows.find(r=>Number(r.id)===1);
   const body={action:"archive",items:JSON.parse(JSON.stringify([one])),shared:true,partner:"Test",month:"2025-09",days:60};
   await assert.rejects(changeHandover(db,{...body,partner:"Other"},"admin"));
   await changeHandover(db,body,"admin");
   const upload={file_name:"list.xlsx",imported_by:"Test",requirePreview:true,rows:["K1","K782","K2","K2","NEW"].map(vehicle_reg=>({vehicle_reg,client_phone:"0722000001"}))};
   const badPhone={...upload, rows:[...upload.rows,{vehicle_reg:"CHECK",client_phone:"71234567",sheetRow:462}]};
   const incomplete=await importCallbackJobs(db,badPhone);
   assert.equal(incomplete.invalid,1);
   assert.equal(badPhone.rows[incomplete.rejected![0].index].vehicle_reg,"CHECK");
   const preview=await importCallbackJobs(db,upload);
   assert.deepEqual([preview.archived,preview.restored,preview.duplicates,preview.new_records_count],[1,1,1,1]);
   assert.equal((await db.queryOne("select count(*)::int n from queued_callback_jobs"))?.n,780);
   const stale=await importCallbackJobs(db,{...upload,confirmed:true,previewKey:"stale"});
   assert.equal(stale.requiresConfirmation,true);
   const saved=await importCallbackJobs(db,{...upload,confirmed:true,previewKey:preview.previewKey});
   assert.equal(saved.requiresConfirmation,undefined);
   assert.equal((await db.queryOne("select count(*)::int n from queued_callback_jobs"))?.n,782);
   const archived=await db.queryOne("select * from callback_jobs where id=1");
   await changeHandover(db,{action:"restore",items:JSON.parse(JSON.stringify([archived]))},"admin");
   assert.equal((await db.queryOne("select status from queued_callback_jobs where id=1"))?.status,"RED");
 } finally {await pg.close()}
});
