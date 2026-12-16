import { verifyInstallation } from './tooling.js';

const [directory, expected, ...extra] = process.argv.slice(2);
try {
  if (extra.length || !(directory || process.env.PIMS_TYPES_DIR)) {
    throw new Error('Use npm run types:verify -- DIRECTORY [EXPECTED_FINGERPRINT].');
  }
  const receipt = directory
    ? await verifyInstallation(directory, expected)
    : await verifyInstallation(process.env.PIMS_TYPES_DIR, process.env.PIMS_TYPES_FINGERPRINT ?? '');
  console.log(JSON.stringify(receipt, null, 2));
} catch (error) {
  console.error('Type verification failed. ' + error.message);
  process.exitCode = 1;
}
