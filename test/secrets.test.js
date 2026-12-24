/**
 * Tests for the write-time secret screen.
 *
 * The seam is \`detectSecret(text)\` -> a label or null. The interesting cases
 * are both directions: a real credential shape must be caught, and ordinary
 * prose that happens to contain a vendor prefix must not be.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { SECRET_PATTERNS, detectSecret, secretRefusal } from '../src/secrets.js'

test('a key of each family is caught', () => {
	// Split prefixes at runtime so GitHub push protection does not flag synthetic test fixtures.
	const samples = [
		'sk' + '-proj-abcdefghijklmnopqrstuvwx',
		'sk' + '-ant-api03-abcdefghijklmnop',
		'ghp' + '_abcdefghijklmnopqrstuvwxyz012345',
		'github' + '_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
		'Authorization: ' + 'Bearer abcdefghijklmnopqrstuvwxyz',
		'AKIA' + 'IOSFODNN7EXAMPLE',
		'AIza' + 'SyA1234567890abcdefghijklmnopqrstuv',
		'xoxb' + '-123456789012-abcdefghijklmnop',
		'npm' + '_1234567890abcdefghijklmnopqrstuvwxyz',
		'sk' + '_live_51H7abcDEFghiJKLmnoPQRstuVWXyz0123456789',
		'SG' + '.1234567890abcdefghijkl.1234567890abcdefghijklmnopqrstuvwxyz',
		'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' + 'eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
		'postgres' + '://admin:S3cr3tPass@db.example.com:5432/prod',
		'mongodb+srv' + '://root:mySuperSecret99@cluster0.example.net/app',
		'-----BEGIN ' + 'RSA PRIVATE KEY-----',
	]
	for (const sample of samples) {
		assert.notEqual(detectSecret(sample), null, sample)
	}
})

test('the reported family names the shape, not the value', () => {
	assert.equal(detectSecret('sk' + '-ant-api03-abcdefghijklmnop'), 'Anthropic 风格的密钥（sk-ant-…）')
	assert.match(detectSecret('sk' + '-proj-abcdefghijklmnopqrstuvwx'), /sk-/)
	assert.match(detectSecret('ghp' + '_abcdefghijklmnopqrstuvwxyz012345'), /GitHub 令牌/)
	assert.match(detectSecret('Bearer ' + 'abcdefghijklmnopqrstuvwxyz'), /Bearer/)
})

test('a secret buried in a sentence is still caught', () => {
	assert.notEqual(detectSecret('帮我把 key 记下来：' + 'sk' + '-proj-abcdefghijklmnopqrstuvwx，别丢了'), null)
})

test('ordinary prose is left alone', () => {
	const clean = [
		'我叫小明，在做一个记忆插件',
		'别把 sk- 开头的字符串写进日志里',
		'sk- 只有两个字符，不算密钥',
		'Bearer 是 HTTP 的授权头名字',
		'这个仓库用 pnpm，不用 npm',
		'ghp_ 是 GitHub 的令牌前缀',
		'AWS 的 key 是 AKIA 开头的那串',
		'npm_scripts 和 npm_config_prefix 不是密钥',
		'postgres://localhost:5432/mydb 没有带密码',
		'eyJ 只是 base64 JSON 的开头，不是完整 JWT',
	]
	for (const text of clean) {
		assert.equal(detectSecret(text), null, text)
	}
})

test('an empty or unusable candidate is not a secret', () => {
	for (const value of ['', null, undefined, 42]) {
		assert.equal(detectSecret(value), null)
	}
})

test('a refusal explains why without repeating the credential', () => {
	const secret = 'sk' + '-proj-abcdefghijklmnopqrstuvwx'
	const label = detectSecret('记住这个 ' + secret)
	const refusal = secretRefusal(label)
	assert.ok(refusal.includes(label))
	assert.equal(refusal.includes(secret), false)
	assert.match(refusal, /明文/)
})

test('every pattern is a non-global regexp, so none carries lastIndex state', () => {
	for (const entry of SECRET_PATTERNS) {
		assert.equal(entry.pattern.global, false, entry.label)
		assert.equal(typeof entry.label, 'string')
		assert.ok(entry.label.length > 0)
	}
})
