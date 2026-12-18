/** Fictional practice queue. Every item is clearly labelled and uses the same template. */

import { formatDateHuman } from './details';
import { formatMoney } from './money';
import type { PracticeItemData } from './types';

export const PRACTICE_BATCH_SIZE = 8;

export const PRACTICE_ITEMS: PracticeItemData[] = [
  {
    id: 'chairs',
    title: 'Office chairs for the Bristol studio',
    context: 'Six ergonomic chairs for the Bristol studio so the design team has proper seating.',
    supplier: 'Harbourside Furniture',
    invoice: 'HF-2041',
    startDate: '2027-01-12',
    endDate: '2027-01-26',
    amount: 1680,
    currency: 'GBP',
  },
  {
    id: 'batteries',
    title: 'Replacement laptop batteries',
    context: 'Ten replacement batteries for the field team laptops.',
    supplier: 'Kiln Technology',
    invoice: 'KT-7731',
    startDate: '2027-02-02',
    endDate: '2027-02-09',
    amount: 940,
    currency: 'GBP',
  },
  {
    id: 'first-aid',
    title: 'Team first-aid restock',
    context: 'Restocking first-aid kits for the Leeds and Bristol offices.',
    supplier: 'Maple Safety Supplies',
    invoice: 'MS-1180',
    startDate: '2027-01-20',
    endDate: '2027-01-27',
    amount: 315,
    currency: 'GBP',
  },
  {
    id: 'handbooks',
    title: 'Print and bind handbooks',
    context: 'Printing and binding forty onboarding handbooks for new starters.',
    supplier: 'Quill & Press',
    invoice: 'QP-5520',
    startDate: '2027-03-01',
    endDate: '2027-03-08',
    amount: 720,
    currency: 'GBP',
  },
  {
    id: 'hotspots',
    title: 'Mobile hotspots for site visits',
    context: 'Five mobile hotspots and a year of data for site visits.',
    supplier: 'Kiln Technology',
    invoice: 'KT-7742',
    startDate: '2027-02-10',
    endDate: '2027-02-17',
    amount: 1250,
    currency: 'GBP',
  },
  {
    id: 'badges',
    title: 'Visitor badges and lanyards',
    context: 'Replacement visitor badges and lanyards for the front desk.',
    supplier: 'Maple Safety Supplies',
    invoice: 'MS-1193',
    startDate: '2027-02-22',
    endDate: '2027-02-25',
    amount: 460,
    currency: 'GBP',
  },
  {
    id: 'desks',
    title: 'Standing desk converters',
    context: 'Four standing desk converters for the shared hot-desking area.',
    supplier: 'Harbourside Furniture',
    invoice: 'HF-2058',
    startDate: '2027-03-05',
    endDate: '2027-03-19',
    amount: 2240,
    currency: 'GBP',
  },
  {
    id: 'coffee',
    title: 'Coffee beans for the Leeds office',
    context: 'Three months of coffee beans for the Leeds office kitchen.',
    supplier: 'North Star Roasters',
    invoice: 'NS-0904',
    startDate: '2027-01-15',
    endDate: '2027-01-22',
    amount: 288,
    currency: 'GBP',
  },
];

export const PRACTICE_FICTIONAL_NOTICE =
  'This is a fictional practice request. No real money, supplier or invoice is involved.';

export function practiceSummary(item: PracticeItemData): string {
  return `[Practice] ${item.title}`;
}

export function practiceDescription(item: PracticeItemData): string {
  return [
    PRACTICE_FICTIONAL_NOTICE,
    '',
    item.context,
    '',
    `Supplier: ${item.supplier}`,
    `Invoice number: ${item.invoice}`,
    `Start date: ${item.startDate}`,
    `End date: ${item.endDate}`,
    '',
    `Total: ${formatMoney(item.amount, item.currency)}. Work runs ${formatDateHuman(item.startDate)} to ${formatDateHuman(item.endDate)}.`,
    '',
    'Please approve or reject this request using the normal Jira approval step.',
  ].join('\n');
}
