import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import db from '../db';
import { importDrafts, importBatches, metricObservations, metricDefinitions, projects, dataSources } from '../db/schema';
import { eq, and, isNull, ne, sum, count, lte, inArray } from 'drizzle-orm';
import { parseCsv } from './parser';
import { logAuditEvent } from '../audit';
import { getUserLimits } from '../limits';
import { refreshPublicProjectStats } from '../public-project-stats';

const DRAFTS_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * A user-correctable import problem (bad CSV content, mapping, or quota).
 * Callers map this to a 400 response; any other failure inside the import
 * transaction is a server/database fault and is rethrown as "Import failed: …".
 */
export class ImportValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ImportValidationError';
	}
}

const DATE_FORMATS = new Set(['YYYY-MM-DD', 'DD.MM.YYYY', 'MM/DD/YYYY', 'DD/MM/YYYY']);
const METRIC_TYPES = new Set(['active_users', 'installs', 'uninstalls', 'net_growth', 'store_impressions', 'store_page_views', 'downloads', 'custom']);
const METRIC_UNITS = new Set(['count', 'percentage', 'custom']);
const METRIC_AGGREGATIONS = new Set(['latest', 'sum', 'average', 'minimum', 'maximum']);
const MAX_METRIC_NAME_LENGTH = 120;
const MAX_DIMENSION_ENTRIES = 20;
const MAX_DIMENSION_VALUE_LENGTH = 120;
const MAX_DIMENSIONS_JSON_LENGTH = 4096;

export function parseStoredFilename(storedFilename: string): { originalName: string; fileId: string } {
	const separatorIndex = storedFilename.lastIndexOf(':::');
	if (separatorIndex !== -1) {
		return {
			originalName: storedFilename.slice(0, separatorIndex),
			fileId: storedFilename.slice(separatorIndex + 3)
		};
	}
	return { originalName: storedFilename, fileId: storedFilename };
}

export function normalizeImportFilename(filename: string): string {
	const basename = path.basename(filename.replaceAll('\\', '/'));
	const cleaned = basename.replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'upload.csv';
	const characters = [...cleaned];
	if (characters.length <= 180) return cleaned;
	const extension = path.extname(cleaned).slice(0, 16);
	const stemLength = Math.max(1, 180 - [...extension].length);
	return `${characters.slice(0, stemLength).join('')}${extension}`;
}

export function getDraftFilePath(dataDir: string, fileId: string): string {
	if (path.basename(fileId) !== fileId || !/^[0-9a-f-]{36}\.tmp$/i.test(fileId)) {
		throw new Error('Import draft filename is invalid.');
	}
	return path.join(dataDir, 'uploads', 'drafts', fileId);
}

/**
 * Normalizes localized grouping and decimal separators plus surrounding unit text.
 */
export function parseNumericValue(val: string): number {
	if (val === undefined || val === null) {
		throw new Error('Numeric value is missing or undefined.');
	}
	const raw = String(val).trim();
	const negative = /^\(.*\)$/.test(raw);
	let cleaned = raw.replace(/[()\s\u00a0']/g, '').replace(/[^0-9,.-]/g, '');
	if (!/[0-9]/.test(cleaned)) throw new Error(`Invalid number: ${val}`);
	const commaPositions = [...cleaned.matchAll(/,/g)].map((match) => match.index ?? -1);
	const dotPositions = [...cleaned.matchAll(/\./g)].map((match) => match.index ?? -1);

	if (commaPositions.length && dotPositions.length) {
		const decimal = commaPositions.at(-1)! > dotPositions.at(-1)! ? ',' : '.';
		const grouping = decimal === ',' ? /\./g : /,/g;
		cleaned = cleaned.replace(grouping, '').replace(decimal, '.');
	} else {
		const separator = commaPositions.length ? ',' : dotPositions.length ? '.' : null;
		if (separator) {
			const occurrences = separator === ',' ? commaPositions : dotPositions;
			const fractionLength = cleaned.length - occurrences.at(-1)! - 1;
			if (occurrences.length > 1 || fractionLength === 3) cleaned = cleaned.replaceAll(separator, '');
			else cleaned = cleaned.replace(separator, '.');
		}
	}

	const parsed = Number(cleaned);
	if (!Number.isFinite(parsed)) {
		throw new Error(`Invalid number: ${val}`);
	}
	return negative ? -Math.abs(parsed) : parsed;
}

/**
 * Standardizes date string to YYYY-MM-DD format.
 */
export function parseDateString(dateStr: string, format = 'YYYY-MM-DD'): string {
	if (dateStr === undefined || dateStr === null) {
		throw new Error('Date value is missing or undefined.');
	}
	const trimmed = String(dateStr).trim();
	
	const validDate = (y: string, m: string, d: string): string | null => {
		const year = Number(y);
		const month = Number(m);
		const day = Number(d);
		const candidate = new Date(Date.UTC(year, month - 1, day));
		if (candidate.getUTCFullYear() !== year || candidate.getUTCMonth() !== month - 1 || candidate.getUTCDate() !== day) return null;
		return `${y.padStart(4, '0')}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
	};

	// ISO-like formats used by many localized CWS exports.
	const iso = trimmed.match(/^(\d{4})[.\/-](\d{1,2})[.\/-](\d{1,2})$/);
	if (iso) {
		const parsed = validDate(iso[1], iso[2], iso[3]);
		if (parsed) return parsed;
		throw new Error(`Unrecognized date format: ${dateStr}`);
	}

	// German DD.MM.YYYY or DD.MM.YY checks (e.g. 20.04.26)
	if (/^\d{1,2}\.\d{1,2}\.\d{2,4}$/.test(trimmed)) {
		const parts = trimmed.split('.');
		const d = parts[0].padStart(2, '0');
		const m = parts[1].padStart(2, '0');
		let y = parts[2];
		if (y.length === 2) {
			const yearNum = parseInt(y, 10);
			y = yearNum > 70 ? `19${y}` : `20${y}`;
		}
		const parsed = validDate(y, m, d);
		if (parsed) return parsed;
		throw new Error(`Unrecognized date format: ${dateStr}`);
	}

	// Try checking MM/DD/YYYY
	if (format === 'MM/DD/YYYY') {
		const parts = trimmed.split(/[\/\-]/);
		if (parts.length === 3) {
			const m = parts[0].padStart(2, '0');
			const d = parts[1].padStart(2, '0');
			const y = parts[2];
			if (y.length === 4) {
				const parsed = validDate(y, m, d);
				if (parsed) return parsed;
			}
		}
	}

	// Try checking DD/MM/YYYY
	if (format === 'DD/MM/YYYY') {
		const parts = trimmed.split(/[\/\-]/);
		if (parts.length === 3) {
			const d = parts[0].padStart(2, '0');
			const m = parts[1].padStart(2, '0');
			const y = parts[2];
			if (y.length === 4) {
				const parsed = validDate(y, m, d);
				if (parsed) return parsed;
			}
		}
	}

	// General fallback Date parse
	const ts = Date.parse(trimmed);
	if (!isNaN(ts)) {
		const dateObj = new Date(ts);
		const y = dateObj.getUTCFullYear();
		const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
		const d = String(dateObj.getUTCDate()).padStart(2, '0');
		return `${y}-${m}-${d}`;
	}

	throw new Error(`Unrecognized date format: ${dateStr}`);
}

/**
 * Step 1: Upload a CSV, parse headers, validate limits, and save it as a temporary draft.
 */
export async function createImportDraft(
	userId: string,
	projectId: string,
	sourceId: string,
	originalFilename: string,
	buffer: Buffer
): Promise<string> {
	const source = await db
		.select({ id: dataSources.id })
		.from(dataSources)
		.where(and(eq(dataSources.id, sourceId), eq(dataSources.projectId, projectId)))
		.limit(1);
	if (source.length === 0) throw new Error('The selected data source does not belong to this project.');

	// Fetch limits
	const { limits, usage } = await getUserLimits(userId);

	// Validate file size limit
	if (buffer.length > limits.maxCsvSizeBytes) {
		throw new Error(`CSV file size exceeds the limit of ${limits.maxCsvSizeBytes / (1024 * 1024)}MB.`);
	}
	if (usage.storageBytes + buffer.length > limits.maxStorageBytes) {
		throw new Error(`CSV upload size violates your storage quota of ${limits.maxStorageBytes / (1024 * 1024)}MB.`);
	}

	// Parse CSV
	const parsed = parseCsv(buffer);

	// Validate row count limit
	if (parsed.rows.length > limits.maxCsvRows) {
		throw new Error(`CSV exceeds the row limit of ${limits.maxCsvRows} rows.`);
	}

	// Ensure temporary draft directory exists
	const dataDir = process.env.DATA_DIRECTORY || './data';
	const draftsDir = path.join(dataDir, 'uploads', 'drafts');
	if (!fs.existsSync(draftsDir)) {
		fs.mkdirSync(draftsDir, { recursive: true });
	}

	// Save temporary file
	const draftFileId = crypto.randomUUID();
	const storedFilename = `${normalizeImportFilename(originalFilename)}:::${draftFileId}.tmp`;
	const draftFilePath = path.join(draftsDir, `${draftFileId}.tmp`);
	
	fs.writeFileSync(draftFilePath, buffer);

	// Insert draft metadata
	const draftId = crypto.randomUUID();
	const now = Math.floor(Date.now() / 1000);
	const expiresAt = now + Math.floor(DRAFTS_TTL_MS / 1000);

	try {
		db.transaction((tx) => {
			const batchStorage = tx
				.select({ val: sum(importBatches.fileSize) })
				.from(importBatches)
				.where(and(
					eq(importBatches.userId, userId),
					isNull(importBatches.rawFileDeletedAt),
					ne(importBatches.status, 'failed')
				))
				.get();
			const draftStorage = tx
				.select({ val: sum(importDrafts.fileSize) })
				.from(importDrafts)
				.where(eq(importDrafts.userId, userId))
				.get();
			const storageBytes = Number(batchStorage?.val || 0) + Number(draftStorage?.val || 0);
			if (storageBytes + buffer.length > limits.maxStorageBytes) {
				throw new Error(`CSV upload size violates your storage quota of ${limits.maxStorageBytes / (1024 * 1024)}MB.`);
			}
			tx.insert(importDrafts).values({
				id: draftId,
				userId,
				projectId,
				sourceId,
				storedFilename,
				fileSize: buffer.length,
				detectedDelimiter: parsed.delimiter,
				detectedEncoding: parsed.encoding,
				headers: JSON.stringify(parsed.headers),
				rowCount: parsed.rows.length,
				createdAt: now,
				expiresAt
			}).run();
		}, { behavior: 'immediate' });
	} catch (error) {
		if (fs.existsSync(draftFilePath)) fs.unlinkSync(draftFilePath);
		throw error;
	}

	return draftId;
}

/**
 * Step 2: Confirm import, mapping columns to metric definitions and executing insertions.
 */
export async function confirmImportDraft(
	userId: string,
	username: string,
	projectId: string,
	draftId: string,
	mappingConfig: {
		dateColumn: string;
		dateFormat: string;
		metrics: Array<{
			columnName: string;
			metricType: string;
			name: string;
			unit: string;
			aggregation: string;
			isCumulative: boolean;
			dimensions?: Record<string, string>;
		}>;
	},
	actorIp = '127.0.0.1',
	detectedImporter: 'manual' | 'chrome_auto' | 'firefox_auto' = 'manual'
) {
	// 1. Fetch Draft details
	const draftRecord = await db
		.select()
		.from(importDrafts)
		.where(
			and(
				eq(importDrafts.id, draftId),
				eq(importDrafts.projectId, projectId),
				eq(importDrafts.userId, userId)
			)
		)
		.limit(1);

	if (draftRecord.length === 0) {
		throw new Error('Import draft not found or has expired.');
	}

	const draft = draftRecord[0];

	// Verify expiration
	if (Math.floor(Date.now() / 1000) >= draft.expiresAt) {
		await cleanupDraft(draft.id);
		throw new Error('Import draft has expired. Please re-upload your file.');
	}

	const source = await db
		.select({ id: dataSources.id })
		.from(dataSources)
		.where(and(eq(dataSources.id, draft.sourceId), eq(dataSources.projectId, projectId)))
		.limit(1);
	if (source.length === 0) throw new Error('The import draft references an invalid data source.');

	// Verify user limits (storage bounds)
	const { limits, usage } = await getUserLimits(userId);
	const dataDir = process.env.DATA_DIRECTORY || './data';
	const { originalName, fileId } = parseStoredFilename(draft.storedFilename);
	const draftFilePath = getDraftFilePath(dataDir, fileId);
	
	if (!fs.existsSync(draftFilePath)) {
		throw new Error('Temporary draft file is missing.');
	}

	const draftStat = fs.statSync(draftFilePath);
	if (usage.storageBytes > limits.maxStorageBytes) {
		throw new Error(`CSV import size violates your storage quota of ${limits.maxStorageBytes / (1024 * 1024)}MB.`);
	}

	// Validate the file and mapping before claiming the draft or moving its file.
	const fileBuffer = fs.readFileSync(draftFilePath);
	const parsed = parseCsv(fileBuffer);
	const headers = parsed.headers;
	if (!DATE_FORMATS.has(mappingConfig.dateFormat)) throw new Error('Select a supported date format.');
	const dateColIdx = headers.indexOf(mappingConfig.dateColumn);
	if (dateColIdx === -1) throw new Error(`Date column "${mappingConfig.dateColumn}" not found in CSV.`);
	if (!Array.isArray(mappingConfig.metrics) || mappingConfig.metrics.length === 0 || mappingConfig.metrics.length > headers.length) {
		throw new Error('Map at least one metric and no more than one per CSV column.');
	}

	const metricMappings = mappingConfig.metrics
		.map((metric) => {
			if (!METRIC_TYPES.has(metric.metricType)) throw new Error(`Invalid metric type for column "${metric.columnName}".`);
			if (!METRIC_UNITS.has(metric.unit)) throw new Error(`Invalid metric unit for column "${metric.columnName}".`);
			if (!METRIC_AGGREGATIONS.has(metric.aggregation)) throw new Error(`Invalid aggregation for column "${metric.columnName}".`);
			const name = typeof metric.name === 'string' ? metric.name.trim() : '';
			if (!name || name.length > MAX_METRIC_NAME_LENGTH) {
				throw new Error(`Metric names must be between 1 and ${MAX_METRIC_NAME_LENGTH} characters.`);
			}
			if (!headers.includes(metric.columnName)) throw new Error(`Metric column "${metric.columnName}" not found in CSV.`);
			const dimensionEntries = Object.entries(metric.dimensions ?? {});
			if (dimensionEntries.length > MAX_DIMENSION_ENTRIES || dimensionEntries.some(([key, value]) =>
				typeof value !== 'string' || !key || key.length > MAX_DIMENSION_VALUE_LENGTH || value.length > MAX_DIMENSION_VALUE_LENGTH
			)) {
				throw new Error('Metric dimensions exceed the supported size.');
			}
			const dimensions = JSON.stringify(
				Object.fromEntries(dimensionEntries.sort(([a], [b]) => a.localeCompare(b)))
			);
			if (dimensions.length > MAX_DIMENSIONS_JSON_LENGTH) throw new Error('Metric dimensions exceed the supported size.');
			return { ...metric, name, dimensions, columnIndex: headers.indexOf(metric.columnName) };
		});
	const mappingKeys = metricMappings.map((metric) => `${metric.metricType}\u0000${metric.name}\u0000${metric.dimensions}`);
	if (new Set(mappingKeys).size !== mappingKeys.length) {
		throw new Error('Multiple CSV columns map to the same metric and dimensions. Use distinct mappings.');
	}

	// 2. Setup final storage file path
	const uploadsDir = path.join(dataDir, 'uploads');
	if (!fs.existsSync(uploadsDir)) {
		fs.mkdirSync(uploadsDir, { recursive: true });
	}

	const batchId = crypto.randomUUID();
	const finalFilename = `${batchId}.csv`;
	const finalFilePath = path.join(uploadsDir, finalFilename);

	// Claim only after all recoverable validation has passed.
	const deleteResult = await db
		.delete(importDrafts)
		.where(
			and(
				eq(importDrafts.id, draftId),
				eq(importDrafts.projectId, projectId),
				eq(importDrafts.userId, userId)
			)
		)
		.run();
	if (deleteResult.changes === 0) {
		throw new Error('Import draft has already been processed or is invalid.');
	}

	// 3. Move draft file to final private path FIRST (Filesystem-first ordering constraint)
	try {
		fs.renameSync(draftFilePath, finalFilePath);
	} catch (e: any) {
		await db.insert(importDrafts).values(draft).onConflictDoNothing();
		throw new Error(`Failed to store original file: ${e.message}`);
	}

	// Pre-resolve existing metric definitions
	const dbMetricsMap = new Map<string, typeof metricDefinitions.$inferSelect>();
	for (const m of metricMappings) {
		const existing = await db
			.select()
			.from(metricDefinitions)
			.where(
				and(
					eq(metricDefinitions.sourceId, draft.sourceId),
					eq(metricDefinitions.metricType, m.metricType as any),
					eq(metricDefinitions.name, m.name)
				)
			)
			.limit(1);
		if (existing.length > 0) {
			dbMetricsMap.set(m.columnName, existing[0]);
		}
	}

	// 5. Stream rows and prepare insertion buffers
	const now = Math.floor(Date.now() / 1000);
	const observationRows: Array<typeof metricObservations.$inferSelect> = [];
	
	let warningCount = 0;
	let errorCount = 0;
	let duplicateCount = 0;
	let overlapCount = 0;

	// In-file duplicate checking helper (metricId:date:dimensions)
	const inMemorySeen = new Set<string>();
	let minDateStr = '';
	let maxDateStr = '';

	// First pass: validate date strings and collect unique dates to query overlaps in bulk
	const uniqueDates = new Set<string>();
	for (let rIdx = 0; rIdx < parsed.rows.length; rIdx++) {
		const row = parsed.rows[rIdx];
		const rawDate = row[dateColIdx];
		if (rawDate !== undefined && rawDate !== null) {
			try {
				const parsedDate = parseDateString(rawDate, mappingConfig.dateFormat);
				uniqueDates.add(parsedDate);
			} catch (e) {
				// Handled in main pass
			}
		}
	}

	// Bulk overlap query
	const dbOverlapsSet = new Set<string>();
	if (uniqueDates.size > 0 && metricMappings.length > 0) {
		const dateList = Array.from(uniqueDates);
		const existingMetricIds = Array.from(dbMetricsMap.values()).map(m => m.id);

		if (existingMetricIds.length > 0) {
			const dateChunks = [];
			const chunkSize = 500;
			for (let i = 0; i < dateList.length; i += chunkSize) {
				dateChunks.push(dateList.slice(i, i + chunkSize));
			}

			for (const chunk of dateChunks) {
				const overlaps = await db
					.select({ metricId: metricObservations.metricId, date: metricObservations.date, dimensions: metricObservations.dimensions })
					.from(metricObservations)
					.innerJoin(importBatches, eq(metricObservations.importBatchId, importBatches.id))
					.where(
						and(
							inArray(metricObservations.metricId, existingMetricIds),
							inArray(metricObservations.date, chunk),
							eq(importBatches.status, 'completed'),
							isNull(importBatches.revertedAt)
						)
					);
				for (const o of overlaps) {
					dbOverlapsSet.add(`${o.metricId}:${o.date}:${o.dimensions}`);
				}
			}
		}
	}

	// 6. Transaction Commitment & Compensating failures
	try {
		// Run transactions synchronously for better-sqlite3 compatibility.
		db.transaction((tx) => {
			const currentStorage = tx
				.select({ val: sum(importBatches.fileSize) })
				.from(importBatches)
				.where(
					and(
						eq(importBatches.userId, userId),
						isNull(importBatches.rawFileDeletedAt),
						ne(importBatches.status, 'failed')
					)
				)
				.get();
			const storageBytes = Number(currentStorage?.val || 0);
			const pendingStorage = tx
				.select({ val: sum(importDrafts.fileSize) })
				.from(importDrafts)
				.where(eq(importDrafts.userId, userId))
				.get();
			if (storageBytes + Number(pendingStorage?.val || 0) + draftStat.size > limits.maxStorageBytes) {
				throw new ImportValidationError(`CSV import size violates your storage quota of ${limits.maxStorageBytes / (1024 * 1024)}MB.`);
			}

			// Resolve or create Metric Definitions synchronously inside the transaction
			for (const m of metricMappings) {
				if (dbMetricsMap.has(m.columnName)) {
					continue;
				}

				let metricDef = tx
					.select()
					.from(metricDefinitions)
					.where(
						and(
							eq(metricDefinitions.sourceId, draft.sourceId),
							eq(metricDefinitions.metricType, m.metricType as any),
							eq(metricDefinitions.name, m.name)
						)
					)
					.get();

				if (!metricDef) {
					const metricId = crypto.randomUUID();
					const newMetric = {
						id: metricId,
						sourceId: draft.sourceId,
						metricType: m.metricType as any,
						name: m.name,
						unit: m.unit as any,
						aggregation: m.aggregation as any,
						isCumulative: m.isCumulative ? 1 : 0,
						participatesInLeaderboard: ['active_users', 'installs'].includes(m.metricType) ? 1 : 0,
						createdAt: now
					};
					tx.insert(metricDefinitions).values(newMetric).run();
					metricDef = newMetric as any;
				}
				dbMetricsMap.set(m.columnName, metricDef!);
			}

			// Process rows synchronously inside the transaction using our pre-calculated structures
			for (let rIdx = 0; rIdx < parsed.rows.length; rIdx++) {
				const row = parsed.rows[rIdx];
				try {
					const rawDate = row[dateColIdx];
					if (rawDate === undefined || rawDate === null) {
						throw new ImportValidationError(`Date column at index ${dateColIdx} is missing in row ${rIdx + 1}`);
					}
					const parsedDate = parseDateString(rawDate, mappingConfig.dateFormat);

					if (!minDateStr || parsedDate < minDateStr) minDateStr = parsedDate;
					if (!maxDateStr || parsedDate > maxDateStr) maxDateStr = parsedDate;

					for (const m of metricMappings) {
						const rawVal = row[m.columnIndex];
						if (rawVal === undefined || rawVal === null) {
							throw new ImportValidationError(`Metric column at index ${m.columnIndex} is missing in row ${rIdx + 1}`);
						}
						const parsedVal = parseNumericValue(rawVal);
						const metricDef = dbMetricsMap.get(m.columnName)!;

						const logicalKey = `${metricDef.id}:${parsedDate}:${m.dimensions}`;

						// Duplicate check in uploaded file
						if (inMemorySeen.has(logicalKey)) {
							duplicateCount++;
							// Override previous in-memory row (take the last value)
							const existingIdx = observationRows.findIndex(x => x.metricId === metricDef.id && x.date === parsedDate && x.dimensions === m.dimensions);
							if (existingIdx !== -1) {
								observationRows[existingIdx].value = parsedVal;
							}
							continue;
						}

						inMemorySeen.add(logicalKey);

						// Overlap check against database using pre-computed Set
						if (dbOverlapsSet.has(logicalKey)) {
							overlapCount++;
						}

						observationRows.push({
							id: crypto.randomUUID(),
							importBatchId: batchId,
							sourceId: draft.sourceId,
							metricId: metricDef.id,
							date: parsedDate,
							value: parsedVal,
							dimensions: m.dimensions,
							createdAt: now
						});
					}
				} catch (err) {
					errorCount++;
					warningCount++;
				}
			}
			if (observationRows.length === 0) {
				throw new ImportValidationError('The CSV did not contain any valid observations for the selected mapping.');
			}

			// Write the import batch record
			tx.insert(importBatches).values({
				id: batchId,
				projectId,
				sourceId: draft.sourceId,
				userId,
				originalFilename: originalName, 
				storedFilename: finalFilename,
				fileSize: draftStat.size,
				checksum: crypto.createHash('sha256').update(fileBuffer).digest('hex'),
				detectedImporter,
				mappingConfig: JSON.stringify(mappingConfig),
				rowCount: parsed.rows.length,
				warningCount,
				errorCount,
				startDate: minDateStr || null,
				endDate: maxDateStr || null,
				status: 'completed',
				createdAt: now,
				completedAt: now,
				duplicateCount,
				overlapCount
			}).run();

			// Bulk insert observations if any valid rows parsed
			if (observationRows.length > 0) {
				const chunkSize = 100;
				for (let i = 0; i < observationRows.length; i += chunkSize) {
					const chunk = observationRows.slice(i, i + chunkSize);
					tx.insert(metricObservations).values(chunk).run();
				}
			}
		}, { behavior: 'immediate' });

		await logAuditEvent(
			userId,
			username,
			'import_csv_success',
			'import_batch',
			batchId,
			{ rowCount: parsed.rows.length, duplicateCount, overlapCount },
				actorIp
			);
			try {
				await refreshPublicProjectStats([projectId]);
			} catch (refreshError) {
				console.error('[Public Stats] Import refresh failed:', refreshError);
			}

			return {
			batchId,
			rowCount: parsed.rows.length,
			duplicateCount,
			overlapCount,
			warningCount
		};
	} catch (txError: any) {
		console.error('[CSV Pipeline] Database insertion failed. Running compensation actions:', txError);

		// Compensation: Remove moved file from storage
		if (fs.existsSync(finalFilePath)) {
			fs.unlinkSync(finalFilePath);
		}

		// Preserve failed import record
		await db.insert(importBatches).values({
			id: batchId,
			projectId,
			sourceId: draft.sourceId,
			userId,
			originalFilename: originalName,
			storedFilename: null, // Null since file is removed
			fileSize: draftStat.size,
			checksum: crypto.createHash('sha256').update(fileBuffer).digest('hex'),
			detectedImporter,
			mappingConfig: JSON.stringify(mappingConfig),
			rowCount: parsed.rows.length,
			warningCount,
			errorCount: errorCount + 1,
			status: 'failed',
			errorMessage: txError.message || 'Database transaction rollback.',
			createdAt: now,
			completedAt: now,
			duplicateCount,
			overlapCount,
			rawFileDeletedAt: now
		});

		await logAuditEvent(
			userId,
			username,
			'import_csv_failed',
			'import_batch',
			batchId,
			{ error: txError.message },
			actorIp
		);

		if (txError instanceof ImportValidationError) {
			// The failed batch record above already carries the reason; the caller
			// responds with a 400 instead of reporting a server fault.
			throw txError;
		}
		throw new Error(`Import failed: ${txError.message}`);
	}
}

/**
 * Remove/delete a draft and its temporary file from disk.
 */
export async function cleanupDraft(draftId: string) {
	try {
		const draftRecord = await db.select().from(importDrafts).where(eq(importDrafts.id, draftId)).limit(1);
		if (draftRecord.length > 0) {
			const draft = draftRecord[0];
			const dataDir = process.env.DATA_DIRECTORY || './data';
			const { fileId } = parseStoredFilename(draft.storedFilename);
			const filePath = getDraftFilePath(dataDir, fileId);
			if (fs.existsSync(filePath)) {
				fs.unlinkSync(filePath);
			}
			await db.delete(importDrafts).where(eq(importDrafts.id, draftId));
		}
	} catch (e) {
		console.error('[CSV Pipeline] Error cleaning up draft:', e);
	}
}

/**
 * Helper to clean up all expired drafts.
 */
export async function cleanupExpiredDrafts() {
	const now = Math.floor(Date.now() / 1000);
	const expired = await db.select().from(importDrafts).where(lte(importDrafts.expiresAt, now));
	
	for (const draft of expired) {
		await cleanupDraft(draft.id);
	}
}
