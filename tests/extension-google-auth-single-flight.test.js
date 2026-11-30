const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'chrome_extension', 'popup', 'popup.js'),
  'utf8'
);

const checks = [
  ['single-flight state exists', source.includes('let googleAuthFlowActive = false;')],
  ['guard runs before async work', source.includes('if (googleAuthFlowActive) return;')],
  ['generation prevents stale callbacks', source.includes('googleAuthFlowGeneration')],
  ['timeout is bounded', source.includes('GOOGLE_AUTH_FLOW_TIMEOUT_MS = 120000')],
  ['timeout releases state', source.includes('releaseGoogleAuthFlow(flowGeneration);')],
  ['callback releases state on completion', /finally \{\s+releaseGoogleAuthFlow\(flowGeneration\);/.test(source)],
  ['launchWebAuthFlow remains the only browser flow call', (source.match(/launchWebAuthFlow\s*\(/g) || []).length === 1],
  ['PKCE verifier remains in exchange payload', source.includes('code_verifier: codeVerifier')],
];

let failed = 0;
for (const [name, passed] of checks) {
  console.log(`${passed ? '[PASS]' : '[FAIL]'} ${name}`);
  if (!passed) failed++;
}
process.exitCode = failed ? 1 : 0;
