import { describe, expect, it } from 'vitest';
import { parseImportMapping } from './import-mapping';

describe('API import mapping validation', () => {
	it('accepts a minimal mapping and fills documented defaults', () => {
		const result = parseImportMapping({
			date_column: 'Date',
			metrics: [{ column: 'Users' }]
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mapping).toEqual({
			dateColumn: 'Date',
			dateFormat: 'YYYY-MM-DD',
			metrics: [
				{
					columnName: 'Users',
					metricType: 'custom',
					name: 'Users',
					unit: 'count',
					aggregation: 'sum',
					isCumulative: false
				}
			]
		});
	});

	it('accepts explicit metric settings and dimensions', () => {
		const result = parseImportMapping({
			date_column: 'Datum',
			date_format: 'DD.MM.YYYY',
			metrics: [
				{
					column: 'Aktive Nutzer',
					metric_type: 'active_users',
					name: 'Active Users',
					unit: 'count',
					aggregation: 'latest',
					is_cumulative: false,
					dimensions: { version: '1.2.3' }
				}
			]
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mapping.dateFormat).toBe('DD.MM.YYYY');
		expect(result.mapping.metrics[0]).toMatchObject({
			columnName: 'Aktive Nutzer',
			metricType: 'active_users',
			name: 'Active Users',
			aggregation: 'latest',
			dimensions: { version: '1.2.3' }
		});
	});

	it('rejects missing, empty, or malformed fields', () => {
		expect(parseImportMapping(null).ok).toBe(false);
		expect(parseImportMapping([]).ok).toBe(false);
		expect(parseImportMapping({ metrics: [{ column: 'A' }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [{ column: ' ' }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [{ column: 'A', metric_type: 'bogus' }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', date_format: 'YYYY/MM/DD', metrics: [{ column: 'A' }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [{ column: 'A', unit: 'bytes' }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [{ column: 'A', aggregation: 'median' }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [{ column: 'A', is_cumulative: 'yes' }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [{ column: 'A', dimensions: { v: 1 } }] }).ok).toBe(false);
		expect(parseImportMapping({ date_column: 'Date', metrics: [{ column: 'A', name: 'x'.repeat(121) }] }).ok).toBe(false);
	});
});
