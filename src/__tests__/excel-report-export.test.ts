import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';

describe('ExcelJS weekly report export', () => {
  it('writes a valid non-empty XLSX buffer with workbook styling under overrides', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'RS Portal';
    workbook.created = new Date('2026-12-29T00:00:00.000Z');

    const ws = workbook.addWorksheet('Weekly Report');
    ws.columns = [
      { key: 'a', width: 28 },
      { key: 'b', width: 30 },
      { key: 'c', width: 20 },
      { key: 'd', width: 15 },
      { key: 'e', width: 25 },
    ];

    ws.mergeCells(1, 1, 1, 5);
    const titleCell = ws.getCell(1, 1);
    titleCell.value = 'ROMEGA SOLUTIONS - WEEKLY REPORT';
    titleCell.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FF0069D9' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(1).height = 28;

    const headerCell = ws.getCell(2, 1);
    headerCell.value = 'Project Name';
    headerCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF333333' } };
    headerCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F7' } };
    headerCell.border = {
      top: { style: 'thin', color: { argb: 'FFCCCCCC' } },
      bottom: { style: 'thin', color: { argb: 'FFCCCCCC' } },
      left: { style: 'thin', color: { argb: 'FFCCCCCC' } },
      right: { style: 'thin', color: { argb: 'FFCCCCCC' } },
    };

    const dataCell = ws.getCell(3, 1);
    dataCell.value = 'RS Portal';
    dataCell.alignment = { wrapText: true, vertical: 'top' };

    const buffer = await workbook.xlsx.writeBuffer();
    const bytes = new Uint8Array(buffer);

    expect(bytes.byteLength).toBeGreaterThan(1000);
    // XLSX files are ZIP archives starting with PK magic bytes.
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });
});
