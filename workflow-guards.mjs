// Network loopback identity, tester allowlist, and PR/deploy verification guards.

export function normalizeTesterList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))]
  }
  return [...new Set(String(raw || '').split(/[,;\r\n]+/).map((s) => s.trim()).filter(Boolean))]
}

export function isSocketLoopback(req) {
  const addr = String(req?.socket?.remoteAddress || '').trim().toLowerCase()
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

export function isLocalLoopbackRequest(req, isLocalHostFn) {
  if (!isSocketLoopback(req)) return false
  if (req?.headers?.['x-forwarded-for'] || req?.headers?.forwarded) return false
  return Boolean(isLocalHostFn(req?.headers?.host))
}

export function isAuthorizedTesterReaction(ev, config) {
  const ids = normalizeTesterList(config?.testerUserIds).map((s) => s.toLowerCase())
  const names = normalizeTesterList(config?.testerNames).map((s) => s.toLowerCase().normalize('NFC').replace(/^@/, ''))
  if (!ids.length && !names.length) return true

  const uid = String(ev?.userId || '').trim().toLowerCase()
  const member = String(ev?.memberName || '').trim().toLowerCase().normalize('NFC').replace(/^@/, '')
  if (uid && ids.includes(uid)) return true
  if (member && names.some((n) => member === n || member.includes(n))) return true
  return false
}

export function checkEnsurePrGate({
  branch,
  featureCode = '',
  tasks = [],
  normalizeFeatureCodeFn = (s) => String(s || '').trim().toUpperCase(),
  force = false,
  requireTesterApproval = true,
  requireStagingVerification = true
} = {}) {
  if (force) return { ok: true, bypassed: true }
  const fc = normalizeFeatureCodeFn(featureCode)
  const br = String(branch || '').trim()
  const matching = (Array.isArray(tasks) ? tasks : []).filter((t) => {
    if (!t || t.mergedToMain) return false
    const byBranch = Boolean(br && t.branchName && t.branchName === br)
    const byFc = Boolean(fc && normalizeFeatureCodeFn(t.featureCode || '') === fc)
    return byBranch || byFc
  })
  if (!matching.length) return { ok: true, noMatchingTasks: true }

  const rework = matching.filter((t) => t.testerStatus === 'rework')
  if (rework.length) {
    const codes = rework.map((t) => t.code || t.id)
    return {
      ok: false,
      reason: 'tester_rework',
      blockedCodes: codes,
      error: `Từ chối tạo PR: còn task bị tester thả 🔄 yêu cầu làm lại (${codes.join(', ')}).`
    }
  }

  if (requireTesterApproval) {
    const unapproved = matching.filter((t) => !t.testerApproved || t.status !== 'done')
    if (unapproved.length) {
      const codes = unapproved.map((t) => t.code || t.id)
      return {
        ok: false,
        reason: 'missing_tester_approval',
        blockedCodes: codes,
        error: `Từ chối tạo PR: chỉ giao diện hoặc API không đủ — còn task trên nhánh "${br}" chưa Done & chưa được tester thả ✅ (${codes.join(', ')}).`
      }
    }
  } else {
    const notQaPassed = matching.filter((t) => t.qaVerdict !== 'pass' && t.status !== 'done')
    if (notQaPassed.length) {
      const codes = notQaPassed.map((t) => t.code || t.id)
      return {
        ok: false,
        reason: 'missing_qa_pass',
        blockedCodes: codes,
        error: `Từ chối tạo PR: còn task trên nhánh "${br}" chưa QA PASS (${codes.join(', ')}).`
      }
    }
  }

  if (requireStagingVerification) {
    const notStaged = matching.filter((t) => !(t.stagingVerified === true || t.status === 'staging_verified'))
    if (notStaged.length) {
      const codes = notStaged.map((t) => t.code || t.id)
      return {
        ok: false,
        reason: 'missing_staging_verification',
        blockedCodes: codes,
        error: `Từ chối tạo PR: còn task chưa được deploy & xác minh trên Staging (${codes.join(', ')}). Chỉ tạo PR sau khi lên Staging thành công.`
      }
    }
  }

  return { ok: true, approvedCount: matching.length }
}

export function checkTaskPatchStateMachine({ current, patch = {}, hasGitDelta = null, actor = 'human' } = {}) {
  if (!current || !patch || typeof patch !== 'object') return { ok: true }
  const isHuman = actor !== 'agent'
  if (isHuman && (patch.manual === true || patch.force === true)) return { ok: true, bypassed: true }
  if (!isHuman && (
    patch.manual !== undefined ||
    patch.force !== undefined ||
    patch.testerApproved !== undefined ||
    patch.testerStatus === 'approved' ||
    patch.mergedToMain !== undefined
  )) {
    return {
      ok: false,
      reason: 'agent_role_boundary',
      error: 'Agent token không có quyền gửi manual, force, testerApproved hoặc mergedToMain.'
    }
  }

  const nextStatus = patch.discordReacted === true
    ? 'done'
    : (patch.status !== undefined ? String(patch.status) : '')

  if (nextStatus === 'done' && current.status !== 'done') {
    const byTester = (isHuman && patch.testerApproved === true) || current.testerApproved === true
    const byStaging =
      (patch.qaVerdict === 'pass' || current.qaVerdict === 'pass') &&
      (patch.stagingVerified === true || current.stagingVerified === true || current.status === 'staging_verified')
    if (!byTester && !byStaging) {
      return {
        ok: false,
        reason: 'done_requires_staging_or_tester',
        error: isHuman
          ? `Từ chối chuyển ${current.code || current.id} sang Done: task chưa QA PASS + verify Staging (hoặc chưa được tester duyệt ✅). Thêm manual=true nếu chủ repo chỉnh tay.`
          : `Từ chối chuyển ${current.code || current.id} sang Done: task chưa QA PASS + verify Staging (hoặc chưa được tester duyệt ✅).`
      }
    }
  }

  if (nextStatus === 'staging_verified' && current.status !== 'staging_verified') {
    const passedQa = patch.qaVerdict === 'pass' || current.qaVerdict === 'pass'
    if (!passedQa) {
      return {
        ok: false,
        reason: 'staging_verified_requires_qa_pass',
        error: `Từ chối chuyển ${current.code || current.id} sang staging_verified: task chưa có qaVerdict=pass.`
      }
    }
  }

  if (nextStatus === 'testing' && current.status !== 'testing' && patch.qaVerdict !== 'pass') {
    if (hasGitDelta === false) {
      return {
        ok: false,
        reason: 'testing_requires_code_delta',
        error: isHuman
          ? `Từ chối chuyển ${current.code || current.id} sang Testing: chưa phát hiện thay đổi file hoặc commit mới trong Git workspace. Thêm manual=true nếu cập nhật thủ công.`
          : `Từ chối chuyển ${current.code || current.id} sang Testing: chưa phát hiện thay đổi file hoặc commit mới trong Git workspace.`
      }
    }
  }

  return { ok: true }
}
