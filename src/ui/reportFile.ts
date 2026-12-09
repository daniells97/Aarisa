/** Report files the import reads: CSV as text, Excel (.xlsx) as base64 for the server to open. */
export const REPORT_ACCEPT = '.csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export async function readReportFile(file: File): Promise<{ fileName: string; text: string; xlsx?: boolean } | null> {
  if (/\.xlsx$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { fileName: file.name, text: btoa(bin), xlsx: true };
  }
  if (/\.csv$/i.test(file.name) || file.type === 'text/csv') return { fileName: file.name, text: await file.text() };
  return null;
}
