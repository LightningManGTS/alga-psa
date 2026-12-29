const FIXTURE_STAT_TIME = '2026-12-01T00:00:00Z';

export const companies = ['A', 'B', 'C', 'D'].map((suffix, index) => ({
  Id: `00000000-0000-4000-8000-00000000000${index + 1}`,
  Name: `Fixture ${suffix}`,
  StorageLimit: 0,
  LicenseSettings: 0,
  DefaultLicense: -1,
  AllowedLicenses: [],
}));

const hosts = Array.from({ length: 25 }, (_, index) => {
  const number = index + 1;
  const hid = `00000000-0000-4000-800a-${String(number).padStart(12, '0')}`;
  const computerName = `H${String(number).padStart(2, '0')}`;
  const osName = [17, 24].includes(number) ? 'macOS'
    : [18, 25].includes(number) ? 'Linux'
      : [9, 10].includes(number) ? 'Windows Server' : 'Windows';
  const info = {
    computerName,
    osName,
    serialNumber: `fixture-serial-${number}`,
    model: `Fixture ${osName} Host`,
  };
  return {
    info,
    report: {
      id: number,
      time: FIXTURE_STAT_TIME,
      header: { hid: `{${hid.toUpperCase()}}`, computerName },
      data: [info],
    },
    hid,
  };
});

export const fleetReports = hosts.map(({ report }) => report);
export const flatFleetReports = hosts.map(({ info }) => info);

export const windowsComputers = [
  ...hosts.slice(0, 10).map(({ hid }) => ({ ComputerHID: hid, CompanyName: companies[0].Name })),
  ...hosts.slice(10, 16).map(({ hid }) => ({ ComputerHID: hid, CompanyName: companies[1].Name })),
  ...hosts.slice(18, 21).map(({ hid }) => ({ ComputerHID: hid, CompanyName: companies[2].Name })),
  ...hosts.slice(21, 23).map(({ hid }) => ({ ComputerHID: hid, CompanyName: companies[3].Name })),
];

export const licenses = Array.from({ length: 45 }, (_, index) => {
  const number = index + 1;
  const isTrial = number > 40;
  const isTaken = number <= 36 || isTrial;
  return {
    ID: `L${String(number).padStart(2, '0')}`,
    Number: number,
    LicenseType: 'FixtureSeat',
    IsTrial: isTrial,
    IsTaken: isTaken,
    UserID: isTaken ? (number <= 20 || isTrial ? 'fixture-user-a' : 'fixture-user-b') : '',
  };
});
