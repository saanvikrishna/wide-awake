/** Atlassian Document Format helpers. Jira Cloud REST v3 expects ADF for rich text fields. */

export interface AdfMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: AdfMark[];
  content?: AdfNode[];
}

export interface AdfDoc extends AdfNode {
  type: 'doc';
  version: 1;
  content: AdfNode[];
}

/** Convert plain text to a minimal valid ADF document. */
export function plainToAdf(text: string): AdfDoc {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const content: AdfNode[] = [];
  for (const line of lines) {
    if (line.length === 0) {
      content.push({ type: 'paragraph' });
      continue;
    }
    const nodes: AdfNode[] = [];
    if (line.length > 0) nodes.push({ type: 'text', text: line });
    content.push({ type: 'paragraph', content: nodes });
  }
  if (content.length === 0) content.push({ type: 'paragraph' });
  return { type: 'doc', version: 1, content };
}

/** Extract readable plain text from ADF (tolerant of strings and partial/unknown nodes). */
export function adfToText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n');
  if (Array.isArray(value)) return value.map(adfToText).filter(Boolean).join('\n');
  if (typeof value !== 'object') return String(value);

  const node = value as AdfNode;
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'mention') {
    const attrs = node.attrs ?? {};
    return String(attrs.text ?? attrs.displayName ?? '');
  }
  if (node.type === 'emoji') {
    const attrs = node.attrs ?? {};
    return String(attrs.text ?? attrs.shortName ?? '');
  }
  if (node.type === 'inlineCard' || node.type === 'blockCard') {
    const attrs = node.attrs ?? {};
    return String(attrs.url ?? '');
  }

  const children = Array.isArray(node.content) ? node.content : [];
  const inner = children.map(adfToText).filter((part) => part.length > 0).join('');
  if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'codeBlock') {
    return `${inner}\n`;
  }
  if (node.type === 'listItem') return `${inner}\n`;
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    return children.map((child) => `- ${adfToText(child).trim()}`).join('\n') + '\n';
  }
  return inner;
}

export function adfToPlain(value: unknown): string {
  return adfToText(value).replace(/\n{3,}/g, '\n\n').trim();
}
