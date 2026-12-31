import { deviceZone, zoneOffset } from './timeZone';

/** "Asia/Ho_Chi_Minh" → "Ho Chi Minh" */
const zoneCity = (zone: string) => zone.slice(zone.indexOf('/') + 1).replaceAll('_', ' ');

let groups: [region: string, zones: { zone: string; label: string }[]][] | undefined;
function zoneGroups() {
  if (groups) return groups;
  const now = new Date();
  const regions = new Map<string, { zone: string; label: string }[]>();
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    const region = zone.includes('/') ? zone.slice(0, zone.indexOf('/')) : 'UTC';
    const label = `${zoneCity(zone)} (${zoneOffset(zone, now)})`;
    regions.set(region, [...(regions.get(region) ?? []), { zone, label }]);
  }
  groups = [...regions];
  return groups;
}

/** An empty value follows the device. */
export function TimeZoneSelect({
  en,
  value,
  onChange,
  emptyLabel,
}: {
  en: boolean;
  value: string;
  onChange: (zone: string) => void;
  emptyLabel?: string;
}) {
  const device = deviceZone();
  return (
    <select value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">
        {emptyLabel ??
          `${en ? 'Device time' : 'Время устройства'}: ${zoneCity(device)} (${zoneOffset(device, new Date())})`}
      </option>
      {emptyLabel && <option value="UTC">UTC</option>}
      {value &&
        value !== 'UTC' &&
        !zoneGroups().some(([, zones]) => zones.some(({ zone }) => zone === value)) && (
          <option value={value}>{value}</option>
        )}
      {zoneGroups().map(([region, zones]) => (
        <optgroup key={region} label={region}>
          {zones.map(({ zone, label }) => (
            <option key={zone} value={zone}>
              {label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
