/**
 * Validation for the JSON body of
 * POST /api/v1/projects/{projectId}/drafts/{draftId}/confirm.
 *
 * The API uses snake_case keys and fills documented defaults; the pipeline's
 * confirmImportDraft expects the camelCase mapping config used by the web form.
 */

export const IMPORT_DATE_FORMATS = ['YYYY-MM-DD', 'DD.MM.YYYY', 'MM/DD/YYYY', 'DD/MM/YYYY'] as const;
export const IMPORT_METRIC_TYPES = [
	'active_users',
	'installs',
	'uninstalls',
	'net_growth',
	'store_impressions',
	'store_page_views',
	'downloads',
	'custom'
] as const;
export const IMPORT_METRIC_UNITS = ['count', 'percentage', 'custom'] as const;
export const IMPORT_AGGREGATIONS = ['latest', 'sum', 'average', 'minimum', 'maximum'] as const;

const MAX_METRIC_NAME_LENGTH = 120;
const MAX_METRICS = 100;
const MAX_DIMENSION_ENTRIES = 20;
const MAX_DIMENSION_KEY_LENGTH = 120;
const MAX_DIMENSION_VALUE_LENGTH = 120;

export interface ImportMappingMetric {
	columnName: string;
	metricType: string;
	name: string;
	unit: string;
	aggregation: string;
	isCumulative: boolean;
	dimensions?: Record<string, string>;
}

export interface ImportMappingConfig {
	dateColumn: string;
	dateFormat: string;
	metrics: ImportMappingMetric[];
}

export type ParseImportMappingResult =
	| { ok: true; mapping: ImportMappingConfig }
	| { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, label: string): string | { error: string } {
	if (typeof value !== 'string' || value.trim() === '') return { error: `${label} must be a non-empty string.` };
	return value.trim();
}

/** Parses and validates a confirm-import request body. */
export function parseImportMapping(body: unknown): ParseImportMappingResult {
	if (!isRecord(body)) return { ok: false, error: 'The request body must be a JSON object.' };

	const dateColumn = requiredString(body.date_column, 'date_column');
	if (typeof dateColumn !== 'string') return { ok: false, error: dateColumn.error };

	const dateFormat = body.date_format === undefined ? 'YYYY-MM-DD' : requiredString(body.date_format, 'date_format');
	if (typeof dateFormat !== 'string') return { ok: false, error: dateFormat.error };
	if (!(IMPORT_DATE_FORMATS as readonly string[]).includes(dateFormat)) {
		return { ok: false, error: `date_format must be one of: ${IMPORT_DATE_FORMATS.join(', ')}.` };
	}

	if (!Array.isArray(body.metrics) || body.metrics.length === 0) {
		return { ok: false, error: 'metrics must be a non-empty array.' };
	}
	if (body.metrics.length > MAX_METRICS) {
		return { ok: false, error: `metrics must contain at most ${MAX_METRICS} entries.` };
	}

	const metrics: ImportMappingMetric[] = [];
	for (let index = 0; index < body.metrics.length; index++) {
		const entry = body.metrics[index];
		const prefix = `metrics[${index}]`;
		if (!isRecord(entry)) return { ok: false, error: `${prefix} must be an object.` };

		const column = requiredString(entry.column, `${prefix}.column`);
		if (typeof column !== 'string') return { ok: false, error: column.error };

		const metricType = entry.metric_type === undefined ? 'custom' : requiredString(entry.metric_type, `${prefix}.metric_type`);
		if (typeof metricType !== 'string') return { ok: false, error: metricType.error };
		if (!(IMPORT_METRIC_TYPES as readonly string[]).includes(metricType)) {
			return { ok: false, error: `${prefix}.metric_type must be one of: ${IMPORT_METRIC_TYPES.join(', ')}.` };
		}

		const rawName = entry.name === undefined || entry.name === null ? column : entry.name;
		const name = requiredString(rawName, `${prefix}.name`);
		if (typeof name !== 'string') return { ok: false, error: name.error };
		if (name.length > MAX_METRIC_NAME_LENGTH) {
			return { ok: false, error: `${prefix}.name must be at most ${MAX_METRIC_NAME_LENGTH} characters.` };
		}

		const unit = entry.unit === undefined ? 'count' : requiredString(entry.unit, `${prefix}.unit`);
		if (typeof unit !== 'string') return { ok: false, error: unit.error };
		if (!(IMPORT_METRIC_UNITS as readonly string[]).includes(unit)) {
			return { ok: false, error: `${prefix}.unit must be one of: ${IMPORT_METRIC_UNITS.join(', ')}.` };
		}

		const aggregation = entry.aggregation === undefined ? 'sum' : requiredString(entry.aggregation, `${prefix}.aggregation`);
		if (typeof aggregation !== 'string') return { ok: false, error: aggregation.error };
		if (!(IMPORT_AGGREGATIONS as readonly string[]).includes(aggregation)) {
			return { ok: false, error: `${prefix}.aggregation must be one of: ${IMPORT_AGGREGATIONS.join(', ')}.` };
		}

		if (entry.is_cumulative !== undefined && typeof entry.is_cumulative !== 'boolean') {
			return { ok: false, error: `${prefix}.is_cumulative must be a boolean.` };
		}

		let dimensions: Record<string, string> | undefined;
		if (entry.dimensions !== undefined && entry.dimensions !== null) {
			if (!isRecord(entry.dimensions)) return { ok: false, error: `${prefix}.dimensions must be an object.` };
			const entries = Object.entries(entry.dimensions);
			if (entries.length > MAX_DIMENSION_ENTRIES) {
				return { ok: false, error: `${prefix}.dimensions must have at most ${MAX_DIMENSION_ENTRIES} entries.` };
			}
			dimensions = {};
			for (const [key, value] of entries) {
				if (typeof value !== 'string' || key === '' || key.length > MAX_DIMENSION_KEY_LENGTH || value.length > MAX_DIMENSION_VALUE_LENGTH) {
					return { ok: false, error: `${prefix}.dimensions keys and values must be strings of at most ${MAX_DIMENSION_VALUE_LENGTH} characters.` };
				}
				dimensions[key] = value;
			}
		}

		metrics.push({
			columnName: column,
			metricType,
			name,
			unit,
			aggregation,
			isCumulative: entry.is_cumulative === true,
			...(dimensions ? { dimensions } : {})
		});
	}

	return { ok: true, mapping: { dateColumn, dateFormat, metrics } };
}
