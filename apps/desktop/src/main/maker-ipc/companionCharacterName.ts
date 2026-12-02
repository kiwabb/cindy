const characterLabels = /^(?:角色名(?:称|稱)?|Character name)$/iu;
const addresseeLabels = /^(?:收信人|收件人|Addressee|User name)$/iu;

function findNameDeclaration(lines: string[], labels: RegExp, validate = isCharacterName): { index: number; prefix: string; name: string } | null | undefined {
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
    const declaration = /^([ ]{0,3}(?:[-*][ \t]+)?([^ \t:：][^:：]*)[:：][ \t]*)(.*)$/u.exec(line);
    if (!declaration || !labels.test(declaration[2]!.trim())) continue;
    const name = declaration[3]!.trim();
    if (found || !validate(name)) return null;
    found = { index, prefix: declaration[1]!, name };
  }
  return found;
}

function isCharacterName(name: string): boolean {
  return [...name].length <= 40 && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .·_’'-]*$/u.test(name);
}

export function readCompanionCharacterName(soul: string): string | undefined {
  return findNameDeclaration(soul.split(/(\r?\n)/), characterLabels)?.name;
}

export function readCompanionLetterAddressee(userContext: string): string | undefined {
  return findNameDeclaration(userContext.split(/(\r?\n)/), addresseeLabels)?.name;
}

/** An explicit profile setting, independent of a generated daily plan. */
export function readCompanionCharacterTimezone(soul: string): string | undefined {
  return findNameDeclaration(soul.split(/(\r?\n)/), /^(?:时区|時區|Timezone|Time zone)$/iu,
    value => /^(?:UTC|[a-z][a-z_+-]*(?:\/[a-z0-9_+-]+)+)$/iu.test(value) && value.length <= 80)?.name;
}

/** Preserve the surrounding Markdown, including examples inside fenced blocks. */
export function withCompanionCharacterName(soul: string, requestedName: string): string {
  const name = requestedName.trim();
  if (!isCharacterName(name)) throw new Error('Invalid character name');
  const lines = soul.split(/(\r?\n)/);
  const existing = findNameDeclaration(lines, characterLabels);
  if (existing === null) throw new Error('Conflicting or invalid character name declarations');
  if (!existing) return `Character name: ${name}${soul ? (lines[1] ?? '\n') + soul : ''}`;
  if (existing.name === name) return soul;
  const trailingSpace = lines[existing.index]!.match(/[ \t]*$/)?.[0] ?? '';
  lines[existing.index] = existing.prefix + name + trailingSpace;
  return lines.join('');
}
