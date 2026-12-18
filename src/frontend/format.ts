/** Small display formatting helpers shared by the frontend components. */

export function formatDateTime(iso: string | undefined | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function formatPercent(value: number | null): string {
  if (value === null || Number.isNaN(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

export function cleanPracticeSummary(summary: string): string {
  return summary.replace(/^\[Practice\]\s*/i, '').trim() || summary;
}

const PRACTICE_BOILERPLATE = [
  /^this is a fictional practice request\b/i,
  /^please approve or reject this request using the normal jira approval step\.?$/i,
];

// Detail lines are shown in the request fields panel, so the description view leaves them out.
const LABELLED_DETAIL_LINE = /^(supplier|invoice(?:\s*(?:number|no\.?))?|start\s+date|end\s+date)\s*:/i;

/**
 * Turns a practice request description into compact display blocks: the fictional boilerplate and
 * the labelled detail lines (already shown as fields) are dropped.
 */
export function practiceDescriptionBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length > 0) {
      blocks.push(current.join(' '));
      current = [];
    }
  };
  for (const raw of (text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (PRACTICE_BOILERPLATE.some((pattern) => pattern.test(line)) || LABELLED_DETAIL_LINE.test(line)) continue;
    current.push(line);
  }
  flush();
  return blocks;
}

export function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : plural ?? `${singular}s`}`;
}

export function listText(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
