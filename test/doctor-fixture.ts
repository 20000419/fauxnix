import { collectDoctorReport, type DoctorOptions } from '../src/doctor.js';

// Harness fixtures exercise config discovery and the real MCP module, not
// the machine's 15s policy probe. The Windows CLI smoke still runs that probe.
export function fixtureDoctorReport(opts: Omit<DoctorOptions, 'powerShellHost'>) {
  return collectDoctorReport({
    ...opts,
    powerShellHost: { languageMode: 'FullLanguage', executionPolicy: 'RemoteSigned' },
  });
}
