/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'files',
  labelKey: 'spreadsheet.guides.spreadsheets',
  label: 'Spreadsheets',
  guides: [
    {
      id: 'about',
      questionKey: 'spreadsheet.guides.whatCanIDoWithASpreadsheet',
      question: 'What can I do with a spreadsheet?',
      order: 0,
      answerKey: 'spreadsheet.help.about.answer',
      answer:
        'Open any .xlsx file in Author to edit cells and formulas, add sheets, and insert or delete rows and columns.\nProtected sheets stay read-only.',
      keywords: ['xlsx', 'excel', 'csv', 'sheets', 'formulas', 'tables'],
    },
    {
      id: 'usage',
      questionKey: 'spreadsheet.guides.howDoISaveSpreadsheetEdits',
      question: 'How do I save spreadsheet edits?',
      order: 1,
      answerKey: 'spreadsheet.help.usage.answer',
      answer:
        'Edits to workspace spreadsheets save back to the file; Po asks first if saving could simplify advanced Excel formatting.\nFor read-only session artifacts, choose Download copy to keep your changes.',
      keywords: ['xlsx', 'excel', 'workbook', 'save', 'download'],
    },
  ],
} as const;
