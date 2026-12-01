/**
 * Preserve optional fictional details after the existing generator validates
 * a full-day plan. Caller owns the SOUL, date, timezone and publication checks.
 * Never derive wardrobe or location when the generated slot omits them.
 */
export function addOptionalScheduleDetails(raw, validated) {
  if (!Array.isArray(raw) || !Array.isArray(validated) || raw.length !== validated.length) throw new Error('日程槽位不匹配');
  return validated.map((slot, index) => {
    const original = raw[index];
    if (!original || typeof original !== 'object' || Array.isArray(original) ||
        !slot || typeof slot !== 'object' || original.start !== slot.start || original.end !== slot.end) throw new Error('日程槽位不匹配');
    const { outfit: _outfit, location: _location, ...safe } = slot;
    for (const field of ['outfit', 'location']) {
      const value = original[field];
      if (value === undefined) continue;
      if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value) || !value.trim() || value.trim().length > 120) throw new Error(`日程 ${field} 无效`);
      safe[field] = value.trim();
    }
    return safe;
  });
}
