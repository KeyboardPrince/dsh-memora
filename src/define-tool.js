/**
 * The one host coupling the model tools need: `defineTool`, the spec→JSON-Schema
 * converter the tool registry consumes.
 *
 * `@deepseek-ai/dsh-tools` is an optional peer — a desktop profile never
 * installs it — so a bare import at module scope could take the whole plugin
 * entry down. The resolution therefore degrades: try the host loader first,
 * fall back to the local converter below (the same minimal fallback
 * `dsh-neo4j-memory` ships and the registry accepts — the registry consumes
 * the *converted* form, which is exactly what the fallback produces).
 *
 * @module @local/dsh-soul/define-tool
 */

const PARAMETER_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])

/** One parameter spec converted to its JSON-Schema fragment. */
function parameterSchema(name, spec) {
	if (!spec || typeof spec !== 'object') throw new Error('defineTool: parameter ' + name + ' must be an object')
	if (!PARAMETER_TYPES.has(spec.type)) throw new Error('defineTool: parameter ' + name + ' has no valid type')
	const schema = { type: spec.type }
	if (typeof spec.description === 'string') schema.description = spec.description
	if (Array.isArray(spec.enum)) schema.enum = [...spec.enum]
	if (spec.type === 'array') schema.items = spec.items ?? { type: 'string' }
	return schema
}

/**
 * Project an author-side output schema onto the raw subset the registry enforces.
 *
 * The host's JSON Schema subset has no author-only `json` type: the official
 * `defineTool` compiles that node into an annotation-only schema before the
 * definition reaches `tools.register`. A profile-installed plugin cannot resolve
 * `@deepseek-ai/dsh-tools`, so this converter has to do the same projection —
 * otherwise `register` rejects every tool with `JsonSchemaError[UNSUPPORTED_SCHEMA]`.
 *
 * @param schema - the authored `output.schema`.
 * @returns the same schema with `type: 'json'` dropped, other shapes untouched.
 */
function projectOutputSchema(schema) {
	if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return schema
	if (schema.type !== 'json') return schema
	const { type, ...annotations } = schema
	return annotations
}

/**
 * The local converter: a spec with per-parameter `required` flags in, the
 * registry-ready JSON-Schema form out.
 *
 * @param options - `{ name, description, parameters, output, execute }`.
 * @returns the tool definition the registry consumes.
 */
export function localDefineTool(options) {
	if (!options || typeof options.name !== 'string' || !options.name) throw new Error('defineTool: name is required')
	if (typeof options.execute !== 'function') throw new Error('defineTool(' + options.name + '): execute must be a function')
	const spec = options.parameters || {}
	if (typeof spec !== 'object' || Array.isArray(spec)) throw new Error('defineTool(' + options.name + '): parameters must be an object')
	const properties = {}
	const required = []
	for (const [key, value] of Object.entries(spec)) {
		properties[key] = parameterSchema(key, value)
		if (value.required === true) required.push(key)
	}
	const parameters = { type: 'object', properties, additionalProperties: false }
	if (required.length) parameters.required = required
	const definition = { ...options, parameters }
	const output = options.output
	if (output !== null && typeof output === 'object' && !Array.isArray(output)) {
		definition.output = { ...output, schema: projectOutputSchema(output.schema) }
	}
	return definition
}

/**
 * The model-only memory write boundary. Human commands and panel saves do not
 * pass through tool registration, so they keep their explicit-channel rules.
 * Read-only calls name their write shape at registration and stay available.
 */
export function gateMemoryWrite(definition, memoryEnabled, isWrite = () => true) {
	return {
		...definition,
		async execute(args, exec) {
			if (isWrite(args) && memoryEnabled() === false) {
				return { ok: false, code: 'memory_off', message: '记忆开关已关闭，模型工具没有写入。' }
			}
			return definition.execute(args, exec)
		},
	}
}

/**
 * The converter to build tools with: the host one when it resolves, the local
 * one otherwise. Never throws.
 *
 * @returns a `defineTool` function.
 */
export async function resolveDefineTool() {
	try {
		const module = await import('@deepseek-ai/dsh-tools')
		if (typeof module?.defineTool === 'function') return module.defineTool
	} catch { /* not on the host loader path */ }
	return localDefineTool
}
