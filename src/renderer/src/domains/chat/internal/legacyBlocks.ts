/* chat: the data of the legacy 'invoices' result block */
/* Row 57 part 2: the first run no longer seeds the demo sessions (the seed
   and demo.ts are gone). The rows of the old 'invoices' result block stay
   here only so a session saved by an older version (an existing profile
   keeps whatever sessions it has) still renders and exports as before. */
export const INVOICES = [
  { nr: 'FAC-2026-0714', furnizor: 'Office Supplies SRL', data: '03.07.2026', suma: '4,210.00', tone: 'ok', statusText: 'Paid' },
  { nr: 'FAC-2026-0731', furnizor: 'PrintHouse SA', data: '07.07.2026', suma: '1,890.50', tone: 'warn', statusText: 'Processing' },
  { nr: 'FAC-2026-0802', furnizor: 'IT Partners SRL', data: '21.08.2026', suma: '6,300.00', tone: 'bad', statusText: 'Overdue' },
  { nr: 'FAC-2026-0857', furnizor: 'Office Supplies SRL', data: '02.09.2026', suma: '2,145.90', tone: 'ok', statusText: 'Paid' },
  { nr: 'FAC-2026-0903', furnizor: 'Logistics Plus', data: '15.09.2026', suma: '980.00', tone: 'bad', statusText: 'Undeclared amount' },
  { nr: 'FAC-2026-0940', furnizor: 'PrintHouse SA', data: '29.09.2026', suma: '3,470.00', tone: 'warn', statusText: 'Processing' },
]
