/** The plugin's config schema. */

/** Marker every Standard Schema implementation carries. */
export const STANDARD_SCHEMA_VERSION = 1

/** Validate the plugin configuration. */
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

/** The Cordis-facing schema. */
export const Config = {
	'~standard': {
		version: STANDARD_SCHEMA_VERSION,
		vendor: 'dsh-memora',
		validate: validateConfig,
	},
}

export default Config
