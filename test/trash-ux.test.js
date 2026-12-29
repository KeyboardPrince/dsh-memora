import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createPanelHandler } from '../src/panel.js'
import { openStore } from '../src/store.js'
import { PERSON_SCOPE_KEY, SCOPE_PERSON } from '../src/scope.js'

function createEnv() {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-trash-ux-'))
	mkdirSync(join(dir, 'mind'), { recursive: true })
	const store = openStore(join(dir, 'mind', 'mind.db'))
	const handler = createPanelHandler({ getStore: () => store, home: dir })
	const get = async (query) => {
		const res = await handler(new Request('http://local/api/dsh-mind/memory?' + query))
		assert.equal(res.status, 200)
		return res.json()
	}
	const post = async (body) => {
		const res = await handler(new Request('http://local/api/dsh-mind/memory', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}))
		assert.equal(res.status, 200)
		return res.json()
	}
	const cleanup = () => {
		try { store.close() } catch {}
		rmSync(dir, { recursive: true, force: true })
	}
	return { dir, store, get, post, cleanup }
}

test('citationsForRawIds factOnly separates active facts from tool digests', () => {
	const env = createEnv()
	try {
		const { store } = env
		const rFact = store.insertRaw({ text: 'fact cited quote alpha', role: 'user', ts: 1000 })
		const rDigest = store.insertRaw({ text: 'digest only quote beta', role: 'user', ts: 2000 })
		const f = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			subject: 'Deploy',
			predicate: 'target',
			object: 'prod',
			sourceRawIds: [rFact, rFact],
		})
		store.insertToolDigest({
			summary: 'digest referencing beta',
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			sourceRawIds: [rDigest],
			ts: 2100,
		})

		const allCites = store.citationsForRawIds([rFact, rDigest], { activeOnly: true })
		assert.equal(allCites.get(rFact)?.count, 2, 'raw row count preserves existing json_each behavior')
		assert.equal(allCites.get(rDigest)?.count, 1)

		const factOnly = store.citationsForRawIds([rFact, rDigest], { activeOnly: true, factOnly: true })
		assert.equal(factOnly.get(rFact)?.count, 2)
		assert.equal(factOnly.get(rDigest), undefined)
		const facts = factOnly.get(rFact)?.citingFacts ?? []
		assert.equal(facts.length, 1, 'citingFacts is deduped by factId')
		assert.equal(facts[0].id, f.id)
		assert.equal(facts[0].subject, 'Deploy')
		assert.equal(facts[0].predicate, 'target')
	} finally {
		env.cleanup()
	}
})

test('purgeDeletedRawsDetailed dryRun matches real run with detachDigestRefs and never detaches unselected trash rows', () => {
	const env = createEnv()
	try {
		const { store } = env
		const rPlain = store.insertRaw({ text: 'plain deleted quote', role: 'user', ts: 1000 })
		const rDigestA = store.insertRaw({ text: 'digest only deleted A', role: 'user', ts: 2000 })
		const rDigestB = store.insertRaw({ text: 'digest only deleted B unselected', role: 'user', ts: 3000 })
		const rFact = store.insertRaw({ text: 'fact cited deleted quote', role: 'user', ts: 4000 })

		const dA = store.insertToolDigest({
			summary: 'digest A',
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			sourceRawIds: [rDigestA],
			ts: 2100,
		})
		const dB = store.insertToolDigest({
			summary: 'digest B',
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			sourceRawIds: [rDigestB],
			ts: 3100,
		})
		const fact = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			subject: 'Runtime',
			predicate: 'version',
			object: 'Node 22',
			sourceRawIds: [rFact],
		})

		store.softDeleteRaw(rPlain)
		store.softDeleteRaw(rDigestA)
		store.softDeleteRaw(rDigestB)
		store.softDeleteRaw(rFact)

		// Dry-run on a batch containing rPlain, rDigestA, rFact (leaving rDigestB untouched)
		const preview = store.purgeDeletedRawsDetailed({
			ids: [rPlain, rDigestA, rFact],
			detachDigestRefs: true,
			dryRun: true,
		})
		assert.equal(preview.dryRun, true)
		assert.equal(preview.total, 3)
		assert.equal(preview.purgeable, 2)
		assert.equal(preview.citedCount, 1)
		assert.equal(preview.removed, 0)
		// Dry-run must not mutate DB
		assert.deepEqual(store.getToolDigest(dA).sourceRawIds, [rDigestA])
		assert.deepEqual(store.getToolDigest(dB).sourceRawIds, [rDigestB])

		// Real execution on the same batch matches dry-run exactly
		const actual = store.purgeDeletedRawsDetailed({
			ids: [rPlain, rDigestA, rFact],
			detachDigestRefs: true,
		})
		assert.equal(actual.removed, 2)
		assert.equal(actual.skippedCited, 1)
		assert.equal(actual.detachedDigests, 1)
		assert.deepEqual(store.getToolDigest(dA).sourceRawIds, [], 'doomed rDigestA detached from digest A')
		assert.deepEqual(store.getToolDigest(dB).sourceRawIds, [rDigestB], 'unselected rDigestB must remain attached to digest B')
		assert.ok(store.getRaw(rFact, { includeDeleted: true }), 'fact-cited quote kept when includeCited=false')

		// Force purge leaves mem_fact.source_raw_ids intact
		const forced = store.purgeDeletedRawsDetailed({
			ids: [rFact],
			includeCited: true,
			detachDigestRefs: true,
		})
		assert.equal(forced.removed, 1)
		assert.equal(store.getRaw(rFact, { includeDeleted: true }), null)
		assert.deepEqual(store.getFact(fact.id)?.sourceRawIds, [rFact], 'mem_fact.source_raw_ids stays intact for tombstone rendering')
	} finally {
		env.cleanup()
	}
})

test('restoreRawsBatch restores subset and all deleted rows in a single transaction', () => {
	const env = createEnv()
	try {
		const { store } = env
		const r1 = store.insertRaw({ text: 'unique batch alpha restore token', role: 'user', ts: 1000 })
		const r2 = store.insertRaw({ text: 'unique batch beta restore token', role: 'user', ts: 2000 })
		const r3 = store.insertRaw({ text: 'unique batch gamma restore token', role: 'user', ts: 3000 })
		store.softDeleteRaw(r1)
		store.softDeleteRaw(r2)
		store.softDeleteRaw(r3)

		const subset = store.restoreRawsBatch({ ids: [r1, r2] })
		assert.equal(subset.restored, 2)
		assert.equal(store.getRaw(r1)?.deletedAt, null)
		assert.equal(store.getRaw(r2)?.deletedAt, null)
		assert.ok(store.getRaw(r3, { includeDeleted: true })?.deletedAt)

		const hits = store.listRawPage({ query: 'unique batch alpha restore token', limit: 10 }).rows
		assert.ok(hits.some((row) => row.id === r1))

		const allRes = store.restoreRawsBatch({ all: true })
		assert.equal(allRes.restored, 1)
		assert.equal(store.getRaw(r3)?.deletedAt, null)
	} finally {
		env.cleanup()
	}
})

test('panel trash endpoints expose dryRun, settingsBroken, factRefCount, citedFacts, tombstone, and timeline focusId', async () => {
	const env = createEnv()
	try {
		const { dir, store, get, post } = env
		const rCited = store.insertRaw({ text: 'panel cited quote one', role: 'user', ts: 1000 })
		const rOther = store.insertRaw({ text: 'panel plain quote two', role: 'user', ts: 2000 })
		const fOld = store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			subject: 'OldFact',
			predicate: 'status',
			object: 'kept',
			sourceRawIds: [rCited],
			validFrom: 1000,
		})
		// Add a second active conclusion citing the same deleted raw to verify citingFactCount > 1 on single dryRun
		store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			subject: 'OldFactExtra',
			predicate: 'note',
			object: 'also cites rCited',
			sourceRawIds: [rCited],
			validFrom: 1500,
		})
		// Add newer fact so fOld is NOT on page 1 when limit=1
		store.upsertFact({
			scopeKind: SCOPE_PERSON,
			scopeKey: PERSON_SCOPE_KEY,
			subject: 'NewFact',
			predicate: 'status',
			object: 'latest',
			validFrom: 9000,
		})
		store.softDeleteRaw(rCited)
		store.softDeleteRaw(rOther)

		// Corrupt panel-settings.json to verify settingsBroken reporting
		writeFileSync(join(dir, 'mind', 'panel-settings.json'), '{broken json', 'utf8')

		const list = await get('raws=1&status=deleted&paged=1&compact=1&limit=10')
		const citedRow = list.raws.find((r) => r.id === rCited)
		const otherRow = list.raws.find((r) => r.id === rOther)
		assert.equal(citedRow?.factRefCount, 2)
		assert.equal(otherRow?.factRefCount, 0)

		const detail = await get('view=raw-detail&id=' + encodeURIComponent(rCited))
		assert.equal(detail.row?.factRefCount, 2)
		assert.equal(detail.row?.citedFacts?.length, 2)
		assert.ok(detail.row?.citedFacts?.some((f) => f.id === fOld.id))

		const singleDryRun = await post({ op: 'purge-trash', dryRun: true, ids: [rCited] })
		assert.equal(singleDryRun.ok, true)
		assert.equal(singleDryRun.total, 1)
		assert.equal(singleDryRun.citedCount, 1)
		assert.equal(singleDryRun.citingFactCount, 2, 'single dryRun exposes actual number of active citing conclusions')

		const dryRun = await post({ op: 'purge-trash', dryRun: true })
		assert.equal(dryRun.ok, true)
		assert.equal(dryRun.dryRun, true)
		assert.equal(dryRun.total, 2)
		assert.equal(dryRun.purgeable, 1)
		assert.equal(dryRun.citedCount, 1)
		assert.equal(dryRun.settingsBroken, true)
		assert.equal(dryRun.trashDays, null)

		// Force purge cited quote and verify timeline tombstone + focusId retrieval
		const purged = await post({ op: 'purge-trash', ids: [rCited], includeCited: true })
		assert.equal(purged.purged, 1)

		const tl = await get('view=timeline&limit=1&includeDetail=1&focusId=' + encodeURIComponent(fOld.id))
		assert.equal(tl.ok, true)
		assert.equal(tl.detail?.rowId, fOld.id, 'timeline focusId returns the target fact detail even outside page 1')
		assert.ok(tl.rows.some((r) => r.id === fOld.id), 'focused fact is included in returned rows')
		assert.equal(tl.detail?.sourceRaws?.[0]?.id, rCited)
		assert.equal(tl.detail?.sourceRaws?.[0]?.tombstone, true)
		assert.equal(tl.detail?.sourceRaws?.[0]?.status, 'missing')

		// Restore remaining deleted quote via batch op
		const restored = await post({ op: 'restore-raw', all: true })
		assert.equal(restored.ok, true)
		assert.equal(restored.restored, 1)
	} finally {
		env.cleanup()
	}
})
