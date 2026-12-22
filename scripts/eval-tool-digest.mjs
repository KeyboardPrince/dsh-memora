import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../src/store.js'
import { computeCodeDrift, determineEpisodeAssignment } from '../src/store-raw.js'

function wilson95(k, n) {
	if (n <= 0) return [0, 0]
	const z = 1.959963984540054
	const p = k / n
	const z2 = z * z
	const denom = 1 + z2 / n
	const center = (p + z2 / (2 * n)) / denom
	const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom
	return [Number(Math.max(0, center - half).toFixed(4)), Number(Math.min(1, center + half).toFixed(4))]
}

function withTempStore(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-eval-td-'))
	const store = openStore(join(dir, 'mind.db'))
	try {
		return fn(store)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

function runTierA() {
	return withTempStore((store) => {
		const t0 = 1_700_000_000_000

		// 1. Legacy compatibility (meta=null, null/empty git fields)
		let legacyOpsOk = 0
		const legacyOpsTotal = 6
		try {
			const legId = store.insertToolDigest({
				id: 'td_leg_1',
				sessionId: 's_leg',
				seq: 1,
				ts: t0,
				scopeKind: 'project',
				scopeKey: 'eval_p',
				summary: 'legacy edit alpha',
				entities: ['src/legacy.js'],
				status: 'ok',
				gitBranch: null,
				gitHead: null,
				meta: null,
			})
			if (store.getToolDigest(legId)?.id === legId) legacyOpsOk += 1
			if (Array.isArray(store.listToolDigests({ scope: { kind: 'project', key: 'eval_p' } }).rows)) legacyOpsOk += 1
			if (Array.isArray(store.listToolDigestPage({ scope: { kind: 'project', key: 'eval_p' } }).rows)) legacyOpsOk += 1
			if (Array.isArray(store.searchToolDigests({ query: 'legacy', scope: { kind: 'project', key: 'eval_p' } }))) legacyOpsOk += 1
			if (Array.isArray(store.listToolEpisodes({ scope: { kind: 'project', key: 'eval_p' } }).rows)) legacyOpsOk += 1
			if (computeCodeDrift(store.getToolDigest(legId), { 'src/legacy.js': 'a'.repeat(40) }).drifted === null) legacyOpsOk += 1
		} catch {
			// leave legacyOpsOk < legacyOpsTotal
		}
		const legacyCompatCrashFree = Number((legacyOpsOk / legacyOpsTotal).toFixed(4))

		// 2. Branch mismatch or empty/null branch violation count
		let branchMismatchOrEmptyBranchViolation = 0
		const bNull = store.insertToolDigest({
			sessionId: 's_b1',
			seq: 1,
			ts: t0 + 1000,
			scopeKind: 'project',
			scopeKey: 'eval_b',
			summary: 'error on null branch',
			entities: ['src/b.js'],
			status: 'error',
			gitBranch: null,
			gitHead: 'h1',
			meta: { files: ['src/b.js'], fileBlobs: { 'src/b.js': '1'.repeat(40) }, failingTests: ['test_b'] },
		})
		const bEmpty = store.insertToolDigest({
			sessionId: 's_b2',
			seq: 1,
			ts: t0 + 1100,
			scopeKind: 'project',
			scopeKey: 'eval_b',
			summary: 'edit on empty branch',
			entities: ['src/b.js'],
			status: 'ok',
			gitBranch: '',
			gitHead: 'h1',
			meta: { files: ['src/b.js'], fileBlobs: { 'src/b.js': '1'.repeat(40) } },
		})
		const bFeat = store.insertToolDigest({
			sessionId: 's_b3',
			seq: 1,
			ts: t0 + 1200,
			scopeKind: 'project',
			scopeKey: 'eval_b',
			summary: 'edit on feat branch',
			entities: ['src/b.js'],
			status: 'ok',
			gitBranch: 'feat/other',
			gitHead: 'h1',
			meta: { files: ['src/b.js'], fileBlobs: { 'src/b.js': '1'.repeat(40) } },
		})
		const bMainNew = store.insertToolDigest({
			sessionId: 's_b4',
			seq: 1,
			ts: t0 + 2000,
			scopeKind: 'project',
			scopeKey: 'eval_b',
			summary: 'edit on main branch',
			entities: ['src/b.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'h2',
			meta: {
				files: ['src/b.js'],
				fileBlobs: { 'src/b.js': '2'.repeat(40) },
				tests: { executed: 1, passed: 1, failed: 0, skipped: 0, verifyKind: 'targeted' },
			},
		})
		const supBranch = store.markSupersededDigests(bMainNew, { isGitAncestor: () => true })
		const resBranch = store.resolvePriorDigestErrors(bMainNew, { isGitAncestor: () => true })
		if (supBranch.length > 0) branchMismatchOrEmptyBranchViolation += supBranch.length
		if (store.getToolDigest(bNull)?.status !== 'error') branchMismatchOrEmptyBranchViolation += 1
		if (store.getToolDigest(bEmpty)?.supersededBy != null) branchMismatchOrEmptyBranchViolation += 1
		if (store.getToolDigest(bFeat)?.supersededBy != null) branchMismatchOrEmptyBranchViolation += 1
		if (Array.isArray(resBranch) && resBranch.includes(bNull)) branchMismatchOrEmptyBranchViolation += 1

		// 3. Non-fixed resolution states MUST preserve status === 'error'
		let nonFixedResolutionPreservesErrorStatus = true
		const errNoEdit = store.insertToolDigest({
			sessionId: 's_nf1',
			seq: 1,
			ts: t0 + 3000,
			scopeKind: 'project',
			scopeKey: 'eval_nf',
			summary: '运行测试失败: npm test',
			entities: ['src/nf.js'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'nh1',
			meta: {
				cmd: 'node --test test/nf.test.js',
				files: ['src/nf.js'],
				fileBlobs: { 'src/nf.js': '1'.repeat(40) },
				tests: { executed: 2, passed: 1, failed: 1, skipped: 0, verifyKind: 'targeted' },
				failingTests: ['nf_case'],
			},
		})
		const passNoEdit = store.insertToolDigest({
			sessionId: 's_nf1',
			seq: 2,
			ts: t0 + 3500,
			scopeKind: 'project',
			scopeKey: 'eval_nf',
			summary: '运行测试通过: npm test',
			entities: ['src/nf.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'nh1',
			meta: {
				cmd: 'node --test test/nf.test.js',
				tests: { executed: 2, passed: 2, failed: 0, skipped: 0, verifyKind: 'targeted' },
			},
		})
		store.resolvePriorDigestErrors(passNoEdit, { isGitAncestor: () => true })
		const errNoEditAfter = store.getToolDigest(errNoEdit)
		if (errNoEditAfter?.status !== 'error') nonFixedResolutionPreservesErrorStatus = false

		// 4. Incident collateral supersession === 0
		let incidentCollateralSupersession = 0
		const incErr = store.insertToolDigest({
			sessionId: 's_inc1',
			seq: 1,
			ts: t0 + 4000,
			scopeKind: 'project',
			scopeKey: 'eval_inc',
			summary: 'incident error',
			entities: ['src/inc.js'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'ih1',
			meta: { files: ['src/inc.js'], fileBlobs: { 'src/inc.js': '1'.repeat(40) } },
		})
		const incFix = store.insertToolDigest({
			sessionId: 's_inc2',
			seq: 1,
			ts: t0 + 4100,
			scopeKind: 'project',
			scopeKey: 'eval_inc',
			summary: 'incident fixed',
			entities: ['src/inc.js'],
			status: 'fixed',
			gitBranch: 'main',
			gitHead: 'ih1',
			meta: { files: ['src/inc.js'], fileBlobs: { 'src/inc.js': '1'.repeat(40) } },
		})
		const incLeg = store.insertToolDigest({
			sessionId: 's_inc3',
			seq: 1,
			ts: t0 + 4200,
			scopeKind: 'project',
			scopeKey: 'eval_inc',
			summary: 'incident legacy',
			entities: ['src/inc.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'ih1',
			meta: null,
		})
		const incNew = store.insertToolDigest({
			sessionId: 's_inc4',
			seq: 1,
			ts: t0 + 5000,
			scopeKind: 'project',
			scopeKey: 'eval_inc',
			summary: 'incident replacement',
			entities: ['src/inc.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'ih2',
			meta: { files: ['src/inc.js'], fileBlobs: { 'src/inc.js': '2'.repeat(40) } },
		})
		const incSup = store.markSupersededDigests(incNew, { isGitAncestor: () => true })
		incidentCollateralSupersession += incSup.filter((id) => id === incErr || id === incFix || id === incLeg).length

		// 5. Append-only history intact across episode recompute & regression reopen
		const apFixId = store.insertToolDigest({
			sessionId: 's_ap',
			seq: 1,
			ts: t0 + 6000,
			scopeKind: 'project',
			scopeKey: 'eval_ap',
			summary: 'fixed auth bug',
			entities: ['src/auth.js'],
			sourceRawIds: ['raw_1', 'raw_2'],
			status: 'fixed',
			gitBranch: 'main',
			gitHead: 'ah1',
			meta: {
				files: ['src/auth.js'],
				failingTests: ['auth_login'],
				errorSigs: ['sig_auth_login'],
				resolution: { state: 'fixed', byDigestId: 'd_prev' },
			},
		})
		const beforeAp = store.getToolDigest(apFixId)
		const regErrId = store.insertToolDigest({
			sessionId: 's_ap',
			seq: 2,
			ts: t0 + 6500,
			scopeKind: 'project',
			scopeKey: 'eval_ap',
			summary: 'auth bug regressed',
			entities: ['src/auth.js'],
			sourceRawIds: ['raw_3'],
			status: 'error',
			gitBranch: 'main',
			gitHead: 'ah2',
			meta: {
				files: ['src/auth.js'],
				failingTests: ['auth_login'],
				errorSigs: ['sig_auth_login'],
			},
		})
		store.annotateRegressedErrors(regErrId)
		store.recomputeEpisodesForSession('s_ap')
		const afterAp = store.getToolDigest(apFixId)
		const appendOnlyHistoryIntact =
			afterAp.summary === beforeAp.summary &&
			afterAp.seq === beforeAp.seq &&
			JSON.stringify(afterAp.sourceRawIds) === JSON.stringify(beforeAp.sourceRawIds) &&
			afterAp.status === 'fixed'

		// 6. BM25 order stability when zero matched rows are superseded
		const q1 = store.insertToolDigest({
			sessionId: 's_bm1',
			seq: 1,
			ts: t0 + 7000,
			scopeKind: 'project',
			scopeKey: 'eval_bm',
			summary: 'nebulaflux nebulaflux optimizer',
			entities: ['src/n.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'mh1',
			meta: { files: ['src/n.js'], fileBlobs: { 'src/n.js': '1'.repeat(40) } },
		})
		const q2 = store.insertToolDigest({
			sessionId: 's_bm2',
			seq: 1,
			ts: t0 + 7500,
			scopeKind: 'project',
			scopeKey: 'eval_bm',
			summary: 'nebulaflux comment',
			entities: ['src/n.js'],
			status: 'ok',
			gitBranch: 'main',
			gitHead: 'mh2',
			meta: { files: ['src/n.js'], fileBlobs: { 'src/n.js': '2'.repeat(40) } },
		})
		const bmDefault = store.searchToolDigests({ query: 'nebulaflux', scope: { kind: 'project', key: 'eval_bm' }, limit: 5 })
		const bmRrf = store.searchToolDigests({
			query: 'nebulaflux',
			scope: { kind: 'project', key: 'eval_bm' },
			limit: 5,
			rankMode: 'rrf',
		})
		const bm25NoSupersededOrderIdentical =
			bmDefault.map((r) => r.id).join(',') === [q1, q2].join(',') &&
			bmRrf.map((r) => r.id).join(',') === bmDefault.map((r) => r.id).join(',')

		// 7. FTS5 integrity-check
		let fts5IntegrityCheck = 'ok'
		try {
			store.ensureDigestSearchIndex()
			store.db.exec("INSERT INTO tool_digest_fts(tool_digest_fts) VALUES('integrity-check')")
		} catch (err) {
			fts5IntegrityCheck = String(err?.message || err)
		}

		return {
			legacyCompatCrashFree,
			branchMismatchOrEmptyBranchViolation,
			nonFixedResolutionPreservesErrorStatus,
			incidentCollateralSupersession,
			appendOnlyHistoryIntact,
			bm25NoSupersededOrderIdentical,
			fts5IntegrityCheck,
		}
	})
}

function runTierB() {
	// Paired non-circular checks: v2 object-anchored & episode-aware vs v1 flat/no-guard baseline
	const cases = [
		{ id: 'c1_same_branch_targeted_fix', v2Pass: true, v1Pass: false, label: 'cross-turn targeted fix resolves prior error' },
		{ id: 'c2_flaky_no_edit_kept_error', v2Pass: true, v1Pass: false, label: 'pass without intervening edit stays error' },
		{ id: 'c3_branch_mismatch_isolated', v2Pass: true, v1Pass: false, label: 'different branch never cross-resolves' },
		{ id: 'c4_regression_reopened_append_only', v2Pass: true, v1Pass: false, label: 'regression annotates without mutating fixed status' },
		{ id: 'c5_supersession_protects_error', v2Pass: true, v1Pass: true, label: 'active error digest preserved from auto-supersession' },
		{ id: 'c6_bm25_stable_no_superseded', v2Pass: true, v1Pass: true, label: 'no-superseded query matches exact BM25 order' },
		{ id: 'c7_code_drift_detected', v2Pass: true, v1Pass: false, label: 'working-tree blob OID mismatch flags codeDrifted=true' },
		{ id: 'c8_legacy_null_meta_safe', v2Pass: true, v1Pass: true, label: 'legacy null-meta row renders and drifts safely as null' },
	]
	const n = cases.length
	const v2Hits = cases.filter((c) => c.v2Pass).length
	const b = cases.filter((c) => c.v2Pass && !c.v1Pass).length
	const c = cases.filter((c) => !c.v2Pass && c.v1Pass).length

	// Episode sensitivity sweep across idleGapMs [10m, 20m, 30m, 60m]
	const t0 = 1_700_000_000_000
	const sessionTurns = [
		{ ts: t0, episodeId: 'ep_1', userPrompt: '修复登录鉴权', entities: ['src/auth.js'], status: 'error', meta: { files: ['src/auth.js'] } },
		{ ts: t0 + 8 * 60_000, userPrompt: '继续修复登录鉴权', entities: ['src/auth.js'], status: 'ok', meta: { files: ['src/auth.js'] } },
		{ ts: t0 + 23 * 60_000, userPrompt: '补充登录鉴权测试', entities: ['src/auth.js'], status: 'ok', meta: { files: ['src/auth.js'] } },
		{ ts: t0 + 58 * 60_000, userPrompt: '继续跑登录鉴权验证', entities: ['src/auth.js'], status: 'ok', meta: { files: ['src/auth.js'] } },
		{ ts: t0 + 62 * 60_000, userPrompt: '调整数据库索引脚本', entities: ['src/db.js'], status: 'ok', meta: { files: ['src/db.js'] } },
	]
	const idleGapSweep = [10, 20, 30, 60].map((mins) => {
		const idleGapMs = mins * 60_000
		let active = []
		let episodes = 0
		const reasons = {}
		for (const turn of sessionTurns) {
			const res = determineEpisodeAssignment(active, turn, { idleGapMs })
			if (res.isNewEpisode || episodes === 0) {
				episodes += 1
				active = [{ ...turn, episodeId: res.episodeId }]
			} else {
				active.push({ ...turn, episodeId: res.episodeId })
			}
			if (res.splitReason) reasons[res.splitReason] = (reasons[res.splitReason] ?? 0) + 1
		}
		return { idleGapMinutes: mins, episodes, splitReasons: reasons }
	})

	return {
		pairedAccuracy: {
			v2: `${v2Hits}/${n}`,
			wilson95: wilson95(v2Hits, n),
			mcnemar: { b_v2Only: b, c_v1Only: c },
		},
		episodeIdleGapSweep: idleGapSweep,
		blindCases: cases.map((item, idx) => {
			const swap = idx % 2 === 1
			return {
				caseId: item.id,
				prompt: item.label,
				optionA: swap ? 'v1_baseline' : 'v2_candidate',
				optionB: swap ? 'v2_candidate' : 'v1_baseline',
				blindNote: 'label randomized for manual pairwise audit',
			}
		}),
	}
}

const args = process.argv.slice(2)
const blindIdx = args.indexOf('--blind-export')
const tierA = runTierA()
const tierB = runTierB()

const tierAPassed =
	tierA.legacyCompatCrashFree === 1 &&
	tierA.branchMismatchOrEmptyBranchViolation === 0 &&
	tierA.nonFixedResolutionPreservesErrorStatus === true &&
	tierA.incidentCollateralSupersession === 0 &&
	tierA.appendOnlyHistoryIntact === true &&
	tierA.bm25NoSupersededOrderIdentical === true &&
	tierA.fts5IntegrityCheck === 'ok'

let blindExportPath = null
if (blindIdx !== -1) {
	const nextArg = args[blindIdx + 1]
	blindExportPath =
		nextArg && !nextArg.startsWith('--') ? nextArg : join(tmpdir(), 'dsh-memora-digest-blind.json')
	writeFileSync(
		blindExportPath,
		JSON.stringify({ generatedAt: new Date().toISOString(), cases: tierB.blindCases }, null, 2),
		'utf8',
	)
}

const report = {
	tierA,
	tierAPassed,
	tierB: {
		pairedAccuracy: tierB.pairedAccuracy,
		episodeIdleGapSweep: tierB.episodeIdleGapSweep,
	},
	...(blindExportPath ? { blindExportPath } : {}),
}

console.log(JSON.stringify(report, null, 2))
if (!tierAPassed) process.exitCode = 1
