function findCharacterName(lines: string[]): { index: number; prefix: string; name: string } | null | undefined {
  let found: { index: number; prefix: string; name: string } | undefined;
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index]!;
    const marker = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      const delimiter = marker[1]!;
      if (!fence) fence = delimiter;
      else if (delimiter.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const declaration = /^([ ]{0,3}(?:[-*][ \t]+)?(?:角色名(?:称|稱)?|Character name)[ \t]*[:：][ \t]*)(.*)$/iu.exec(line);
    if (!declaration) continue;
    const name = declaration[2]!.trim();
    if (found || !isCharacterName(name)) return null;
    found = { index, prefix: declaration[1]!, name };
  }
  return found;
}

function isCharacterName(name: string): boolean {
  return [...name].length <= 40 && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .·_’'-]*$/u.test(name);
}

export function readCompanionCharacterName(soul: string): string | undefined {
  return findCharacterName(soul.split(/(\r?\n)/))?.name;
}

/** Preserve the surrounding Markdown, including examples inside fenced blocks. */
export function withCompanionCharacterName(soul: string, requestedName: string): string {
  const name = requestedName.trim();
  if (!isCharacterName(name)) throw new Error('Invalid character name');
  const lines = soul.split(/(\r?\n)/);
  const existing = findCharacterName(lines);
  if (existing === null) throw new Error('Conflicting or invalid character name declarations');
  if (!existing) return `Character name: ${name}${soul ? (lines[1] ?? '\n') + soul : ''}`;
  if (existing.name === name) return soul;
  const trailingSpace = lines[existing.index]!.match(/[ \t]*$/)?.[0] ?? '';
  lines[existing.index] = existing.prefix + name + trailingSpace;
  return lines.join('');
}
