import { registrationDetails, registrationNeedsReview, vehicleReportRows } from "../lib/schedulingRegistrations";
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import * as XLSX from 'xlsx';

type Job = {
  id:string; vehicle_reg_raw:string; channel_partner:string; started:string; age:number; days:number;
  status:string; latest_outcome:string; client_name:string; client_phone_raw:string; updated_at:string;
  attempt_count:number; sms_count:number; last_attempt_at:string; last_sms_at:string; remarks:string; brian_reason:string;
  archived_at:string; held_at:string; eligible:boolean;
};
type Report = {rows:Job[]; imports:{file_name:string; imported_at:string; imported_by:string; new_records_count:number; reverted_at:string}[];
  recovery?:{backed:number; held:number}};
const monthOf=(r:Job)=>r.started?.slice(0,7)||'Unknown';
const date=(v:string)=>v ? new Date(v).toLocaleString('en-GB',{timeZone:'Africa/Nairobi'}) : '';
const button="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40";
const reason=(r:Job)=>[r.latest_outcome==='MAX_ATTEMPTS_REACHED' && 'Maximum attempts',r.age>r.days && 'Over '+r.days+' days'].filter(Boolean).join(' / ');

export function CallbackHandover({refresh}:{refresh:()=>void}) {
  const [open,setOpen]=useState(false);
  const [report,setReport]=useState<Report>();
  const [month,setMonth]=useState('');
  const [partner,setPartner]=useState('');
  const [mode,setMode]=useState('Eligible');
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [exported,setExported]=useState('');
  const rows=report?.rows||[];
  const months=[...new Set(rows.map(monthOf))].sort().reverse();
  const group=rows.filter(r=>monthOf(r)===month);
  const partners=[...new Set(group.map(r=>r.channel_partner||'Unassigned Partner'))].sort();
  const cohort=group.filter(r=>!partner||(r.channel_partner||'Unassigned Partner')===partner);
  const active=cohort.filter(r=>!r.archived_at&&!r.held_at);
  const days=rows[0]?.days??60;
  const views:Record<string,Job[]>={
    Eligible:cohort.filter(r=>r.eligible),
    'Maximum attempts':active.filter(r=>r.latest_outcome==='MAX_ATTEMPTS_REACHED'),
    ['Open over '+days+' days']:active.filter(r=>r.status==='AMBER'&&r.age>days),
    'Other open':active.filter(r=>r.status==='AMBER'&&!r.eligible),
    Scheduled:active.filter(r=>r.latest_outcome==='SCHEDULED'),
    Archived:cohort.filter(r=>r.archived_at),
    Held:cohort.filter(r=>r.held_at),
    Total:cohort
  };
  const list=views[mode]||[];
  const flagged=list.filter(r=>registrationNeedsReview(r.vehicle_reg_raw)).length;
  const key=JSON.stringify([month,partner,list.map(r=>[r.id,r.updated_at])]);
  const canExport=!!partner&&partner!=='Unassigned Partner'&&list.length>0&&mode==='Eligible';
  async function load(){
    setBusy(true);setExported('');setReport(undefined);
    try{
      const res=await fetch('/api/callback-handover');
      if(!res.ok) throw Error('Could not load the handover report. Check administrator access.');
      const data:Report=await res.json();
      setReport(data);
      setMonth(old=>data.rows.some(r=>monthOf(r)===old)?old:data.rows.map(monthOf).filter(m=>m!=='Unknown').sort().reverse()[0]||'Unknown');
    }catch(e){setMessage((e as Error).message)}finally{setBusy(false)}
  }
  function download(){
    if(!canExport)return;
    const workbook=XLSX.utils.book_new();
    const sheet=XLSX.utils.json_to_sheet(vehicleReportRows(list).map(({job:r,registration,first,groupSize})=>({
      Partner:partner, Registration:registrationNeedsReview(registration)?'Verify registration':registration, 'Callback ID':String(r.id), 'Vehicles on callback':groupSize, Customer:r.client_name, Contact:r.client_phone_raw,
      Initiated:r.started,'Days since initiation':r.age,Reason:reason(r),Calls:first?r.attempt_count:null,SMS:first?r.sms_count:null,
      'Last attempt (EAT)':date([r.last_attempt_at,r.last_sms_at].filter(Boolean).sort().pop()||''),Outcome:r.latest_outcome,Remarks:r.remarks||r.brian_reason, 'Activity scope':groupSize>1?'Shared callback. Counts shown on first registration only.':'Single registration'
    })));
    sheet['!cols']=[28,20,16,23,30,25,16,22,36,10,10,24,28,50,56].map(wch=>({wch}));
    XLSX.utils.book_append_sheet(workbook,sheet,'Client handover');
    XLSX.writeFile(workbook,'Handover-'+partner.replace(/[^a-z0-9]/gi,'-')+'-'+month+'.xlsx');
    setExported(key);setMessage('Report exported. Share it with the client before archiving.');
  }
  async function change(items:Job[],action:'archive'|'restore'){
    if(!window.confirm(action==='archive'
      ? 'Confirm you have shared the '+month+' report with '+partner+'. Archive '+items.length+' callback jobs?'
      : 'Return '+items[0].vehicle_reg_raw+' to the list with its previous status?'))return;
    setBusy(true);
    try{
      const res=await fetch('/api/callback-handover',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action,month,partner,days,shared:action==='archive',items:items.map(({id,updated_at})=>({id,updated_at}))})});
      const result=await res.json();
      if(!res.ok)throw Error(result.error||'Could not save changes.');
      setMessage(result.changed+' records updated.');refresh();await load();
    }catch(e){setMessage((e as Error).message)}finally{setBusy(false)}
  }
  return <>
    <button className={button} onClick={()=>{setOpen(true);setMessage('');setMode('Eligible');setPartner('');load()}}>Client handover & archive</button>
    {open&&createPortal(<div className="fixed inset-0 z-[9999] grid place-items-center bg-slate-950/60 p-4">
      <section role="dialog" aria-modal="true" aria-label="Client handover" className="max-h-[94vh] w-full max-w-6xl overflow-auto rounded-2xl bg-white p-5 text-sm text-slate-800 shadow-xl">
        <header className="flex items-center justify-between"><h2 className="text-xl font-bold">Client handover & archive</h2>
          <button className={button} disabled={busy} onClick={()=>setOpen(false)}>Close</button></header>
        <p className="my-2 text-slate-600">Review by initiation month. Eligible vehicles have reached maximum attempts or remain open after {days} days. Counts are callback jobs. Exports list each registration with shared activity counted once per job.</p>
        {report?.recovery&&<p className="rounded-lg bg-amber-50 p-3">December recovery · {report.recovery.backed} backed up · {report.recovery.held} originally held · {rows.filter(r=>r.held_at).length} still held across all months</p>}
        <details className="my-3"><summary className="cursor-pointer font-semibold">Recent imports</summary>
          {report?.imports.map(i=><p key={i.imported_at}>{date(i.imported_at)} EAT · {i.file_name} · {i.imported_by} · {i.new_records_count} new {i.reverted_at?'(reverted)':''}</p>)}</details>
        <div className="flex flex-wrap gap-3 items-center">
          <label>Month <select className={button} value={month} onChange={e=>{setMonth(e.target.value);setPartner('');setMessage('')}}>{months.map(m=><option key={m}>{m}</option>)}</select></label>
          <label>Partner <select className={button} value={partner} onChange={e=>{setPartner(e.target.value);setMessage('')}}><option value="">All partners</option>{partners.map(p=><option key={p}>{p}</option>)}</select></label>
          <button className={button} disabled={busy} onClick={()=>{setMessage('');load()}}>Refresh</button>
        </div>
        <div className="my-4 flex flex-wrap gap-2">{Object.entries(views).map(([title,items])=>
          <button key={title} className={mode===title?'rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white':button} onClick={()=>setMode(title)}>{title} · {items.length}</button>)}</div>
        {flagged>0&&<p className="my-2 text-amber-800">{flagged} identifiers have no digits. The export labels these as Verify registration. Check them before sharing.</p>}
        {mode==='Eligible'&&<div className="flex flex-wrap items-center gap-3">
          <button disabled={!canExport||busy} className={button} onClick={download}>Export client Excel ({vehicleReportRows(list).length} rows)</button>
          <button disabled={busy||!canExport||exported!==key} className="rounded-lg bg-rose-600 p-2 text-xs font-bold text-white disabled:opacity-40" onClick={()=>change(list,'archive')}>Mark as shared & archive</button>
          {!canExport&&<small>Select one named partner with eligible vehicles to export.</small>}
        </div>}
        <p role="status" className="my-3 font-semibold">{busy?'Loading…':message}</p>
        <div className="max-h-[43vh] overflow-auto"><table className="w-full text-left text-xs"><thead className="sticky top-0 bg-slate-100"><tr>{['Registration','Partner','Initiated','Age (days)','Outcome','Handover'].map(h=><th className="p-2" key={h}>{h}</th>)}</tr></thead>
          <tbody>{list.map(r=><tr className="border-b border-slate-100" key={r.id}><td className="p-2">{registrationDetails(r.vehicle_reg_raw)}</td><td>{r.channel_partner}</td><td>{r.started||'Unknown'}</td><td>{r.age??'—'}</td><td>{r.latest_outcome||r.status}</td>
          <td>{r.held_at||r.archived_at?<>{r.held_at?'Held':date(r.archived_at)} <button disabled={busy} className={button} onClick={()=>change([r],'restore')}>Restore</button></>:r.eligible?reason(r):'—'}</td></tr>)}</tbody></table>
          {!busy&&!list.length&&<p className="p-5 text-center">No matching vehicles</p>}</div>
      </section></div>,document.body)}
  </>;
}
