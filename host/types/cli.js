import { install } from './install.js';
import { loadTypes } from './registry.js';

const [command, directory, ...inputs] = process.argv.slice(2);
try {
  let receipt;
  if (command === 'install' && directory && inputs.length > 0 && inputs.length % 2 === 0) {
    const pairs = [];
    for (let i = 0; i < inputs.length; i += 2) pairs.push([inputs[i], inputs[i + 1]]);
    receipt = await install(directory, pairs);
  } else if (command === 'verify' && directory && inputs.length <= 1) {
    receipt = (await loadTypes(directory, inputs[0])).receipt;
  } else if (command === 'verify' && !directory && process.env.PIMS_TYPES_DIR) {
    receipt = (await loadTypes(process.env.PIMS_TYPES_DIR, process.env.PIMS_TYPES_FINGERPRINT ?? '')).receipt;
  } else {
    throw new Error('Use install DIR PIN_FILE BUNDLE_DIR [...] or verify DIR [EXPECTED_FINGERPRINT].');
  }
  console.log(JSON.stringify(receipt, null, 2));
} catch (error) {
  console.error('Type ' + command + ' failed. ' + error.message);
  process.exitCode = 1;
}
