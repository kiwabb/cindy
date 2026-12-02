const characterLabels = /^(?:角色名(?:称|稱)?|Character name)$/iu;
const conversationStyleLabels = /^(?:对话风格|對話風格|Conversation style)$/iu;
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
export function readCompanionProfileTimezone(profile: string): string | undefined {
  return findNameDeclaration(profile.split(/(\r?\n)/), /^(?:时区|時區|Timezone|Time zone)$/iu,
    value => /^(?:UTC|[a-z][a-z_+-]*(?:\/[a-z0-9_+-]+)+)$/iu.test(value) && value.length <= 80)?.name;
}

export function readCompanionFirstChatDate(profile: string): string | undefined {
  return findNameDeclaration(profile.split(/(\r?\n)/), /^(?:首次对话日期|首次對話日期|First chat date)$/iu,
    value => /^\d{4}-\d{2}-\d{2}$/.test(value))?.name;
}

/** The regular timezone declaration is usable on demand without this opt-in. */
export function readCompanionOwnerClockTimezone(userContext: string): string | undefined {
  const setting = findNameDeclaration(userContext.split(/(\r?\n)/), /^(?:对话时钟|對話時鐘|Share local clock)$/iu,
    value => /^(?:开启|開啟|关闭|關閉|on|off)$/iu.test(value));
  if (setting && /^(?:开启|開啟|on)$/iu.test(setting.name)) return readCompanionProfileTimezone(userContext);
  return undefined;
}

export function readCompanionRelationshipBaseline(profile: string): string | undefined {
  return findNameDeclaration(profile.split(/(\r?\n)/), /^(?:关系基线|關係基線|Relationship baseline)$/iu,
    value => value.length > 0 && value.length <= 512)?.name;
}

export function readCompanionRelationshipToneBaseline(profile: string): string | undefined {
  const setting = findNameDeclaration(profile.split(/(\r?\n)/), /^(?:对话关系语气|對話關係語氣|Use relationship tone)$/iu,
    value => /^(?:开启|開啟|on)$/iu.test(value));
  return setting ? readCompanionRelationshipBaseline(profile) : undefined;
}

export function readCompanionMilestoneStart(userContext: string): string | undefined {
  const setting = findNameDeclaration(userContext.split(/(\r?\n)/),
    /^(?:对话里程碑|對話里程碑|Share relationship milestones)$/iu,
    value => /^(?:开启|開啟|关闭|關閉|on|off)$/iu.test(value));
  if (setting && /^(?:开启|開啟|on)$/iu.test(setting.name)) return readCompanionFirstChatDate(userContext);
  return undefined;
}

export function withCompanionCharacterName(soul: string, requestedName: string): string {
  return withProfileDeclaration(soul, requestedName, characterLabels, 'Character name', isCharacterName);
}

function isConversationStyle(value: string): boolean {
  return value.length > 0 && [...value].length <= 300 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

export function hasCompanionConversationStyle(soul: string): boolean {
  return Boolean(findNameDeclaration(soul.split(/(\r?\n)/), conversationStyleLabels, isConversationStyle));
}

export function withCompanionConversationStyle(soul: string, style: string | null): string {
  return withProfileDeclaration(soul, style, conversationStyleLabels, 'Conversation style', isConversationStyle);
}

/** Preserve the surrounding Markdown, including examples inside fenced blocks. */
function withProfileDeclaration(soul: string, requested: string | null, labels: RegExp, label: string,
  validate: (value: string) => boolean): string {
  const value = requested === null ? null : requested.trim();
  if (value !== null && !validate(value)) throw new Error('Invalid profile declaration');
  const lines = soul.split(/(\r?\n)/);
  const existing = findNameDeclaration(lines, labels, validate);
  if (existing === null) throw new Error('Conflicting or invalid profile declarations');
  if (value === null) {
    if (!existing) return soul;
    if (existing.index === lines.length - 1 && existing.index > 0) lines.splice(existing.index - 1, 2);
    else lines.splice(existing.index, 2);
    return lines.join('');
  }
  if (!existing) return `${label}: ${value}${soul ? (lines[1] ?? '\n') + soul : ''}`;
  if (existing.name === value) return soul;
  const trailingSpace = lines[existing.index]!.match(/[ \t]*$/)?.[0] ?? '';
  lines[existing.index] = existing.prefix + value + trailingSpace;
  return lines.join('');
}
