import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { Msp360EmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const msp360Emulator: EmulatorPackage<Msp360EmulatorCore> = {
  id: 'msp360',
  displayName: 'MSP360',
  defaultPort: 4160,
  createCore: (env) => new Msp360EmulatorCore(env),
  register,
  wire,
};

export default msp360Emulator;
export { msp360Emulator as emulator };
export { MSP360_FIXTURE_CREDENTIALS } from './core';
