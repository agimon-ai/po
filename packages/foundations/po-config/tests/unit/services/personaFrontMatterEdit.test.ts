import { describe, expect, it } from 'vitest';

import {
  editPersonaFrontMatter,
  inspectPersonaFrontMatter,
  parsePersonaFrontMatter,
} from '../../../src/services/personaFrontMatter';

const BODY = 'You are Rhea, a blunt systems architect.\n\n- Keep it small.\n';
const BLOCK = `---
# who this persona is
name: Rhea # shown in the cockpit
icon: avatar.png
role: Systems architect
mood: calm
voice:
  voice: Karen
  rate: 175
---
`;
const DOCUMENT = `${BLOCK}${BODY}`;

function edit(content: string, change: Parameters<typeof editPersonaFrontMatter>[1]): string {
  const output = editPersonaFrontMatter(content, change);
  if (output === undefined) throw new Error('expected a change');
  return output;
}

describe('editPersonaFrontMatter', () => {
  it('keeps the contact when a persona is renamed', () => {
    const output = editPersonaFrontMatter('---\nname: Kit\ncontact: kit@example.test\n---\n' + BODY, { name: 'Kit B' });
    expect(output).toBe('---\nname: Kit B\ncontact: kit@example.test\n---\n' + BODY);
  });

  it('renames a persona and keeps icon, role, unknown keys, comments and the text after the block', () => {
    // Act
    const output = edit(DOCUMENT, { name: ' Rhea Stone ' });

    // Assert
    expect(parsePersonaFrontMatter(output)).toEqual({
      frontMatter: {
        name: 'Rhea Stone',
        icon: 'avatar.png',
        role: 'Systems architect',
        voice: { voice: 'Karen', rate: 175 },
      },
      body: BODY,
    });
    expect(output).toContain('name: Rhea Stone # shown in the cockpit');
    expect(output).toContain('# who this persona is');
    expect(output).toContain('mood: calm');
    expect(output.endsWith(`---\n${BODY}`)).toBe(true);
  });

  it('replaces the voice as a whole and keeps the name', () => {
    // Act
    const output = edit(DOCUMENT, { voice: { voice: 'Samantha' } });

    // Assert
    const { frontMatter } = parsePersonaFrontMatter(output);
    expect(frontMatter?.voice).toEqual({ voice: 'Samantha' });
    expect(frontMatter?.name).toBe('Rhea');
  });

  it('writes a rate on its own', () => {
    expect(parsePersonaFrontMatter(edit(DOCUMENT, { voice: { rate: 200 } })).frontMatter?.voice).toEqual({ rate: 200 });
  });

  it('removes a field with null and an empty voice removes the voice', () => {
    expect(parsePersonaFrontMatter(edit(DOCUMENT, { name: null })).frontMatter).toEqual({
      icon: 'avatar.png',
      role: 'Systems architect',
      voice: { voice: 'Karen', rate: 175 },
    });
    expect(parsePersonaFrontMatter(edit(DOCUMENT, { voice: null })).frontMatter?.voice).toBeUndefined();
    expect(parsePersonaFrontMatter(edit(DOCUMENT, { voice: {} })).frontMatter?.voice).toBeUndefined();
  });

  it('adds a block in front of text that has none and leaves that text alone', () => {
    // Act
    const output = edit(BODY, { name: 'Rhea', voice: { voice: 'Karen', rate: 175 } });

    // Assert
    expect(output).toBe(`---\nname: Rhea\nvoice:\n  voice: Karen\n  rate: 175\n---\n${BODY}`);
    expect(parsePersonaFrontMatter(output).body).toBe(BODY);
  });

  it('adds a block to an empty profile.md', () => {
    expect(edit('', { name: 'Rhea' })).toBe('---\nname: Rhea\n---\n');
  });

  it('keeps a text that opens with a horizontal rule or other fenced text exactly as it was', () => {
    for (const body of [
      '---\nYou are Rhea.\n',
      '---\nYou are Rhea.\n---\nThen the rest.\n',
      '---\ntitle: Notes\n---\nBody.\n',
      '---\n---\nBody.\n',
    ]) {
      // Act
      const output = edit(body, { name: 'Rhea' });

      // Assert
      expect(parsePersonaFrontMatter(output)).toEqual({ frontMatter: { name: 'Rhea' }, body });
    }
  });

  it('keeps Windows line endings', () => {
    // Arrange
    const crlf = DOCUMENT.replace(/\n/gu, '\r\n');

    // Act
    const output = edit(crlf, { name: 'Rhea Stone' });

    // Assert
    expect(output.replace(/\r\n/gu, '')).not.toContain('\n');
    expect(parsePersonaFrontMatter(output).body).toBe(BODY.replace(/\n/gu, '\r\n'));
    expect(parsePersonaFrontMatter(output).frontMatter?.name).toBe('Rhea Stone');
    expect(edit(BODY.replace(/\n/gu, '\r\n'), { name: 'Rhea' }).startsWith('---\r\nname: Rhea\r\n---\r\n')).toBe(true);
  });

  it('removes the whole block when the last identity key goes', () => {
    // Arrange
    const text = '---\nname: Rhea\n---\n' + BODY;

    // Act / Assert
    expect(edit(text, { name: null })).toBe(BODY);
  });

  it('refuses to leave a block with no identity key but other keys, which would become persona text', () => {
    // Arrange
    const text = '---\nname: Rhea\nmood: calm\n---\n' + BODY;

    // Act / Assert
    expect(() => editPersonaFrontMatter(text, { name: null })).toThrow('not an identity block');
  });

  it('has nothing to do when the identity already matches or there is nothing to remove', () => {
    expect(editPersonaFrontMatter(DOCUMENT, { name: 'Rhea' })).toBeUndefined();
    expect(editPersonaFrontMatter(DOCUMENT, { voice: { voice: 'Karen', rate: 175 } })).toBeUndefined();
    expect(editPersonaFrontMatter(DOCUMENT, {})).toBeUndefined();
    expect(editPersonaFrontMatter(BODY, { name: null, voice: null })).toBeUndefined();
  });

  it('refuses a fenced block that names an identity key but cannot be read', () => {
    for (const text of [
      '---\nname: [unclosed\nrole: x\n---\n' + BODY,
      '---\nname: One\nname: Two\n---\n' + BODY,
      '---\nname: Rhea\n  bad: indent\n---\n' + BODY,
    ]) {
      expect(() => editPersonaFrontMatter(text, { name: 'Rhea Stone' }), text).toThrow('cannot be read');
    }
  });

  it('leaves a block whose only identity key is unreadable alone when nothing would change', () => {
    expect(editPersonaFrontMatter('---\nrole: 5\n---\n' + BODY, { voice: null })).toBeUndefined();
  });

  it('refuses an edit that would leave only an unreadable identity key, since it would not read back as asked', () => {
    expect(() => editPersonaFrontMatter('---\nrole: 5\nname: Rhea\n---\n' + BODY, { name: null })).toThrow(
      'without changing something else',
    );
  });

  it('only edits the name and voice, with bounds the config would accept', () => {
    for (const change of [{ role: 'x' }, { icon: 'x.png' }] as never[]) {
      expect(() => editPersonaFrontMatter(DOCUMENT, change)).toThrow('Only the name and voice');
    }
    for (const name of ['', '   ', 'a'.repeat(81), 'two\nlines']) {
      expect(() => editPersonaFrontMatter(DOCUMENT, { name }), JSON.stringify(name)).toThrow('persona name');
    }
    for (const voice of [
      { voice: '' },
      { voice: 'v'.repeat(65) },
      { rate: 79 },
      { rate: 501 },
      { rate: 150.5 },
      { rate: Number.NaN },
      { engine: 'macos-say' } as never,
    ]) {
      expect(() => editPersonaFrontMatter(DOCUMENT, { voice }), JSON.stringify(voice)).toThrow('persona voice');
    }
  });

  it('writes a name that looks like another YAML type as text', () => {
    for (const name of ['123', 'true', 'null', 'a: b', '# not a comment', '- item']) {
      expect(parsePersonaFrontMatter(edit(DOCUMENT, { name })).frontMatter?.name, name).toBe(name);
      expect(parsePersonaFrontMatter(edit(BODY, { name })).frontMatter?.name, name).toBe(name);
    }
  });
});

describe('inspectPersonaFrontMatter', () => {
  it('distinguishes valid, absent, and malformed identity blocks', () => {
    expect(inspectPersonaFrontMatter(DOCUMENT)).toEqual({
      status: 'valid',
      frontMatter: {
        name: 'Rhea',
        icon: 'avatar.png',
        role: 'Systems architect',
        voice: { voice: 'Karen', rate: 175 },
      },
    });
    expect(inspectPersonaFrontMatter(BODY)).toEqual({ status: 'absent' });
    expect(inspectPersonaFrontMatter('---\ntitle: Notes\n---\nBody.\n')).toEqual({ status: 'absent' });
    expect(inspectPersonaFrontMatter('---\nHorizontal rule only.\n')).toEqual({ status: 'absent' });
    for (const malformed of [
      '---\nname: [unclosed\n---\nBody.\n',
      '---\nname: One\nname: Two\n---\nBody.\n',
      '---\nname: 123\n---\nBody.\n',
      '---\nicon: \n---\nBody.\n',
      '---\nvoice: bad\n---\nBody.\n',
      '---\nname: Unclosed\nBody.\n',
    ]) {
      expect(inspectPersonaFrontMatter(malformed), malformed).toEqual({ status: 'malformed' });
    }
  });
});
