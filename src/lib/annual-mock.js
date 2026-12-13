export function annualMockRecords(profile, incoming) {
  const records = { ...(profile?.mockRecords || {}) };
  for (const mock of [profile?.setupWizard?.mock, incoming]) {
    if (!mock?.completedAt || !Number.isFinite(Number(mock.completedAt))) continue;
    const y = Number(new Intl.DateTimeFormat('en', {timeZone:'Asia/Manila',year:'numeric'}).format(new Date(Number(mock.completedAt))));
    const year = `${y}-${y+1}`;
    if (mock.schoolYear && mock.schoolYear !== year) continue;
    if (!records[year]) records[year] = {...mock, schoolYear:year};
  }
  return records;
}
