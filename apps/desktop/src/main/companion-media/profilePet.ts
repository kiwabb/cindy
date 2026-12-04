/** Read a single explicit fictional pet declaration from the active SOUL. */
export function readCompanionProfilePet(soul: string): string | undefined {
  const declarations = Array.from(
    soul.matchAll(/^[ \t]*(?:[-*][ \t]+)?(?:Pet|宠物|寵物)[ \t]*[:：][ \t]*([^\r\n]*)/gim),
    match => match[1]!.trim(),
  );
  if (declarations.length !== 1) return;
  const pet = declarations[0]!;
  if (!pet || [...pet].length > 120 || /[\x00-\x1f\x7f]/.test(pet) ||
      /^(?:无|無|没有|沒有|none|no pets?)[。.]?$/i.test(pet)) return;
  return pet;
}
