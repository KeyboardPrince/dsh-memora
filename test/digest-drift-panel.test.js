import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createPanelHandler } from '../src/panel.js'
import { scopeKeyForPath } from '../src/scope.js'
import { openStore } from '../src/store.js'
import { captureGitFileBlobs } from '../src/tool-digest.js'

test('panel digests endpoints annotate only current-repo drift and never truncate beyond 12 files', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-memora-panel-drift-'))
	const repoA = join(dir, 'repo-a')
	const repoB = join(dir, 'repo-b')
	mkdirSync(join(repoA, '.git'), { recursive: true })
	mkdirSync(join(repoB, '.git'), { recursive: true })
	mkdirSync(join(repoA, 'src'), { recursive: true })
	mkdirSync(join(repoB, 'src'), { recursive: true })
	const store = openStore(join(dir, 'mind', 'mind.db'))
	const handler = createPanelHandler({ getStore: () => store, home: dir })
	const get = async (query) => {
		const res = await handler(new Request('http://local/api/dsh-mind/memory?' + query))
		assert.equal(res.status, 200)
		return res.json()
	}

	try {
		const keyA = scopeKeyForPath(repoA)
		const keyB = scopeKeyForPath(repoB)
		writeFileSync(join(repoA, 'src', 'shared.js'), 'repo A version\n')
		writeFileSync(join(repoB, 'src', 'shared.js'), 'repo B different version\n')
		const sharedBlobs = captureGitFileBlobs(repoA, ['src/shared.js'])
		const unchangedId = store.insertToolDigest({
			summary: '未改动的本仓摘要',
			scopeKind: 'project',
			scopeKey: keyA,
			meta: { fileBlobs: sharedBlobs },
			ts: 9000,
		})
		store.insertToolDigest({
			summary: '外仓同名文件摘要',
			scopeKind: 'project',
			scopeKey: keyB,
			meta: { fileBlobs: sharedBlobs },
			ts: 8000,
		})

		// Four digests x 6 distinct files = 24 paths (> default maxFiles of 12).
		const manyIds = []
		const allPaths = []
		for (let g = 0; g < 4; g += 1) {
			const paths = []
			for (let k = 0; k < 6; k += 1) {
				const rel = `src/bulk-${g}-${k}.js`
				writeFileSync(join(repoA, rel), `bulk content ${g}-${k}\n`)
				paths.push(rel)
				allPaths.push(rel)
			}
			const blobs = captureGitFileBlobs(repoA, paths)
			manyIds.push(store.insertToolDigest({
				summary: `批量文件摘要 ${g}`,
				scopeKind: 'project',
				scopeKey: keyA,
				meta: { fileBlobs: blobs },
				ts: 7000 - g,
			}))
		}
		assert.equal(allPaths.length, 24)

		const checkPage = (body) => {
			const byId = new Map(body.rows.map((r) => [r.id, r]))
			assert.equal(byId.get(unchangedId).codeDrifted, false)
			for (const id of manyIds) {
				const row = byId.get(id)
				assert.equal(row.codeDrifted, false, `row ${id} must not be falsely drifted by the 12-file cap`)
			}
			const foreign = body.rows.find((r) => r.scopeKey === keyB)
			assert.equal(foreign.codeDrifted, null)
			assert.equal(Object.prototype.hasOwnProperty.call(foreign, 'changedFiles'), false)
		}

		const cwdQ = 'cwd=' + encodeURIComponent(repoA)
		const paged = await get(`view=digests&paged=1&status=all&scope=all&limit=20&includeDetail=1&${cwdQ}`)
		assert.ok(paged.detail && paged.detail.row, 'paged response includes inline detail row')
		checkPage(paged)
		assert.equal(paged.detail.row.codeDrifted, false)

		const nonPaged = await get(`view=digests&status=all&scope=all&limit=20&${cwdQ}`)
		checkPage(nonPaged)

		const detailForeign = await get(`view=digest-detail&id=${manyIds[3]}&${cwdQ}`)
		assert.equal(detailForeign.row.codeDrifted, false)

		// Mutate one file in the LAST digest (paths 19..24, beyond the old 12-file cutoff).
		writeFileSync(join(repoA, 'src', 'bulk-3-4.js'), 'bulk content CHANGED at the end\n')
		const afterChange = await get(`view=digests&paged=1&status=all&scope=all&limit=20&includeDetail=1&detailId=${manyIds[3]}&${cwdQ}`)
		const changedRow = afterChange.rows.find((r) => r.id === manyIds[3])
		assert.equal(changedRow.codeDrifted, true)
		assert.deepEqual(changedRow.changedFiles, ['src/bulk-3-4.js'])
		assert.equal(afterChange.detail.row.id, manyIds[3])
		assert.equal(afterChange.detail.row.codeDrifted, true)
		assert.deepEqual(afterChange.detail.row.changedFiles, ['src/bulk-3-4.js'])

		const detailChanged = await get(`view=digest-detail&id=${manyIds[3]}&${cwdQ}`)
		assert.equal(detailChanged.row.codeDrifted, true)
		assert.deepEqual(detailChanged.row.changedFiles, ['src/bulk-3-4.js'])

		// Cross-project view from repoB: repoA rows must become null, repoB rows computable.
		const fromB = await get(`view=digests&paged=1&status=all&scope=all&limit=20&${'cwd=' + encodeURIComponent(repoB)}`)
		const aRowSeenFromB = fromB.rows.find((r) => r.id === manyIds[3])
		assert.equal(aRowSeenFromB.codeDrifted, null)
		assert.equal(Object.prototype.hasOwnProperty.call(aRowSeenFromB, 'changedFiles'), false)
	} finally {
		store.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
