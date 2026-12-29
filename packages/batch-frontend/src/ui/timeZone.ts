export const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "GMT+7" at that moment, so a clock change between now and the lesson is not hidden. */
export function zoneOffset(timeZone: string, at: Date) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, timeZoneName: 'shortOffset' })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')!.value;
}
