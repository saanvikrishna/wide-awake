import { describe, expect, it } from 'vitest';
import { adfToPlain, adfToText, plainToAdf } from '@core/adf';

describe('plainToAdf', () => {
  it('builds a minimal valid document with one paragraph per line', () => {
    expect(plainToAdf('Hello\nWorld')).toEqual({
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'World' }] },
      ],
    });
  });

  it('keeps blank lines as empty paragraphs', () => {
    const doc = plainToAdf('A\n\nB');
    expect(doc.content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'A' }] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'B' }] },
    ]);
  });

  it('normalises CRLF and handles empty input', () => {
    expect(adfToPlain(plainToAdf('A\r\nB'))).toBe('A\nB');
    expect(plainToAdf('')).toEqual({ type: 'doc', version: 1, content: [{ type: 'paragraph' }] });
    expect(adfToPlain(plainToAdf(''))).toBe('');
    expect(plainToAdf(undefined as unknown as string).content).toHaveLength(1);
  });
});

describe('adfToText / adfToPlain', () => {
  it('returns plain strings and normalises line endings', () => {
    expect(adfToText('a\r\nb')).toBe('a\nb');
    expect(adfToPlain(null)).toBe('');
    expect(adfToPlain(undefined)).toBe('');
    expect(adfToPlain(42)).toBe('42');
  });

  it('walks common node types', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', content: [{ type: 'text', text: 'Title' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Hello ' }, { type: 'mention', attrs: { text: '@Sam' } }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Line' }, { type: 'hardBreak' }, { type: 'text', text: 'two' }] },
        { type: 'bulletList', content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }] },
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Two' }] }] },
        ] },
        { type: 'paragraph', content: [{ type: 'emoji', attrs: { shortName: ':wave:' } }, { type: 'inlineCard', attrs: { url: 'https://example.test' } }] },
      ],
    };
    const text = adfToText(doc);
    expect(text).toContain('Title\n');
    expect(text).toContain('Hello @Sam');
    expect(text).toContain('Line\ntwo');
    expect(text).toContain('- One\n- Two');
    expect(text).toContain(':wave:https://example.test');
  });

  it('joins array content with newlines', () => {
    expect(adfToText(['a', 'b'])).toBe('a\nb');
  });

  it('collapses excessive blank lines and trims', () => {
    const doc = {
      type: 'doc',
      v: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'A' }] },
        { type: 'paragraph' },
        { type: 'paragraph' },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: 'B' }] },
      ],
    };
    expect(adfToPlain(doc)).toBe('A\n\nB');
  });

  it('round-trips realistic request text', () => {
    const text = [
      'Purchase for the team.',
      '',
      'Supplier: Kiln Technology',
      'Invoice number: KT-7701',
      'Start date: 2027-01-12',
      'End date: 2027-01-26',
      '',
      'Total: £1,680. Work runs 12 Jan 2027 to 26 Jan 2027.',
      '',
      'Please approve or reject this request using the normal Jira approval step.',
    ].join('\n');
    expect(adfToPlain(plainToAdf(text))).toBe(text);
  });
});
