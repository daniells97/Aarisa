import { xlsxToCsv } from '~/integrations/xlsx';
import { RuleError } from './errors';

/**
 * A report uploaded as Excel (.xlsx) arrives as base64 and becomes CSV text here, so the import, the format
 * check and "the format changed" work the same for both (client request, Dec 8 2026).
 */
export function fromExcel<T extends { text: string; xlsx?: boolean }>(data: T): Omit<T, 'xlsx'> {
  const { xlsx, ...rest } = data;
  if (!xlsx) return rest;
  try {
    return { ...rest, text: xlsxToCsv(Buffer.from(data.text, 'base64')) };
  } catch {
    throw new RuleError('not_xlsx');
  }
}
