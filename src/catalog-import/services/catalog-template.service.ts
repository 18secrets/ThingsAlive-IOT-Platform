import { Injectable } from '@nestjs/common';
import { Workbook, Worksheet } from 'exceljs';
import { ALL_SHEETS, ColumnRule, KNOWN_ENUMS, META_SHEET, TEMPLATE_VERSION } from '../template-schema';

/**
 * Builds the workbook whoever writes the library content fills in (task QIMP1).
 *
 * Every sheet the parser reads, with the exact headers it checks for, one filled
 * example row so the shape is never guessed, and an `_enums` sheet listing every fixed
 * vocabulary this importer knows about — so the file is self-explaining without a
 * separate document.
 */
@Injectable()
export class CatalogTemplateService {
  async build(now: Date = new Date()): Promise<Buffer> {
    const workbook = new Workbook();

    for (const schema of ALL_SHEETS) {
      const sheet = workbook.addWorksheet(schema.sheet);
      sheet.columns = schema.columns.map((c) => ({ header: c.name, key: c.name, width: 24 }));

      schema.columns.forEach((c, i) => { if (c.rule) applyRule(sheet, i + 1, c.rule); });

      const example = { ...schema.example };
      if (schema.sheet === META_SHEET.sheet) {
        example.template_version = TEMPLATE_VERSION;
        example.generated_at = now.toISOString();
      }
      sheet.addRow(example);
    }

    const enumSheet = workbook.addWorksheet('_enums');
    enumSheet.columns = [
      { header: 'field', key: 'field', width: 32 },
      { header: 'allowed_values', key: 'allowed_values', width: 60 },
    ];
    for (const e of KNOWN_ENUMS) {
      enumSheet.addRow({ field: e.field, allowed_values: e.values.join(', ') });
    }

    // exceljs's own typings shadow the global `Buffer` with a legacy, non-generic
    // definition incompatible with @types/node's — a known mismatch between the two
    // packages, not a real type error. The cast is the boundary; everything on our
    // side of it is a real Node Buffer.
    return (await workbook.xlsx.writeBuffer()) as unknown as Buffer;
  }
}

/** Rows the rule covers below the header: far past any sheet's real length. */
export const RULE_ROWS = 1000;

/**
 * A column's rule in the workbook: a note on its header (hover), a prompt on its cells
 * (select), and for a number column Excel's own check, which stops a wrong value as it is
 * typed. The slug has no Excel check: Excel has no pattern test short of fragile formulas,
 * so it is said, and the importer refuses it.
 */
function applyRule(sheet: Worksheet, col: number, rule: ColumnRule): void {
  sheet.getRow(1).getCell(col).note = rule.text;
  const letter = sheet.getColumn(col).letter;
  const shared = {
    allowBlank: true, showInputMessage: true, promptTitle: 'Rule', prompt: rule.text,
    showErrorMessage: !!rule.excel, errorStyle: 'stop', errorTitle: 'Not accepted', error: rule.text,
  };
  const check = rule.excel === 'wholeAbove0'
    ? { type: 'whole', operator: 'greaterThan', formulae: [0] }
    : rule.excel === 'number'
      ? { type: 'decimal', operator: 'between', formulae: [-1e15, 1e15] }
      // Prompt only: any text passes Excel; the importer judges it.
      : { type: 'textLength', operator: 'greaterThanOrEqual', formulae: [0] };
  // A range in one entry, not one per cell: exceljs types only the per-cell form, though
  // its writer takes a range address the same way (doc/data-validations.js).
  (sheet as unknown as { dataValidations: { add(address: string, v: object): void } })
    .dataValidations.add(`${letter}2:${letter}${RULE_ROWS + 1}`, { ...check, ...shared });
}
