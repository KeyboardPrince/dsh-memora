/** The one host coupling the model tools need: `defineTool`, the spec→JSON-Schema converter the tool registry consumes. */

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

/** Project an author-side output schema onto the raw subset the registry enforces. */
function projectOutputSchema(schema) {
	if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return schema
	if (schema.type !== 'json') return schema
	const { type, ...annotations } = schema
	return annotations
}

/** The local converter: a spec with per-parameter `required` flags in, the registry-ready JSON-Schema form out. */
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

/** The model-only memory write boundary. */
export function gateMemoryWrite(definition, memoryEnabled, isWrite = () => true, beforeWrite = null, options = {}) {
	const requireMemoryEnabled =
		typeof options?.requireMemoryEnabled === 'function' ? options.requireMemoryEnabled : isWrite
	return {
		...definition,
		async execute(args, exec) {
			if (requireMemoryEnabled(args) && memoryEnabled() === false) {
				return { ok: false, code: 'memory_off', message: '记忆开关已关闭，模型工具没有写入。' }
			}
			if (isWrite(args) && typeof beforeWrite === 'function') {
				const blocked = beforeWrite(exec, args)
				if (blocked) return blocked
			}
			return definition.execute(args, exec)
		},
	}
}

/** The converter to build tools with: the host one when it resolves, the local one otherwise. */
export async function resolveDefineTool() {
	try {
		const module = await import('@deepseek-ai/dsh-tools')
		if (typeof module?.defineTool === 'function') return module.defineTool
	} catch { /* not on the host loader path */ }
	return localDefineTool
}
