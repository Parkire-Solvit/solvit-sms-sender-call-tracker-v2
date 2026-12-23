/** Split only complete lists of recognised plates. Never break a chassis number or a free-form identifier. */
export function registrationList(raw: string): string[] {
  const original = String(raw ?? "").trim();
  const compact = original.toUpperCase().replace(/\band\b|[\s,;/&+]+/gi, "");
  const plates = compact.match(/K[A-Z]{2,3}\d{3}[A-Z]|Z[A-Z]\d{4}/g);
  if (!plates || plates.length < 2 || plates.join("") !== compact) return [original];
  return [...new Set(plates)];
}

export function registrationDetails(raw: string) {
  const plates = registrationList(raw);
  if (plates.length === 1) return plates[0];
  return plates.join(" / ");
}

/** A report row is a vehicle. Activity belongs to the callback, including on a multi-plate row. */
export function vehicleReportRows<T extends {id:string|number; vehicle_reg_raw:string}>(jobs:T[]) {
  return jobs.flatMap(job => {
    const plates = registrationList(job.vehicle_reg_raw);
    return plates.map((registration,index)=>({job, registration, first:index===0, groupSize:plates.length}));
  });
}

/** Keep unusual identifiers for matching, but ask staff to check them before relying on them. */
export function registrationNeedsReview(value:string) {
  return !!value.trim() && !/[0-9]/.test(value);
}
