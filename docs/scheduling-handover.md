# Pending Scheduling

## Reconcile a workbook

Open **Client handover & archive** as an administrator. The recovery banner shows the snapshot size, the initial hold count and the current hold count. Recent imports lists completed imports including reversals. The settings record total includes held and archived vehicles.

The December 18 recovery applies only to the verified database with 966 jobs, the exact November import and 246 unmarked additions from the incident window. If those checks fail, stop and reconcile the newer imports before attempting a manual recovery. The migration saves a database snapshot of jobs, phone links, outcome history and imports in callback_recovery_20261218 before holding untouched records. It does not delete or modify call and SMS events. A hold is reversible using Restore.

Upload the complete latest list, with all partners in the first worksheet. Preview the totals and check absent vehicles carefully. Confirming marks absent open vehicles as scheduled. Cancel if the list covers only part of the queue. Existing closed and archived jobs stay unchanged. A held registration returns with the same job ID when included in a confirmed import. Invalid rows are skipped and the first valid row per registration wins. A queue change may require another preview.

## Hand over by client

1. In Master Settings set the handover age in days. The default is 60. Open jobs qualify starting on day 61, using the Nairobi calendar and original initiation date. Undated records do not qualify by age. Maximum-attempt outcomes qualify independently.
2. Choose the initiation month and one named partner. Review Eligible and export the Excel report. Each qualifying vehicle appears once. Check the contact details and remarks before sharing through the approved client channel.
3. Once the report has been shared, confirm **Mark as shared & archive** for that selection. Export alone changes nothing. The system records the operator and timestamp in callback_handovers.
4. Archived jobs are excluded from active scheduling and subsequent imports. Restore returns a job to the list with its saved status, so a previously closed job remains closed.

**Remove last upload** targets the last recorded import. It cannot undo the failed December attempt. Never use **Delete all records** to reconcile one month.
