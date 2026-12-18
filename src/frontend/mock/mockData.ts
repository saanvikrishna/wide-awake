/**
 * Seed data for the browser demo mode.
 *
 * The demo project starts with three approved historical requests and two open requests,
 * plus no Wide Awake custom fields yet, so the setup wizard can create and map them.
 */

import { plainToAdf } from '@core/adf';
import { formatDateHuman } from '@core/details';
import type { JiraField, JiraIssue, JiraStatus } from '@core/jira';
import { formatMoney } from '@core/money';

export const WORKFLOW = {
  projectId: '10001',
  projectKey: 'WA',
  projectName: 'Wide Awake Demo',
  adminAccountId: 'mock-admin-account',
  approveTransition: 'Approve',
  rejectTransition: 'Reject',
  reopenTransition: 'Reopen',
} as const;

export interface MockActor {
  accountId: string;
  name: string;
  role: string;
  isAdmin: boolean;
}

export const MOCK_ACTORS: MockActor[] = [
  { accountId: 'mock-admin-account', name: 'Priya Shah', role: 'Project admin', isAdmin: true },
  { accountId: 'mock-approver-marcus', name: 'Marcus Lee', role: 'Approver', isAdmin: false },
  { accountId: 'mock-approver-sofia', name: 'Sofia Alvarez', role: 'Approver', isAdmin: false },
];

/** Only non-Wide-Awake custom fields exist at the start, so setup creates the five it needs. */
export const MOCK_FIELDS: JiraField[] = [
  {
    id: 'customfield_20001',
    name: 'Cost centre',
    custom: true,
    orderable: true,
    navigable: true,
    searchable: true,
    schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select', customId: 20001 },
  },
  {
    id: 'customfield_20002',
    name: 'Delivery lead',
    custom: true,
    orderable: true,
    navigable: true,
    searchable: true,
    schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield', customId: 20002 },
  },
];

export function mockStatus(name: string): JiraStatus {
  if (name === 'Approved') return { id: '3', name: 'Approved', statusCategory: { key: 'done', name: 'Done' } };
  if (name === 'Rejected') return { id: '4', name: 'Rejected', statusCategory: { key: 'done', name: 'Done' } };
  return { id: '1', name: 'Open', statusCategory: { key: 'new', name: 'To Do' } };
}

interface SeedSpec {
  key: string;
  id: string;
  summary: string;
  status: 'Approved' | 'Open';
  context: string;
  supplier: string;
  invoice: string;
  startDate: string;
  endDate: string;
  amount: number;
  labels: string[];
  created: string;
  updated: string;
}

const SEEDS: SeedSpec[] = [
  {
    key: 'WA-101',
    id: '10101',
    summary: 'Replacement monitors for Studio 2',
    status: 'Approved',
    context: 'Four 27-inch monitors to replace the failing screens in Studio 2.',
    supplier: 'Kiln Technology',
    invoice: 'KT-7701',
    startDate: '2026-12-01',
    endDate: '2026-12-12',
    amount: 2400,
    labels: ['facilities'],
    created: '2026-11-03T09:30:00.000Z',
    updated: '2026-11-05T14:10:00.000Z',
  },
  {
    key: 'WA-102',
    id: '10102',
    summary: 'Design software licences (annual)',
    status: 'Approved',
    context: 'Annual licences for the product design team.',
    supplier: 'Harbourside Software',
    invoice: 'HS-4410',
    startDate: '2026-12-15',
    endDate: '2027-12-14',
    amount: 3600,
    labels: ['software'],
    created: '2026-11-10T10:05:00.000Z',
    updated: '2026-11-12T11:40:00.000Z',
  },
  {
    key: 'WA-103',
    id: '10103',
    summary: 'Bristol studio lighting',
    status: 'Approved',
    context: 'Ceiling panel lights for the Bristol studio.',
    supplier: 'Kiln Technology',
    invoice: 'KT-7715',
    startDate: '2027-01-08',
    endDate: '2027-01-19',
    amount: 1250,
    labels: ['facilities'],
    created: '2026-11-18T15:20:00.000Z',
    updated: '2026-11-20T09:00:00.000Z',
  },
  {
    key: 'WA-104',
    id: '10104',
    summary: 'Team offsite catering deposit',
    status: 'Open',
    context: 'Deposit for catering at the February team offsite in Leeds.',
    supplier: 'Maple Catering',
    invoice: 'MC-3301',
    startDate: '2027-02-01',
    endDate: '2027-02-15',
    amount: 1150,
    labels: ['events'],
    created: '2026-12-09T09:15:00.000Z',
    updated: '2026-12-10T08:30:00.000Z',
  },
  {
    key: 'WA-105',
    id: '10105',
    summary: 'Replacement laptops for new starters',
    status: 'Open',
    context: 'Three laptops for the January starters in the consulting team.',
    supplier: 'Kiln Technology',
    invoice: 'KT-7720',
    startDate: '2027-01-18',
    endDate: '2027-01-29',
    amount: 4200,
    labels: ['it'],
    created: '2026-12-14T13:00:00.000Z',
    updated: '2026-12-15T16:45:00.000Z',
  },
];

export function mockRequestDescription(spec: {
  context: string;
  supplier: string;
  invoice: string;
  startDate: string;
  endDate: string;
  amount: number;
}): string {
  return [
    spec.context,
    '',
    `Supplier: ${spec.supplier}`,
    `Invoice number: ${spec.invoice}`,
    `Start date: ${spec.startDate}`,
    `End date: ${spec.endDate}`,
    '',
    `Total: ${formatMoney(spec.amount, 'GBP')}. Work runs ${formatDateHuman(spec.startDate)} to ${formatDateHuman(spec.endDate)}.`,
    'Please approve or reject this request using the normal Jira approval step.',
  ].join('\n');
}

export const MOCK_SEED_ISSUES: JiraIssue[] = SEEDS.map((spec) => ({
  id: spec.id,
  key: spec.key,
  fields: {
    project: { id: WORKFLOW.projectId, key: WORKFLOW.projectKey, name: WORKFLOW.projectName },
    summary: spec.summary,
    description: plainToAdf(mockRequestDescription(spec)),
    issuetype: { id: '10001', name: 'Purchase request' },
    status: mockStatus(spec.status),
    labels: spec.labels,
    reporter: { accountId: WORKFLOW.adminAccountId },
    creator: { accountId: WORKFLOW.adminAccountId },
    priority: { id: '3', name: 'Medium' },
    created: spec.created,
    updated: spec.updated,
  },
}));
