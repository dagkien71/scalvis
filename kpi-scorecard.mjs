// Zero-token Employee Quality & Reliability KPI Scorecard computed from persisted task lifecycle data.

const TRACKED_CATEGORIES = ['New Design', 'Bug UI', 'Bug Logic', 'Bug API']

export function computeKpiScorecard(tasks = [], { todayIso = new Date().toISOString().slice(0, 10) } = {}) {
  const list = Array.isArray(tasks) ? tasks : []
  const doneTasks = list.filter((t) => t.status === 'done')
  const doneToday = doneTasks.filter((t) => String(t.discordReactedAt || t.updatedAt || '').startsWith(todayIso))

  const testerChecked = list.filter((t) =>
    Boolean(t.testerApproved) || Number(t.reworkCount || 0) > 0 || t.testerStatus === 'rework'
  )
  const cleanTesterApproved = testerChecked.filter((t) =>
    Boolean(t.testerApproved) && Number(t.reworkCount || 0) === 0
  )
  const firstPassApproved = testerChecked.filter((t) =>
    Boolean(t.testerApproved) && Number(t.reworkCount || 0) === 0 && Number(t.qaFailTotal ?? t.qaFailCount ?? 0) === 0
  )

  const reworkTotal = list.reduce((sum, t) => sum + Math.max(0, Number(t.reworkCount || 0)), 0)
  const qaFailTotal = list.reduce((sum, t) => sum + Math.max(0, Number(t.qaFailTotal ?? t.qaFailCount ?? 0)), 0)
  const manualInterventionsTotal = list.reduce((sum, t) => sum + Math.max(0, Number(t.manualInterventions || 0)), 0)

  const testerCheckedCount = testerChecked.length
  const firstPassRate = testerCheckedCount > 0 ? Math.round((firstPassApproved.length / testerCheckedCount) * 100) : null
  const cleanTesterRate = testerCheckedCount > 0 ? Math.round((cleanTesterApproved.length / testerCheckedCount) * 100) : null
  const avgQaFailsPerDone = doneTasks.length > 0 ? Number((qaFailTotal / doneTasks.length).toFixed(2)) : 0

  const byCategory = {}
  for (const cat of TRACKED_CATEGORIES) {
    byCategory[cat] = { total: 0, done: 0, testerChecked: 0, firstPass: 0, rework: 0, firstPassRate: null }
  }
  for (const t of list) {
    const cat = TRACKED_CATEGORIES.includes(t.category) ? t.category : (t.category || 'Other')
    if (!byCategory[cat]) byCategory[cat] = { total: 0, done: 0, testerChecked: 0, firstPass: 0, rework: 0, firstPassRate: null }
    const b = byCategory[cat]
    b.total++
    if (t.status === 'done') b.done++
    const rw = Math.max(0, Number(t.reworkCount || 0))
    const qf = Math.max(0, Number(t.qaFailTotal ?? t.qaFailCount ?? 0))
    if (t.testerApproved || rw > 0 || t.testerStatus === 'rework') {
      b.testerChecked++
      if (t.testerApproved && rw === 0 && qf === 0) b.firstPass++
    }
    b.rework += rw
  }
  for (const b of Object.values(byCategory)) {
    b.firstPassRate = b.testerChecked > 0 ? Math.round((b.firstPass / b.testerChecked) * 100) : null
  }

  return {
    date: todayIso,
    totalTasks: list.length,
    doneTotal: doneTasks.length,
    doneToday: doneToday.length,
    testerCheckedTotal: testerCheckedCount,
    firstPassApproved: firstPassApproved.length,
    cleanTesterApproved: cleanTesterApproved.length,
    firstPassRate,
    cleanTesterRate,
    reworkTotal,
    qaFailTotal,
    manualInterventionsTotal,
    avgQaFailsPerDone,
    byCategory
  }
}

export function formatKpiMarkdown(kpi) {
  if (!kpi) return ''
  const fpText = kpi.firstPassRate !== null
    ? `${kpi.firstPassRate}% (${kpi.firstPassApproved}/${kpi.testerCheckedTotal} task ✅ sạch không QA fail / 🔄)`
    : 'Chưa có dữ liệu tester ✅/🔄'
  const cleanText = kpi.cleanTesterRate !== null
    ? `${kpi.cleanTesterRate}% (${kpi.cleanTesterApproved}/${kpi.testerCheckedTotal} không bị 🔄)`
    : 'Chưa có dữ liệu'
  return [
    `#### Chỉ số chất lượng vận hành (KPI)`,
    `- **Tỷ lệ duyệt ngay lần đầu (First-Pass):** ${fpText}`,
    `- **Tester ✅ không 🔄:** ${cleanText} · Tổng lượt 🔄: ${kpi.reworkTotal}`,
    `- **Tổng lượt QA Fail / Chủ can thiệp tay:** ${kpi.qaFailTotal} QA fail · ${kpi.manualInterventionsTotal} can thiệp tay`
  ].join('\n')
}
