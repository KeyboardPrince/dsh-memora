/**
 * The plugin's config schema.
 *
 * `dsh-mind` has nothing to configure: the Markdown files are the settings, and
 * every knob the legacy `dsh-soul` background extraction needed is gone with
 * that pass. The schema therefore accepts an empty object and rejects every
 * key, because a stale `provider` / `model` left in `cordis.patch.yml` should
 * fail loudly instead of being silently ignored.
 *
 * The schema is written by hand against the Standard Schema interface, which
 * Cordis validates through, rather than pulling in `@deepseek-ai/schemastery`.
 * That keeps the plugin at zero runtime dependencies, and a profile-installed
 * plugin has no node_modules of its own to resolve one from: `link:` plugins
 * resolve bare specifiers from their real directory, not from the profile.
 *
 * @module @local/dsh-mind/config
 */

/** Marker every Standard Schema implementation carries. */
export const STANDARD_SCHEMA_VERSION = 1

/**
 * Validate the plugin configuration.
 *
 * @param value - the raw config from the profile patch.
 * @returns the accepted config (`{}`), or the issue list that rejects it.
 */
export function validateConfig(value) {
	if (value === undefined || value === null) return { value: {} }
	if (typeof value !== 'object' || Array.isArray(value)) {
		return { issues: [{ message: 'dsh-memora config must be an object' }] }
	}
	const keys = Object.keys(value)
	if (keys.length > 0) {
		return {
			issues: [
				{
					message:
						'dsh-memora 无需在配置中填写参数，不接受 ' +
						keys.map((key) => JSON.stringify(key)).join(', '),
				},
			],
		}
	}
	return { value: {} }
}

/**
 * The Cordis-facing schema.
 *
 * @type {{ '~standard': { version: number, vendor: string, validate: (value: unknown) => unknown } }}
 */
export const Config = {
	'~standard': {
		version: STANDARD_SCHEMA_VERSION,
		vendor: 'dsh-memora',
		validate: validateConfig,
	},
}

export default Config
