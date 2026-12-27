/** User-facing recall strictness presets. Thresholds stay internal. */

export const DEFAULT_RECALL_PRESET = 'balanced'
export const RECALL_PRESET_VALUES = Object.freeze(['restrained', 'balanced', 'active'])

export function normalizeRecallPreset(value) {
	return RECALL_PRESET_VALUES.includes(value) ? value : DEFAULT_RECALL_PRESET
}

export function recallProfile(value) {
	const preset = normalizeRecallPreset(value)
	if (preset === 'restrained') {
		return {
			preset,
			vectorSim: 0.66,
			coldVectorSim: 0.73,
			pureSemanticVectorSim: 0.80,
			pureSemanticZScore: 2.2,
			zScore: 1.85,
			lexScore: 0.66,
			evidence: 0.66,
			margin: 0.07,
			strongLexScore: 0.78,
			strongLexHits: 2,
			maxClues: 2,
			maxChars: 280,
			marginRatio: 0.78,
		}
	}
	if (preset === 'active') {
		return {
			preset,
			vectorSim: 0.59,
			coldVectorSim: 0.68,
			pureSemanticVectorSim: 0.70,
			pureSemanticZScore: 1.8,
			zScore: 1.38,
			lexScore: 0.54,
			evidence: 0.54,
			margin: 0.04,
			strongLexScore: 0.72,
			strongLexHits: 2,
			maxClues: 4,
			maxChars: 560,
			marginRatio: 0.62,
		}
	}
	return {
		preset,
		vectorSim: 0.62,
		coldVectorSim: 0.70,
		pureSemanticVectorSim: 0.76,
		pureSemanticZScore: 2.0,
		zScore: 1.6,
		lexScore: 0.60,
		evidence: 0.60,
		margin: 0.06,
		strongLexScore: 0.75,
		strongLexHits: 2,
		maxClues: 3,
		maxChars: 420,
		marginRatio: 0.70,
	}
}
